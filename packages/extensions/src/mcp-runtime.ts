import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import type { Socket } from 'node:net';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage, CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import type { JsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/types.js';
import { CrossnodeError, fail, id } from '../../contracts/src/index.ts';
import { elicitationSchema, validateElicitationResponse } from '../../contracts/src/elicitation.ts';
import type { Elicitation, ElicitationResponse } from '../../contracts/src/elicitation.ts';
import { ElicitationCompletions, type RegisterElicitationCompletion } from '../../contracts/src/elicitation-completion.ts';
import { ApprovalAwareClock } from '../../coordinator/src/approval-clock.ts';
import { hash, canonical } from '../../p0-host/src/hash.ts';
import { windowsExecution } from '../../p0-host/src/windows-executor.ts';
import { resolveLocalRunnerSpawn } from '../../platform/src/protected-runtime.ts';
import { agentEnvironment } from '../../agent-host/src/runtime-settings.ts';
import { mcpDefinitionSchema } from './contracts.ts';
import type { McpDefinition } from './contracts.ts';

const MAX_MESSAGE_BYTES = 2 * 1024 * 1024;
const MAX_RESULT_BYTES = 1024 * 1024;
const MAX_ARGUMENT_BYTES = 256 * 1024;
const MAX_STDERR_BUFFER_BYTES = 16 * 1024;
const MAX_STDERR_TAIL_BYTES = 2 * 1024;
// Human interaction pauses the execution budget, but cannot retain a call forever.
const MAX_INTERACTIVE_CALL_MS = 8 * 60 * 60 * 1000;
const relayPath = fileURLToPath(new URL('./mcp-stdio-relay.mjs', import.meta.url));

/** Stable public errors exclude remote response bodies; stdio stderr tails are bounded and redacted. */
function runtimeError(code: string, message: string) {
  return new CrossnodeError(code, message);
}
function bytes(value: unknown) {
  try {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new Error();
    return Buffer.byteLength(encoded);
  } catch {
    fail('INVALID_REQUEST', 'MCP data must be finite, serializable JSON.');
  }
}
function redacted<T>(value: T, secrets: string[]): T {
  const visit = (entry: unknown): unknown => {
    if (typeof entry === 'string') {
      for (const secret of secrets)
        if (secret) entry = (entry as string).split(secret).join('[redacted]');
      return entry;
    }
    if (Array.isArray(entry)) return entry.map(visit);
    if (entry && typeof entry === 'object')
      return Object.fromEntries(
        Object.entries(entry).map(([key, item]) => [visit(key), visit(item)]),
      );
    return entry;
  };
  return visit(value) as T;
}
function checkSignal(signal?: AbortSignal) {
  if (signal?.aborted) fail('CANCELLED', 'MCP work was cancelled before submission.');
}
type McpSdk = {
  Client: typeof import('@modelcontextprotocol/sdk/client/index.js').Client;
  StreamableHTTPError: typeof import('@modelcontextprotocol/sdk/client/streamableHttp.js').StreamableHTTPError;
  OwnedHttpTransport: new (
    ...args: ConstructorParameters<typeof StreamableHTTPClientTransport>
  ) => StreamableHTTPClientTransport;
  ReadBuffer: typeof import('@modelcontextprotocol/sdk/shared/stdio.js').ReadBuffer;
  serializeMessage: typeof serializeMessage;
  ElicitRequestSchema: typeof import('@modelcontextprotocol/sdk/types.js').ElicitRequestSchema;
  ElicitationCompleteNotificationSchema: typeof import('@modelcontextprotocol/sdk/types.js').ElicitationCompleteNotificationSchema;
  ListToolsResultSchema: typeof import('@modelcontextprotocol/sdk/types.js').ListToolsResultSchema;
  ToolListChangedNotificationSchema: typeof import('@modelcontextprotocol/sdk/types.js').ToolListChangedNotificationSchema;
  AjvJsonSchemaValidator: typeof import('@modelcontextprotocol/sdk/validation/ajv').AjvJsonSchemaValidator;
  Ajv: typeof import('ajv').Ajv;
  Ajv2020: typeof import('ajv/dist/2020.js').Ajv2020;
};

let mcpSdkPromise: Promise<McpSdk> | undefined;
function loadMcpSdk(): Promise<McpSdk> {
  if (mcpSdkPromise) return mcpSdkPromise;
  const pending = (async (): Promise<McpSdk> => {
    const [clientMod, httpMod, stdioMod, typesMod, ajvValidatorMod, ajvMod, modernMod] = await Promise.all([
      import('@modelcontextprotocol/sdk/client/index.js'),
      import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
      import('@modelcontextprotocol/sdk/shared/stdio.js'),
      import('@modelcontextprotocol/sdk/types.js'),
      import('@modelcontextprotocol/sdk/validation/ajv'),
      import('ajv'),
      import('ajv/dist/2020.js'),
    ]);
    /** Terminate only this client's MCP session, never the external HTTP service. */
    class OwnedHttpTransport extends httpMod.StreamableHTTPClientTransport {
      private closing?: Promise<void>;
      override close(): Promise<void> {
        if (!this.closing)
          this.closing = (async () => {
            if (this.sessionId) await this.terminateSession().catch(() => {});
            await super.close();
          })();
        return this.closing;
      }
    }
    return {
      Client: clientMod.Client,
      StreamableHTTPError: httpMod.StreamableHTTPError,
      OwnedHttpTransport,
      ReadBuffer: stdioMod.ReadBuffer,
      serializeMessage: stdioMod.serializeMessage,
      ElicitRequestSchema: typesMod.ElicitRequestSchema,
      ElicitationCompleteNotificationSchema: typesMod.ElicitationCompleteNotificationSchema,
      ListToolsResultSchema: typesMod.ListToolsResultSchema,
      ToolListChangedNotificationSchema: typesMod.ToolListChangedNotificationSchema,
      AjvJsonSchemaValidator: ajvValidatorMod.AjvJsonSchemaValidator,
      Ajv: ajvMod.Ajv,
      Ajv2020: modernMod.Ajv2020,
    };
  })();
  mcpSdkPromise = pending;
  void pending.catch(() => {
    if (mcpSdkPromise === pending) mcpSdkPromise = undefined;
  });
  return pending;
}

function schemaValidator(
  sdk: McpSdk,
  schema: Tool['inputSchema'],
  toolName: string,
  field: 'inputSchema' | 'outputSchema',
) {
  const dialect = schema.$schema;
  const legacy = dialect === 'http://json-schema.org/draft-07/schema#' ||
    dialect === 'http://json-schema.org/draft-07/schema';
  const modern = dialect === undefined || dialect === 'https://json-schema.org/draft/2020-12/schema' ||
    dialect === 'https://json-schema.org/draft/2020-12/schema#';
  const label = 'MCP tool ' + toolName + ' (' + field + ')';
  if (!legacy && !modern)
    fail('MCP_SCHEMA_UNSUPPORTED', label + ' uses an unsupported JSON Schema dialect. Supported: 2020-12 and draft-07.');
  // Isolate $id and local refs per schema. Never fetch external refs, log or return compiler details.
  const Validator = legacy ? sdk.Ajv : sdk.Ajv2020;
  try {
    if (schema.$async === true) throw new Error();
    return new sdk.AjvJsonSchemaValidator(
      new Validator({ strict: false, allErrors: false, ownProperties: true, logger: false }),
    ).getValidator(schema);
  } catch {
    fail('MCP_SCHEMA_INVALID', label + ' could not be compiled as JSON Schema ' +
      (legacy ? 'draft-07' : '2020-12') + '.');
  }
}

/** The same active-time clock used by session approval waits, with a scheduled deadline. */
class McpExecutionDeadline {
  readonly abort = new AbortController();
  private clock = new ApprovalAwareClock();
  private timer?: ReturnType<typeof setTimeout>;
  private waiting = 0;
  private elapsed = 0;
  private readonly budget: number;
  constructor(budget: number) {
    this.budget = budget;
    this.clock.sample(performance.now(), false);
    this.arm();
  }
  private arm() {
    this.timer = setTimeout(
      () => {
        this.elapsed = this.clock.sample(performance.now(), false);
        if (this.elapsed >= this.budget) this.abort.abort();
        else this.arm();
      },
      Math.max(1, this.budget - this.elapsed),
    );
  }
  pause() {
    if (this.waiting++ === 0) {
      clearTimeout(this.timer);
      this.elapsed = this.clock.sample(performance.now(), false);
      if (this.elapsed >= this.budget) this.abort.abort();
    }
  }
  resume() {
    if (--this.waiting === 0) {
      this.clock.sample(performance.now(), true);
      if (!this.abort.signal.aborted) this.arm();
    }
  }
  close() {
    clearTimeout(this.timer);
    this.abort.abort();
  }
}

export type McpElicitationRequest = {
  request_id: string | number;
  elicitation: Elicitation;
  onCompletion?: RegisterElicitationCompletion;
};
export type McpElicitationHandler = (
  request: McpElicitationRequest,
  signal: AbortSignal,
) => Promise<ElicitationResponse>;
type ElicitationContext = {
  handler: McpElicitationHandler;
  signal: AbortSignal;
  session: string;
  validateAuthority?: () => void;
  deadline: McpExecutionDeadline;
  requests: Map<
    string,
    {
      hash: string;
      promise: Promise<ElicitationResponse>;
      abort: AbortController;
    }
  >;
};

function trimUtf8Tail(buffer: Buffer, maxBytes: number, alreadyTruncated = false): string {
  if (!buffer.length || maxBytes <= 0) return '';
  let end = buffer.length;
  while (
    end > 0 &&
    (buffer[end - 1] === 0x20 ||
      buffer[end - 1] === 0x09 ||
      buffer[end - 1] === 0x0a ||
      buffer[end - 1] === 0x0d)
  ) {
    end -= 1;
  }
  if (end === 0) return '';
  let start = Math.max(0, end - maxBytes);
  if (start > 0 || alreadyTruncated) {
    // Skip any leading UTF-8 continuation bytes (10xxxxxx) if truncation split a code point.
    while (start < end && (buffer[start]! & 0xc0) === 0x80) {
      start += 1;
    }
  }
  return buffer.subarray(start, end).toString('utf8').trim();
}

/** Bounded stdio, with Job containment on Windows and an owned group on POSIX. */
class OwnedStdioTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private child?: ChildProcessWithoutNullStreams;
  private socket?: Socket;
  private server?: net.Server;
  private reader: ReadBuffer;
  private serialize: typeof serializeMessage;
  private closed = false;
  private childClosed = false;
  private started = false;
  private closing?: Promise<void>;
  private totalBytes = 0;
  private supervisor = false;
  private stderrChunks: Buffer[] = [];
  private stderrBufferedBytes = 0;
  private stderrTruncated = false;
  private spec: Extract<McpDefinition['transport'], { type: 'stdio' }>;
  private environment: NodeJS.ProcessEnv;

  constructor(
    spec: Extract<McpDefinition['transport'], { type: 'stdio' }>,
    environment: NodeJS.ProcessEnv,
    stdio: Pick<McpSdk, 'ReadBuffer' | 'serializeMessage'>,
  ) {
    this.spec = spec;
    this.environment = environment;
    this.reader = new stdio.ReadBuffer({ maxBufferSize: MAX_MESSAGE_BYTES });
    this.serialize = stdio.serializeMessage;
  }
  /** The old connection limit was per turn. Only an idle handoff starts a new budget. */
  resetTurnBudget() {
    if (!this.closed) this.totalBytes = 0;
  }
  private appendStderr = (chunk: Buffer) => {
    if (!chunk.length) return;
    if (chunk.length >= MAX_STDERR_BUFFER_BYTES) {
      if (this.stderrBufferedBytes > 0 || chunk.length > MAX_STDERR_BUFFER_BYTES) {
        this.stderrTruncated = true;
      }
      this.stderrChunks = [Buffer.from(chunk.subarray(chunk.length - MAX_STDERR_BUFFER_BYTES))];
      this.stderrBufferedBytes = this.stderrChunks[0]!.length;
      return;
    }
    this.stderrChunks.push(Buffer.from(chunk));
    this.stderrBufferedBytes += chunk.length;
    while (this.stderrBufferedBytes > MAX_STDERR_BUFFER_BYTES && this.stderrChunks.length > 0) {
      this.stderrTruncated = true;
      const overflow = this.stderrBufferedBytes - MAX_STDERR_BUFFER_BYTES;
      const head = this.stderrChunks[0]!;
      if (head.length <= overflow) {
        this.stderrChunks.shift();
        this.stderrBufferedBytes -= head.length;
      } else {
        this.stderrChunks[0] = Buffer.from(head.subarray(overflow));
        this.stderrBufferedBytes -= overflow;
      }
    }
  };
  /** Return the trimmed tail (default ~2 KiB) from the bounded 16 KiB rolling stderr buffer. */
  stderrTail(maxBytes = MAX_STDERR_TAIL_BYTES): string {
    if (this.stderrBufferedBytes === 0 || maxBytes <= 0) return '';
    const combined =
      this.stderrChunks.length === 1
        ? this.stderrChunks[0]!
        : Buffer.concat(this.stderrChunks, this.stderrBufferedBytes);
    return trimUtf8Tail(combined, maxBytes, this.stderrTruncated);
  }
  private data = (chunk: Buffer) => {
    if (this.closed) return;
    this.totalBytes += chunk.length;
    try {
      if (this.totalBytes > 64 * 1024 * 1024) throw new Error();
      this.reader.append(chunk);
      let message;
      while ((message = this.reader.readMessage()) !== null) this.onmessage?.(message);
    } catch {
      this.onerror?.(
        runtimeError('MCP_PROTOCOL_ERROR', 'MCP stream is invalid or exceeds its output limit.'),
      );
      void this.close();
    }
  };
  async start() {
    if (this.started || this.closed) fail('STATE_UNKNOWN', 'MCP transport cannot be restarted.');
    this.started = true;
    if (process.platform === 'win32') {
      this.supervisor = true;
      const pipe = '\\\\.\\pipe\\crossnode-mcp-' + randomBytes(24).toString('hex');
      await new Promise<void>((resolve, reject) => {
        const server = net.createServer((socket) => {
          if (this.socket || this.closed) return socket.destroy();
          this.socket = socket;
          socket.on('data', this.data);
          socket.on('error', () => {
            this.onerror?.(runtimeError('MCP_UNAVAILABLE', 'MCP private stream failed.'));
            void this.close();
          });
          socket.on('close', () => void this.close());
          server.close();
          resolve();
        });
        this.server = server;
        server.on('error', () =>
          reject(runtimeError('MCP_UNAVAILABLE', 'MCP private stream could not start.')),
        );
        server.listen(pipe, () => {
          if (this.closed) {
            server.close();
            return reject(runtimeError('CANCELLED', 'MCP startup was cancelled.'));
          }
          try {
            const config = Buffer.from(
              JSON.stringify({
                command: this.spec.command,
                args: this.spec.args,
                cwd: this.spec.cwd,
              }),
            ).toString('base64url');
            const target = resolveLocalRunnerSpawn(
              'mcp-stdio-relay',
              [pipe, config],
              relayPath,
            );
            const execution = windowsExecution(
              target.executable,
              target.args,
              this.spec.cwd,
              this.environment,
              (stream, chunk) => {
                if (stream === 'stderr') this.appendStderr(chunk);
              },
            );
            this.child = execution.child;
            let spawned = false;
            execution.child.once('spawn', () => {
              spawned = true;
            });
            execution.child.on('error', (error) => {
              if (!spawned) this.childClosed = true;
              if (error?.message) this.appendStderr(Buffer.from(`${error.message}\n`, 'utf8'));
              reject(runtimeError('MCP_UNAVAILABLE', 'MCP supervisor failed to start.'));
            });
            execution.child.on('close', () => {
              this.childClosed = true;
              if (!this.socket)
                reject(runtimeError('MCP_UNAVAILABLE', 'MCP service exited during startup.'));
              void this.close();
            });
          } catch {
            reject(
              runtimeError(
                'MCP_UNAVAILABLE',
                'MCP supervisor is unavailable. Build the native executor first.',
              ),
            );
          }
        });
      });
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const child = spawn(this.spec.command, this.spec.args, {
        cwd: this.spec.cwd,
        env: this.environment,
        shell: false,
        windowsHide: true,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.child = child;
      let spawned = false;
      child.stdout.on('data', this.data);
      child.stderr.on('data', this.appendStderr);
      child.stderr.on('error', () => {});
      child.stdin.on('error', () => void this.close());
      child.on('error', (error) => {
        if (!spawned) this.childClosed = true;
        if (error?.message) this.appendStderr(Buffer.from(`${error.message}\n`, 'utf8'));
        reject(runtimeError('MCP_UNAVAILABLE', 'MCP process failed to start.'));
      });
      child.on('close', () => {
        this.childClosed = true;
        void this.close();
      });
      child.once('spawn', () => {
        spawned = true;
        resolve();
      });
    });
  }
  async send(message: JSONRPCMessage) {
    if (this.closed) fail('MCP_UNAVAILABLE', 'MCP stream is closed.');
    const target = this.supervisor ? this.socket : this.child?.stdin;
    if (!target || target.destroyed) fail('MCP_UNAVAILABLE', 'MCP stream is unavailable.');
    const output = this.serialize(message);
    if (Buffer.byteLength(output) > MAX_MESSAGE_BYTES)
      fail('OUTPUT_LIMIT', 'MCP request exceeds its limit.');
    await new Promise<void>((resolve, reject) =>
      target.write(output, (error) =>
        error ? reject(runtimeError('MCP_UNAVAILABLE', 'MCP stream write failed.')) : resolve(),
      ),
    );
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.reader.clear();
    this.socket?.destroy();
    if (this.server?.listening) this.server.close();
    this.closing = (async () => {
      const child = this.child;
      if (!child || this.childClosed) return;
      const stopped = new Promise<void>((resolve) => child.once('close', () => resolve()));
      if (child.exitCode === null && child.signalCode === null) {
        try {
          if (this.supervisor) child.stdin.end('C');
          else if (child.pid) process.kill(-child.pid, 'SIGKILL');
        } catch {}
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        stopped,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 2000);
        }),
      ]);
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    })();
    this.onclose?.();
    return this.closing;
  }
}

function withStderrDetail(
  message: string,
  transport: Transport | undefined,
  secrets: string[],
): string {
  if (!(transport instanceof OwnedStdioTransport) || message.includes(' MCP stderr:\n')) {
    return message;
  }
  const raw = transport.stderrTail(MAX_STDERR_BUFFER_BYTES);
  if (!raw) return message;
  const safe = trimUtf8Tail(Buffer.from(redacted(raw, secrets), 'utf8'), MAX_STDERR_TAIL_BYTES);
  if (!safe) return message;
  return `${message} MCP stderr:\n${safe}`;
}

export type McpToolMetadata = Pick<Tool, 'name' | 'description' | 'inputSchema' | 'outputSchema'>;
export type McpProbeResult = {
  extension_id: string;
  connector_node_id: string;
  execution_node_id: string | null;
  execution_location: 'node_process' | 'remote_http_service';
  service_origin: string | null;
  connected: true;
  ready: boolean;
  tools: McpToolMetadata[];
  missing_allowed_tools: string[];
  warnings?: string[];
  authentication: 'connection_accepted_not_independently_verified';
  model_called: false;
  os_sandbox: false;
  process_containment: 'windows-job-object' | 'posix-process-group' | 'external-transport';
};
export type RemoteMcpTransportFactory = (
  definition: McpDefinition,
  signal: AbortSignal,
) => Promise<{ transport: Transport; redaction_values?: string[] }>;
type Connection = {
  client: Client;
  transport: Transport;
  tools: Map<string, McpToolMetadata>;
  validators: Map<string, JsonSchemaValidator<unknown>>;
  outputValidators: Map<string, JsonSchemaValidator<unknown>>;
  secrets: string[];
  closed: boolean;
  catalogVersion: number;
  discoveredVersion: number;
  warnings: string[];
  lifetime: AbortSignal;
  elicitation?: ElicitationContext;
  completions: ElicitationCompletions;
  transportState: { interactive: boolean };
};
type Entry = {
  fingerprint: string;
  abort: AbortController;
  promise: Promise<Connection>;
  reusable?: boolean;
};
export type McpReuseScope = {
  project_id: string;
  conversation_id: string;
  native_context_id?: string;
};

/** Manages owned MCP client connections. Permissions and idempotency are enforced by Host. */
export class ExtensionMcpRuntime {
  private entries = new Map<string, Entry>();
  private closingEntries = new Map<string, Promise<void>>();
  private busy = new Set<string>();
  private uncertain = new Set<string>();
  private closedSessions = new Set<string>();
  private scopes = new Map<string, string>();
  private releasing = new Set<string>();
  private idle = new Map<
    string,
    { entry: Entry; session: string; timer: ReturnType<typeof setTimeout> }
  >();
  private closed = false;
  private options: {
    environment?: () => NodeJS.ProcessEnv;
    remoteTransportFactory?: RemoteMcpTransportFactory;
    connectTimeoutMs?: number;
    callTimeoutMs?: number;
    idleTimeoutMs?: number;
    maxIdleConnections?: number;
  };
  constructor(options: ExtensionMcpRuntime['options'] = {}) {
    this.options = options;
  }
  private timeout(definition: McpDefinition, phase: 'startup' | 'call') {
    return phase === 'startup'
      ? (this.options.connectTimeoutMs ?? definition.startup_timeout_ms ?? 10000)
      : (this.options.callTimeoutMs ?? definition.call_timeout_ms ?? 30000);
  }
  private key(session: string, extension: string) {
    return session + ':' + extension;
  }
  /** Only the owning coordinator may bind a turn to its persisted conversation. */
  bindSession(session: string, scope: McpReuseScope) {
    id.parse(session);
    id.parse(scope.project_id);
    id.parse(scope.conversation_id);
    if (
      scope.native_context_id !== undefined &&
      (typeof scope.native_context_id !== 'string' ||
        !scope.native_context_id.length ||
        scope.native_context_id.length > 1000 ||
        /[\x00-\x1f\x7f]/.test(scope.native_context_id))
    )
      fail('INVALID_REQUEST', 'MCP native context identity is invalid.');
    if (this.closed || this.closedSessions.has(session))
      fail('SESSION_CLOSED', 'MCP access for this session is closed.');
    const key = hash(canonical(scope)),
      previous = this.scopes.get(session);
    if (previous && previous !== key) fail('SCOPE_DENIED', 'MCP session ownership cannot change.');
    this.scopes.set(session, key);
  }
  private async identity(definition: McpDefinition) {
    if (definition.node_id !== 'local')
      return { fingerprint: hash(canonical(definition)), source: undefined };
    const source = { ...(this.options.environment?.() ?? process.env) };
    const transport = definition.transport;
    const environment =
      transport.type === 'stdio'
        ? agentEnvironment(transport.environment_keys, source)
        : transport.bearer_token_env
          ? agentEnvironment([transport.bearer_token_env], source)
          : {};
    const files =
      transport.type === 'stdio'
        ? [transport.command, ...transport.args.filter((arg) => path.isAbsolute(arg))]
        : [];
    const metadata = await Promise.all(
      files.map(async (file) => {
        try {
          const stat = await fs.stat(file, { bigint: true });
          return [file, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [file, 'missing'];
          throw error;
        }
      }),
    );
    // Credential values are hashed in memory only, never persisted or returned.
    return { fingerprint: hash(canonical({ definition, environment, metadata })), source };
  }
  private async dispose(entry: Entry) {
    entry.abort.abort();
    const connection = await entry.promise.catch(() => null);
    if (connection) {
      await connection.client.close().catch(() => {});
      await connection.transport.close().catch(() => {});
    }
  }
  private validate(definition: McpDefinition) {
    mcpDefinitionSchema.parse(definition);
    if (this.closed) fail('STATE_UNKNOWN', 'MCP runtime is closed.');
    if (definition.kind !== 'mcp' || !definition.enabled || definition.trust !== 'owner_trusted')
      fail('SCOPE_DENIED', 'MCP service must be explicitly enabled and trusted by its owner.');
    if (
      !definition.allowed_tools.length ||
      definition.allowed_tools.some((name) => name.includes('*'))
    )
      fail('SCOPE_DENIED', 'MCP tools require an explicit non-wildcard allow list.');
    if (
      definition.transport.type === 'stdio' &&
      (!path.isAbsolute(definition.transport.command) || !path.isAbsolute(definition.transport.cwd))
    )
      fail(
        'INVALID_CONFIG',
        'MCP commands and working directories must be absolute on the execution node.',
      );
  }
  private async transport(
    definition: McpDefinition,
    signal: AbortSignal,
    selectedSource?: NodeJS.ProcessEnv,
    transportState = { interactive: false },
  ): Promise<{ transport: Transport; secrets: string[] }> {
    if (definition.node_id !== 'local') {
      if (!this.options.remoteTransportFactory)
        fail(
          'UNSUPPORTED',
          'Remote MCP execution needs a configured node transport; it is never executed on this machine implicitly.',
        );
      const remote = await this.options.remoteTransportFactory(definition, signal);
      return { transport: remote.transport, secrets: remote.redaction_values ?? [] };
    }
    const source = selectedSource ?? this.options.environment?.() ?? process.env;
    if (definition.transport.type === 'stdio') {
      const sdk = await loadMcpSdk();
      const env = agentEnvironment(definition.transport.environment_keys, source);
      return {
        transport: new OwnedStdioTransport(definition.transport, env, sdk),
        secrets: definition.transport.environment_keys.map((key) => env[key]!).filter(Boolean),
      };
    }
    const url = new URL(definition.transport.url);
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !(
        url.protocol === 'https:' ||
        (url.protocol === 'http:' &&
          (['[::1]', 'localhost'].includes(url.hostname) ||
            /^127(?:\.\d{1,3}){3}$/.test(url.hostname)))
      )
    )
      fail(
        'INVALID_CONFIG',
        'MCP HTTP requires HTTPS or explicit loopback HTTP without URL credentials, queries or fragments.',
      );
    const reference = definition.transport.bearer_token_env;
    const token = reference ? agentEnvironment([reference], source)[reference] : undefined;
    if (reference && !token)
      fail(
        'ENVIRONMENT_UNAVAILABLE',
        'The MCP credential reference is empty or unavailable on its execution node.',
      );
    const sdk = await loadMcpSdk();
    const transport = new sdk.OwnedHttpTransport(url, {
      requestInit: {
        headers: token ? { Authorization: 'Bearer ' + token } : {},
        redirect: 'error',
      },
      reconnectionOptions: {
        maxRetries: 0,
        initialReconnectionDelay: 1000,
        maxReconnectionDelay: 1000,
        reconnectionDelayGrowFactor: 1,
      },
      fetch: async (input, init) => {
        const target = new URL(input);
        if (
          target.origin !== url.origin ||
          target.pathname !== url.pathname ||
          target.search ||
          target.hash ||
          target.username ||
          target.password
        )
          fail('SCOPE_DENIED', 'MCP HTTP cannot redirect credentials to another endpoint.');
        const cleanup = init?.method === 'DELETE';
        const response = await fetch(target, {
          ...init,
          redirect: 'error',
          signal: AbortSignal.any([
            ...(!cleanup ? [signal] : []),
            ...(init?.signal ? [init.signal] : []),
            // Preserve configured ceilings for ordinary RPCs. The shared reverse
            // SSE stream, and an interactive call's response stream, can contain
            // a human question: their lifetimes cannot use an execution deadline.
            // The interactive call still has its own pausable active-time budget.
            AbortSignal.timeout(
              cleanup
                ? 1500
                : transportState.interactive || init?.method === 'GET'
                  ? MAX_INTERACTIVE_CALL_MS
                  : Math.max(this.timeout(definition, 'startup'), this.timeout(definition, 'call')),
            ),
          ]),
        });
        if (!response.body) return response;
        if (Number(response.headers.get('content-length') ?? 0) > MAX_MESSAGE_BYTES) {
          await response.body.cancel();
          fail('OUTPUT_LIMIT', 'MCP HTTP response exceeds its limit.');
        }
        const reader = response.body.getReader();
        let size = 0;
        return new Response(
          new ReadableStream({
            async pull(controller) {
              try {
                const next = await reader.read();
                if (next.done) return controller.close();
                size += next.value.byteLength;
                if (size > MAX_MESSAGE_BYTES) {
                  await reader.cancel();
                  return controller.error(
                    runtimeError('OUTPUT_LIMIT', 'MCP HTTP response exceeds its limit.'),
                  );
                }
                controller.enqueue(next.value);
              } catch {
                controller.error(runtimeError('MCP_UNAVAILABLE', 'MCP HTTP stream failed.'));
              }
            },
            cancel: () => reader.cancel(),
          }),
          { status: response.status, statusText: response.statusText, headers: response.headers },
        );
      },
    });
    return { transport, secrets: token ? [token] : [] };
  }
  private async discover(
    definition: McpDefinition,
    connection: Connection,
    signal: AbortSignal,
    includeAllForDraft = false,
  ) {
    const sdk = await loadMcpSdk();
    const { client, secrets } = connection;
    const version = connection.catalogVersion;
    const startupTimeout = this.timeout(definition, 'startup');
    const tools = new Map<string, McpToolMetadata>();
    const validators = new Map<string, JsonSchemaValidator<unknown>>();
    const outputValidators = new Map<string, JsonSchemaValidator<unknown>>();
    const allowed = new Set(definition.allowed_tools);
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      // Do not let SDK metadata caching compile unbounded schemas for unselected tools.
      const result = await client.request(
        { method: 'tools/list', params: cursor ? { cursor } : {} },
        sdk.ListToolsResultSchema,
        { signal, timeout: startupTimeout },
      );
      if (bytes(result) > MAX_RESULT_BYTES)
        fail('OUTPUT_LIMIT', 'MCP discovery exceeds its limit.');
      // Only the explicit selection is retained and compiled (at most 256
      // tools). Discovery itself remains bounded by bytes, pages and time.
      for (const tool of result.tools) {
        if (includeAllForDraft) {
          if (tools.size >= 256) break;
          if (!/^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/.test(tool.name) || tool.name.length > 200)
            continue;
          if (tools.has(tool.name) || tool.execution?.taskSupport === 'required') continue;
        } else {
          if (!allowed.has(tool.name)) continue;
          if (tools.has(tool.name))
            fail('MCP_PROTOCOL_ERROR', 'MCP discovery returned a duplicate allowed tool.');
          if (tool.execution?.taskSupport === 'required')
            fail('UNSUPPORTED', 'Task-only MCP tools are not supported by the synchronous extension connector.');
        }
        const label = redacted(tool.name, secrets);
        try {
          if (bytes(tool.inputSchema) > 65536)
            fail('OUTPUT_LIMIT', 'MCP tool ' + label + ' (inputSchema) exceeds 64 KiB.');
          if (tool.outputSchema && bytes(tool.outputSchema) > 65536)
            fail('OUTPUT_LIMIT', 'MCP tool ' + label + ' (outputSchema) exceeds 64 KiB.');
          const input = schemaValidator(sdk, tool.inputSchema, label, 'inputSchema');
          if (tool.outputSchema)
            outputValidators.set(tool.name, schemaValidator(sdk, tool.outputSchema, label, 'outputSchema'));
          tools.set(tool.name, redacted({
            name: tool.name,
            description: tool.description?.slice(0, 4000),
            inputSchema: tool.inputSchema,
            ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
          }, secrets));
          validators.set(tool.name, input);
        } catch (error) {
          if (!includeAllForDraft || !(error instanceof CrossnodeError)) throw error;
          if (connection.warnings.length < 20) connection.warnings.push(error.message);
        }
      }
      cursor = result.nextCursor;
      if (cursor) {
        if (seen.has(cursor) || seen.size >= 10)
          fail('MCP_PROTOCOL_ERROR', 'MCP discovery pagination did not terminate.');
        seen.add(cursor);
      }
    } while (cursor);
    connection.tools = tools;
    connection.validators = validators;
    connection.outputValidators = outputValidators;
    connection.discoveredVersion = version;
  }
  private async connect(
    definition: McpDefinition,
    abort: AbortController,
    source?: NodeJS.ProcessEnv,
    includeAllForDraft = false,
  ) {
    const sdk = await loadMcpSdk();
    const transportState = { interactive: false };
    const { transport, secrets } = await this.transport(
      definition,
      abort.signal,
      source,
      transportState,
    );
    // Human input is available only while an authorized tools/call owns the connection.
    // Sampling, roots and model execution are not advertised.
    const client = new sdk.Client(
      { name: 'crossnode-extension-host', version: '0.1.0' },
      { capabilities: { elicitation: { form: {}, url: {} } } },
    );
    client.onerror = () => {};
    const connection: Connection = {
      client,
      transport,
      secrets,
      tools: new Map(),
      validators: new Map(),
      outputValidators: new Map(),
      closed: false,
      catalogVersion: 0,
      discoveredVersion: -1,
      warnings: [],
      lifetime: abort.signal,
      completions: new ElicitationCompletions(),
      transportState,
    };
    client.onclose = () => {
      connection.closed = true;
      connection.completions.clear();
      connection.elicitation?.deadline.close();
      connection.elicitation = undefined;
    };
    client.setRequestHandler(sdk.ElicitRequestSchema, (request, extra) =>
      this.elicit(definition, connection, request.params, extra.requestId, extra.signal),
    );
    client.setNotificationHandler(sdk.ToolListChangedNotificationSchema, () => {
      connection.catalogVersion++;
    });
    client.setNotificationHandler(sdk.ElicitationCompleteNotificationSchema, notification => {
      if(!connection.closed&&!connection.lifetime.aborted)connection.completions.complete(notification.params.elicitationId);
    });
    const startupTimeout = this.timeout(definition, 'startup');
    const deadline = AbortSignal.timeout(startupTimeout);
    const signal = AbortSignal.any([abort.signal, deadline]);
    const stop = () => void transport.close();
    signal.addEventListener('abort', stop, { once: true });
    try {
      checkSignal(signal);
      await client.connect(transport, { signal, timeout: startupTimeout });
      await this.discover(definition, connection, signal, includeAllForDraft);
      return connection;
    } catch (error) {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
      if (error instanceof CrossnodeError) {
        if (error.code === 'MCP_UNAVAILABLE') {
          throw runtimeError(error.code, withStderrDetail(error.message, transport, secrets));
        }
        throw error;
      }
      if (error instanceof sdk.StreamableHTTPError && error.code === 401)
        fail(
          'MCP_AUTH_REQUIRED',
          'The MCP service rejected its configured authentication. Reauthorize it on the connector node.',
        );
      if (error instanceof sdk.StreamableHTTPError && error.code === 403)
        fail('MCP_ACCESS_DENIED', 'The MCP service rejected access for this connector.');
      fail(
        'MCP_UNAVAILABLE',
        withStderrDetail(
          'MCP handshake or tool discovery failed; no tool call was submitted.',
          transport,
          secrets,
        ),
      );
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }
  private async elicit(
    definition: McpDefinition,
    connection: Connection,
    params: Record<string, unknown>,
    requestId: string | number,
    serverSignal: AbortSignal,
  ): Promise<ElicitationResponse & { _meta?: Record<string, string> }> {
    const cancelled = (reason: string) => ({
      action: 'cancel' as const,
      _meta: { 'crossnode/reason': reason },
    });
    const owner = connection.elicitation;
    if (
      !owner ||
      connection.closed ||
      owner.signal.aborted ||
      this.closedSessions.has(owner.session)
    )
      return cancelled('NO_ACTIVE_AUTHORIZED_TOOL_CALL');
    if (serverSignal.aborted) return cancelled('REQUEST_CANCELLED');
    if (params.task) return cancelled('TASK_ELICITATION_UNSUPPORTED');
    const parsed = elicitationSchema.safeParse({
      server_name: definition.name,
      message: params.message,
      ...(params.mode === 'url'
        ? { mode: 'url', url: params.url, elicitation_id: params.elicitationId }
        : { mode: 'form', requested_schema: params.requestedSchema }),
    });
    if (!parsed.success) return cancelled('UNSUPPORTED_ELICITATION_SCHEMA');
    const request: McpElicitationRequest = { request_id: requestId, elicitation: parsed.data };
    const requestKey = canonical([typeof requestId, requestId]);
    const requestHash = hash(canonical(request.elicitation));
    const previous = owner.requests.get(requestKey);
    if (previous) {
      if (previous.hash !== requestHash) return cancelled('ELICITATION_REQUEST_ID_CONFLICT');
      const abort = () => previous.abort.abort();
      serverSignal.addEventListener('abort', abort, { once: true });
      try {
        return await previous.promise;
      } finally {
        serverSignal.removeEventListener('abort', abort);
      }
    }
    if (owner.requests.size >= 128) return cancelled('ELICITATION_REQUEST_LIMIT');
    try {
      owner.validateAuthority?.();
    } catch {
      return cancelled('AUTHORITY_ENDED');
    }
    const completion=parsed.data.mode==='url'?connection.completions.register(parsed.data.elicitation_id):undefined;
    // A reused URL ID cannot safely target a second completion card, but does
    // not invalidate the ordinary user interaction itself.
    if(completion)request.onCompletion=completion.onCompletion;
    const abort = new AbortController();
    const signal = AbortSignal.any([owner.signal, serverSignal, abort.signal]);
    const promise = (async () => {
      owner.deadline.pause();
      let onAbort: (() => void) | undefined;
      try {
        if (signal.aborted) return cancelled('REQUEST_CANCELLED');
        const response = await Promise.race([
          // Schedule after installing the cache, including synchronous callback errors.
          Promise.resolve().then(() => owner.handler(request, signal)),
          new Promise<ElicitationResponse>((resolve) => {
            onAbort = () => resolve(cancelled('REQUEST_CANCELLED'));
            if (signal.aborted) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
          }),
        ]);
        if (
          signal.aborted ||
          connection.closed ||
          connection.elicitation !== owner ||
          this.closedSessions.has(owner.session)
        )
          return cancelled('REQUEST_CANCELLED');
        owner.validateAuthority?.();
        try {
          // Pattern evaluation is performed by Host in its bounded worker;
          // do not execute a service-supplied regex on the connector event loop.
          const validated=validateElicitationResponse(request.elicitation, response);
          completion?.answer(validated.action);
          return validated;
        } catch {
          return cancelled('INVALID_ELICITATION_RESPONSE');
        }
      } catch {
        return cancelled('ELICITATION_UNAVAILABLE');
      } finally {
        completion?.answer('cancel');
        if (onAbort) signal.removeEventListener('abort', onAbort);
        owner.deadline.resume();
      }
    })();
    owner.requests.set(requestKey, { hash: requestHash, promise, abort });
    return promise;
  }
  private async connection(definition: McpDefinition, session: string) {
    this.validate(definition);
    id.parse(session);
    if (this.closedSessions.has(session))
      fail('SESSION_CLOSED', 'MCP access for this session is closed.');
    const key = this.key(session, definition.id);
    if (this.uncertain.has(key))
      fail(
        'MCP_EFFECT_UNKNOWN',
        'An earlier MCP call has an unknown effect. Reconcile it before starting a new session.',
      );
    const { fingerprint, source } = await this.identity(definition);
    if (this.closed || this.closedSessions.has(session))
      fail('SESSION_CLOSED', 'MCP access for this session is closed.');
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint)
        fail('VERSION_CONFLICT', 'MCP configuration changed within an existing session.');
      const connection = await existing.promise;
      if (!connection.closed) return connection;
      await this.closeEntry(key);
    }
    const scope = this.scopes.get(session);
    const idleKey =
      scope && definition.node_id === 'local' ? scope + ':' + definition.id : undefined;
    const parked = idleKey ? this.idle.get(idleKey) : undefined;
    if (parked) {
      clearTimeout(parked.timer);
      this.idle.delete(idleKey!);
      const connection = await parked.entry.promise.catch(() => null);
      if (
        parked.entry.fingerprint === fingerprint &&
        connection &&
        !connection.closed &&
        !parked.entry.abort.signal.aborted &&
        !this.closed &&
        !this.closedSessions.has(session)
      ) {
        this.entries.set(key, parked.entry);
        if (connection.transport instanceof OwnedStdioTransport)
          connection.transport.resetTurnBudget();
        return connection;
      }
      await this.dispose(parked.entry);
    }
    if (this.closed || this.closedSessions.has(session))
      fail('SESSION_CLOSED', 'MCP access for this session is closed.');
    const abort = new AbortController();
    const promise = this.connect(definition, abort, source);
    const entry = { fingerprint, abort, promise, reusable: definition.node_id === 'local' };
    this.entries.set(key, entry);
    void promise.catch(() => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    });
    return promise;
  }
  private async closeEntry(key: string) {
    const closing = this.closingEntries.get(key);
    if (closing) return closing;
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    const pending = (async () => {
      await this.dispose(entry);
    })();
    this.closingEntries.set(key, pending);
    try {
      await pending;
    } finally {
      if (this.closingEntries.get(key) === pending) this.closingEntries.delete(key);
    }
  }
  async probe(definition: McpDefinition, signal?: AbortSignal): Promise<McpProbeResult> {
    checkSignal(signal);
    const session = 'mcp-probe-' + randomBytes(16).toString('hex');
    const key = this.key(session, definition.id);
    const stop = () => void this.closeEntry(key);
    signal?.addEventListener('abort', stop, { once: true });
    try {
      const connection = await this.connection(definition, session);
      checkSignal(signal);
      const missing = definition.allowed_tools.filter((name) => !connection.tools.has(name));
      return {
        extension_id: definition.id,
        connector_node_id: definition.node_id,
        execution_node_id: definition.transport.type === 'stdio' ? definition.node_id : null,
        execution_location:
          definition.transport.type === 'stdio' ? 'node_process' : 'remote_http_service',
        service_origin:
          definition.transport.type === 'http' ? new URL(definition.transport.url).origin : null,
        connected: true,
        ready: missing.length === 0,
        tools: [...connection.tools.values()],
        missing_allowed_tools: missing,
        authentication: 'connection_accepted_not_independently_verified',
        model_called: false,
        os_sandbox: false,
        process_containment:
          definition.node_id === 'local' && definition.transport.type === 'stdio'
            ? process.platform === 'win32'
              ? 'windows-job-object'
              : 'posix-process-group'
            : 'external-transport',
      };
    } finally {
      signal?.removeEventListener('abort', stop);
      await this.closeEntry(key);
    }
  }
  /** Read-only tool discovery for an unsaved/imported MCP definition before allowed_tools is known. */
  async discoverTools(
    draft: Omit<McpDefinition, 'allowed_tools'> & { allowed_tools?: string[] },
    signal?: AbortSignal,
  ): Promise<McpProbeResult> {
    checkSignal(signal);
    const definition: McpDefinition = {
      ...draft,
      allowed_tools: draft.allowed_tools?.length ? draft.allowed_tools : ['crossnode-discover'],
    } as McpDefinition;
    this.validate(definition);
    const abort = new AbortController();
    const stop = () => abort.abort();
    signal?.addEventListener('abort', stop, { once: true });
    let connection: Connection | null = null;
    try {
      const { source } = await this.identity(definition);
      checkSignal(signal);
      connection = await this.connect(definition, abort, source, true);
      checkSignal(signal);
      const tools = [...connection.tools.values()];
      return {
        extension_id: definition.id,
        connector_node_id: definition.node_id,
        execution_node_id: definition.transport.type === 'stdio' ? definition.node_id : null,
        execution_location:
          definition.transport.type === 'stdio' ? 'node_process' : 'remote_http_service',
        service_origin:
          definition.transport.type === 'http' ? new URL(definition.transport.url).origin : null,
        connected: true,
        ready: tools.length > 0,
        tools,
        missing_allowed_tools: [],
        ...(connection.warnings.length ? { warnings: connection.warnings } : {}),
        authentication: 'connection_accepted_not_independently_verified',
        model_called: false,
        os_sandbox: false,
        process_containment:
          definition.node_id === 'local' && definition.transport.type === 'stdio'
            ? process.platform === 'win32'
              ? 'windows-job-object'
              : 'posix-process-group'
            : 'external-transport',
      };
    } finally {
      signal?.removeEventListener('abort', stop);
      abort.abort();
      if (connection) {
        await connection.client.close().catch(() => {});
        await connection.transport.close().catch(() => {});
      }
    }
  }
  async call(
    definition: McpDefinition,
    session: string,
    tool: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    expectedToolSchemaHash?: string,
    validateAuthority?: () => void,
    onElicitation?: McpElicitationHandler,
  ): Promise<CallToolResult> {
    this.validate(definition);
    checkSignal(signal);
    if (!definition.allowed_tools.includes(tool))
      fail('SCOPE_DENIED', 'This MCP tool is not explicitly allowed.');
    if (bytes(args) > MAX_ARGUMENT_BYTES) fail('OUTPUT_LIMIT', 'MCP arguments exceed their limit.');
    const key = this.key(session, definition.id);
    if (this.busy.has(key))
      fail('BUSY', 'This session already has an active call to this MCP service.');
    this.busy.add(key);
    let submitted = false;
    let activeConnection: Connection | undefined;
    let interactive: { connection: Connection; context: ElicitationContext } | undefined;
    const stop = () => void this.closeEntry(key);
    signal?.addEventListener('abort', stop, { once: true });
    try {
      const connection = await this.connection(definition, session);
      activeConnection = connection;
      checkSignal(signal);
      if (connection.discoveredVersion !== connection.catalogVersion) {
        await this.discover(
          definition,
          connection,
          AbortSignal.any([
            ...(signal ? [signal] : []),
            AbortSignal.timeout(this.timeout(definition, 'startup')),
          ]),
        );
        checkSignal(signal);
        if (connection.discoveredVersion !== connection.catalogVersion)
          fail(
            'MCP_CATALOG_CHANGED',
            'MCP tool discovery changed during refresh. No tool call was submitted.',
          );
      }
      const validator = connection.validators.get(tool);
      if (!validator)
        fail('MCP_TOOL_UNAVAILABLE', 'The allowed MCP tool was not returned by the server.');
      const metadata = connection.tools.get(tool)!;
      if (
        expectedToolSchemaHash &&
        expectedToolSchemaHash !==
          hash(
            canonical({
              inputSchema: metadata.inputSchema,
              outputSchema: metadata.outputSchema ?? null,
            }),
          )
      )
        fail(
          'MCP_CATALOG_CHANGED',
          'The MCP tool schema differs from the owner-approved session catalogue. No tool call was submitted.',
        );
      if (!validator(args).valid)
        fail('INVALID_REQUEST', 'MCP arguments do not match the discovered tool schema.');
      if (this.closedSessions.has(session) || this.closed || connection.closed)
        fail('SESSION_CLOSED', 'MCP access ended before tool submission.');
      checkSignal(signal);
      validateAuthority?.();
      if (onElicitation) {
        const deadline = new McpExecutionDeadline(this.timeout(definition, 'call'));
        const context: ElicitationContext = {
          session,
          handler: onElicitation,
          validateAuthority,
          deadline,
          requests: new Map(),
          signal: AbortSignal.any([
            connection.lifetime,
            deadline.abort.signal,
            AbortSignal.timeout(MAX_INTERACTIVE_CALL_MS),
            ...(signal ? [signal] : []),
          ]),
        };
        connection.elicitation = context;
        connection.transportState.interactive = true;
        interactive = { connection, context };
      }
      submitted = true;
      const result = await connection.client.callTool({ name: tool, arguments: args }, undefined, {
        signal: interactive?.context.signal ?? signal,
        timeout: onElicitation ? MAX_INTERACTIVE_CALL_MS : this.timeout(definition, 'call'),
        maxTotalTimeout: onElicitation ? MAX_INTERACTIVE_CALL_MS : this.timeout(definition, 'call'),
        resetTimeoutOnProgress: false,
      });
      if (bytes(result) > MAX_RESULT_BYTES) fail('OUTPUT_LIMIT', 'MCP result exceeds its limit.');
      const outputValidator = connection.outputValidators.get(tool);
      if (
        outputValidator &&
        (!result.isError || result.structuredContent) &&
        !outputValidator(result.structuredContent).valid
      )
        fail('MCP_PROTOCOL_ERROR', 'MCP tool output does not match its declared schema.');
      if (this.closedSessions.has(session) || signal?.aborted)
        fail('SESSION_CLOSED', 'MCP access ended before the result was delivered.');
      if (result.isError) {
        const entry = this.entries.get(key);
        if (entry) entry.reusable = false;
      }
      return redacted(result as CallToolResult, connection.secrets);
    } catch (error) {
      if (submitted) {
        this.uncertain.add(key);
        await this.closeEntry(key);
        throw runtimeError(
          'MCP_EFFECT_UNKNOWN',
          withStderrDetail(
            'The MCP call may have executed without a confirmed usable result. It was not retried; reconcile the original operation.',
            activeConnection?.transport,
            activeConnection?.secrets ?? [],
          ),
        );
      }
      if (error instanceof CrossnodeError) {
        if (error.code === 'MCP_UNAVAILABLE' && activeConnection) {
          if (activeConnection.closed) {
            await activeConnection.transport.close().catch(() => {});
          }
          throw runtimeError(
            error.code,
            withStderrDetail(error.message, activeConnection.transport, activeConnection.secrets),
          );
        }
        throw error;
      }
      if (activeConnection?.closed) {
        await activeConnection.transport.close().catch(() => {});
      }
      throw runtimeError(
        'MCP_UNAVAILABLE',
        withStderrDetail(
          'MCP preparation failed; no tool call was submitted.',
          activeConnection?.transport,
          activeConnection?.secrets ?? [],
        ),
      );
    } finally {
      if (interactive) {
        if (interactive.connection.elicitation === interactive.context)
          interactive.connection.elicitation = undefined;
        interactive.connection.transportState.interactive = false;
        interactive.context.deadline.close();
        interactive.context.requests.clear();
      }
      signal?.removeEventListener('abort', stop);
      this.busy.delete(key);
    }
  }
  async closeSession(session: string) {
    id.parse(session);
    this.closedSessions.add(session);
    this.releasing.delete(session);
    this.scopes.delete(session);
    const parked = [...this.idle.entries()].filter(([, value]) => value.session === session);
    for (const [key, value] of parked) {
      clearTimeout(value.timer);
      this.idle.delete(key);
    }
    await Promise.all([
      ...[...new Set([...this.entries.keys(), ...this.closingEntries.keys()])]
        .filter((key) => key.startsWith(session + ':'))
        .map((key) => this.closeEntry(key)),
      ...parked.map(([, value]) => this.dispose(value.entry)),
    ]);
  }
  retainedSessions(): string[] {
    return [...new Set([...this.idle.values()].map((value) => value.session))];
  }
  /** Immediately dispose idle MCP processes owned by these sessions that are no longer allowed. */
  async closeIdleExcluded(
    sessions: Iterable<string>,
    filter: { extensionIds?: readonly string[]; disabledExtensionIds?: readonly string[] },
  ) {
    const sessionSet = new Set(sessions);
    if (!sessionSet.size) return;
    const allowed = filter.extensionIds ? new Set(filter.extensionIds) : null;
    const disabled = new Set(filter.disabledExtensionIds ?? []);
    const parked = [...this.idle.entries()].filter(([key, value]) => {
      if (!sessionSet.has(value.session)) return false;
      const sep = key.lastIndexOf(':');
      if (sep < 0) return false;
      const extensionId = key.slice(sep + 1);
      return disabled.has(extensionId) || (allowed !== null && !allowed.has(extensionId));
    });
    for (const [key, value] of parked) {
      clearTimeout(value.timer);
      this.idle.delete(key);
    }
    await Promise.all(parked.map(([, value]) => this.dispose(value.entry)));
  }
  /** End all access for the old turn before retaining any inert connection. */
  async releaseSession(session: string) {
    id.parse(session);
    const scope = this.scopes.get(session);
    if (!scope || this.closed) return this.closeSession(session);
    this.closedSessions.add(session);
    this.scopes.delete(session);
    this.releasing.add(session);
    try {
      for (const [key, entry] of this.entries) {
        if (!key.startsWith(session + ':')) continue;
        if (this.busy.has(key) || this.uncertain.has(key) || entry.reusable === false) {
          await this.closeEntry(key);
          continue;
        }
        const connection = await entry.promise.catch(() => null);
        if (this.entries.get(key) !== entry) continue;
        this.entries.delete(key);
        if (
          !connection ||
          connection.closed ||
          this.closed ||
          !this.releasing.has(session) ||
          entry.abort.signal.aborted
        ) {
          await this.dispose(entry);
          continue;
        }
        const idleKey = scope + ':' + key.slice(session.length + 1);
        const previous = this.idle.get(idleKey);
        if (previous) {
          clearTimeout(previous.timer);
          this.idle.delete(idleKey);
          await this.dispose(previous.entry);
        }
        if (this.closed || !this.releasing.has(session)) {
          await this.dispose(entry);
          continue;
        }
        const timer = setTimeout(() => {
          if (this.idle.get(idleKey)?.entry !== entry) return;
          this.idle.delete(idleKey);
          void this.dispose(entry);
        }, this.options.idleTimeoutMs ?? 300000);
        timer.unref();
        this.idle.set(idleKey, { entry, session, timer });
        while (this.idle.size > (this.options.maxIdleConnections ?? 8)) {
          const [oldKey, old] = this.idle.entries().next().value!;
          this.idle.delete(oldKey);
          clearTimeout(old.timer);
          await this.dispose(old.entry);
        }
      }
    } finally {
      this.releasing.delete(session);
    }
  }
  async closeAll() {
    this.closed = true;
    const idle = [...this.idle.values()];
    this.idle.clear();
    this.scopes.clear();
    for (const value of idle) clearTimeout(value.timer);
    await Promise.all([
      ...[...new Set([...this.entries.keys(), ...this.closingEntries.keys()])].map((key) =>
        this.closeEntry(key),
      ),
      ...idle.map((value) => this.dispose(value.entry)),
    ]);
  }
}
