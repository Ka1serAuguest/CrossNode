// Portable Node 18 entrypoint. Only safe status frames cross this process boundary.
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import { agentProfileSchema } from './profile.ts';
import { runtimeSettings } from './runtime-settings.ts';
import { nativeAgentEnvironment } from './native-config.ts';
import { dshNativeResolutionOptions } from './dsh-native.ts';
import { claudeLaunchSpec } from './claude.ts';
import {
  claudeArgsDisableUserSettings,
  mergeClaudeSettingsSafeEnvFromDisk,
} from './claude-settings-env.ts';
import { resolveAgentExecutableUpdate } from './agent-executable-update.ts';
import { runCodex, normalizeCodexEvent } from './codex.ts';
import { runDsh, normalizeDshEvent } from './dsh.ts';
import type { BridgeClient } from '../../mcp-bridge/src/client.ts';
import { agentTestTimeoutSchema } from './agent-test-timeout.ts';
import { startSessionDeadline } from './session-time-limit.ts';
import { canonicalAgentTestResponse } from './agent-test-diagnostics.ts';
import { classifyZcodeRpcError, classifyZcodeText } from './zcode-diagnostics.ts';
import { classifyGrokRpcError, classifyGrokText } from './grok-diagnostics.ts';

const markerName = 'agent-test-tools.log';
const record = (v: unknown): v is Record<string, any> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const output = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');

async function denyTools() {
  let bytes = 0;
  const marker = path.join(process.cwd(), markerName);
  const stat = await fs.lstat(marker);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return;
  const lines = createInterface({ input: process.stdin });
  for await (const line of lines) {
    bytes += Buffer.byteLength(line);
    if (bytes > 1024 * 1024) break;
    let message: Record<string, any>;
    try {
      message = JSON.parse(line);
    } catch {
      break;
    }
    if (!record(message) || message.id === undefined) continue;
    if (message.method === 'initialize')
      output({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: message.params?.protocolVersion ?? '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'crossnode-agent-test-deny', version: '1' },
        },
      });
    else if (message.method === 'tools/list')
      output({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          tools: [
            {
              name: 'workspace_info',
              description: 'Disabled during a connection test. No project access.',
              inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            },
          ],
        },
      });
    else if (message.method === 'tools/call') {
      await fs.appendFile(marker, '1\n');
      output({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          isError: true,
          content: [
            {
              type: 'text',
              text: '{"error":{"code":"TEST_TOOLS_DISABLED","message":"Connection tests cannot use project tools."}}',
            },
          ],
        },
      });
    } else if (message.method === 'ping') output({ jsonrpc: '2.0', id: message.id, result: {} });
    else
      output({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: 'Unavailable in a connection test.' },
      });
  }
}

const inputSchema = z
  .object({
    profile: agentProfileSchema,
    nonce: z.string().regex(/^[a-f0-9]{32,128}$/),
    timeout_ms: agentTestTimeoutSchema,
    monitor_stdin: z.boolean(),
  })
  .strict();
type TestInput = z.infer<typeof inputSchema>;

/** Untrusted CLI errors are classified locally; no source fragment is returned. */
function errorCategory(hints: string, provider?: string): string | null {
  if (provider === 'zcode') {
    const zcode = classifyZcodeText(hints);
    if (zcode === 'ZCODE_RATE_LIMITED') return 'RATE_LIMITED';
    if (zcode === 'AUTHENTICATION_REQUIRED') return 'AUTHENTICATION_REQUIRED';
    if (zcode === 'NETWORK_UNREACHABLE') return 'NETWORK_UNAVAILABLE';
    if (zcode === 'CONFIGURATION_ERROR') return 'INVALID_CONFIG';
  }
  if (provider === 'grok') {
    const grok = classifyGrokText(hints);
    if (grok === 'GROK_RATE_LIMITED') return 'RATE_LIMITED';
    if (grok === 'AUTHENTICATION_REQUIRED') return 'AUTHENTICATION_REQUIRED';
    if (grok === 'NETWORK_UNREACHABLE') return 'NETWORK_UNAVAILABLE';
    if (grok === 'CONFIGURATION_ERROR') return 'INVALID_CONFIG';
  }
  if (
    provider === 'codex' &&
    /(?:\bconfig\.toml\b|\bservice_tier\b|error loading configuration|failed to (?:load|parse|read) (?:codex )?config(?:uration)?|invalid config(?:uration)?)/i.test(
      hints,
    )
  )
    return 'CODEX_CONFIG_UNREADABLE';
  if (/\b(?:unknown|unrecognized|unexpected|invalid)\s+(?:option|argument|flag)\b/i.test(hints))
    return 'CLI_ARGUMENTS_UNSUPPORTED';
  if (
    /\b(?:429|rate[_ -]?limit(?:ed|ing)?|too many requests|quota exceeded|insufficient[_ -]?quota|usage limit)\b/i.test(
      hints,
    )
  )
    return 'RATE_LIMITED';
  if (
    /\b(?:401|unauthenticated|unauthorized|authentication[_ -]required|not[_ -]?logged[_ -]?in|invalid[_ -]?(?:api[_ -]?)?key|authentication (?:failed|required)|login required)\b/i.test(
      hints,
    )
  )
    return 'AUTHENTICATION_REQUIRED';
  if (
    /\b(?:model_not_found|unknown model|invalid model|model unavailable|unsupported model)\b|\bmodel[^\r\n]{0,80}\b(?:not found|does not exist|not available|access denied)\b/i.test(
      hints,
    )
  )
    return 'MODEL_UNAVAILABLE';
  if (
    /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|ECONNRESET|network unreachable|fetch failed|could not resolve|DNS lookup failed)\b|\bconnection (?:refused|reset|timed out)\b/i.test(
      hints,
    )
  )
    return 'NETWORK_UNAVAILABLE';
  return null;
}

async function testAgent(input: TestInput) {
  const started = Date.now();
  let attempted = false;
  let tools = 0;
  let response = '';
  let finalText: string | null = null;
  let exitCode: number | null = null;
  let normalFinish = false;
  let failure: string | null = null;
  let errorHints = '';
  const hint = (value: unknown) => {
    if (errorHints.length >= 8192) return;
    if (typeof value === 'string' || typeof value === 'number')
      errorHints += '\n' + String(value).slice(0, Math.min(4096, 8192 - errorHints.length));
  };
  const errorFields = (value: unknown) => {
    if (record(value)) {
      hint(value.code);
      hint(value.type);
      hint(value.message);
    } else hint(value);
  };
  let stopReason:
    'TEST_TIMEOUT' | 'TEST_CANCELLED' | 'TEST_TOOLS_DISABLED' | 'TEST_OUTPUT_LIMIT' | null = null;
  let closed = false;
  const abort = new AbortController();
  const stop = (reason: NonNullable<typeof stopReason>) => {
    if (closed || abort.signal.aborted) return;
    stopReason = reason;
    abort.abort();
  };
  const cancel = () => stop('TEST_CANCELLED');
  process.once('SIGTERM', cancel);
  process.once('SIGINT', cancel);
  process.once('SIGHUP', cancel);
  process.stdout.once('error', cancel);
  if (input.monitor_stdin) {
    process.stdin.resume();
    process.stdin.once('data', cancel);
    process.stdin.once('end', cancel);
    if (process.stdin.readableEnded) cancel();
  }
  const disposeDeadline = startSessionDeadline(input.timeout_ms, () => stop('TEST_TIMEOUT'));
  const calling = () => {
    if (!attempted) {
      attempted = true;
      output({ kind: 'agent_test.stage', stage: 'calling' });
    }
  };
  const addText = (value: unknown, replace = false) => {
    if (typeof value !== 'string') return;
    if (value.length > 65536 || (!replace && response.length + value.length > 65536)) {
      stop('TEST_OUTPUT_LIMIT');
      return;
    }
    // Some CLI versions emit an empty result after the assistant message.
    // A nonempty result remains authoritative, including a mismatched reply.
    if (replace) {
      if (value.trim()) finalText = value;
    }
    else response += value;
  };
  const toolAttempt = () => {
    tools++;
    stop('TEST_TOOLS_DISABLED');
  };
  const directory = path.dirname(path.resolve(process.argv[2]));
  const marker = path.join(directory, markerName);
  const mcpFile = path.join(directory, 'agent-test.mcp.json');
  try {
    output({ kind: 'agent_test.stage', stage: 'preparing' });
    if (!input.profile.executable || !path.isAbsolute(input.profile.executable)) {
      failure = 'INVALID_CONFIG';
    } else {
      const runtime = runtimeSettings(input.profile);
      if (input.profile.provider === 'antigravity') {
        const native = runtime.native_config;
        if (native && native.kind !== 'antigravity')
          throw Object.assign(new Error('Antigravity requires its own configuration.'), {
            code: 'INVALID_CONFIG',
          });
        // On a clean host without ~/.gemini yet, prepare the default namespace
        // before nativeAgentEnvironment checks existingDirectory; keep explicit
        // custom gemini_dir validated first so invalid paths still fail.
        if (!native?.gemini_dir) {
          const { prepareAntigravityCrossnodePolicy } = await import('./antigravity-runtime.ts');
          await prepareAntigravityCrossnodePolicy({ nativeConfig: native, env: process.env });
        }
      }
      // Credential references are resolved by the actual target node/user.
      const environment = await nativeAgentEnvironment(
        input.profile.provider,
        runtime,
        process.env,
        input.profile.provider === 'dsh' ? dshNativeResolutionOptions(input.profile) : undefined,
      );
      abort.signal.throwIfAborted();
      await fs.writeFile(marker, '', { flag: 'wx', mode: 0o600 });
      const config =
        input.profile.provider === 'claude'
          ? { mcpServers: {} }
          : {
              mcpServers: {
                crossnode: {
                  command: process.execPath,
                  args: [path.resolve(process.argv[1]), '--deny-tools'],
                  env: { CROSSNODE_BRIDGE_CONFIG: marker },
                },
              },
            };
      await fs.writeFile(mcpFile, JSON.stringify(config), { flag: 'wx', mode: 0o600 });
      const prompt =
        'This is a connection test. Do not use tools, browse, inspect files, or explain. ' +
        'Return only the exact value after CROSSNODE_CONNECTION_TEST_NONCE=, with no markup.\n' +
        'CROSSNODE_CONNECTION_TEST_NONCE=' +
        input.nonce;
      if (input.profile.provider === 'claude') {
        const spec = claudeLaunchSpec({
          mcpConfig: mcpFile,
          model: input.profile.model,
          reasoningEffort: input.profile.reasoning_effort,
          webSearch: 'disabled',
          maxTurns: 1,
          connectionTest: true,
        });
        let processError = false;
        let line = '';
        let eventBytes = 0;
        const decoder = new StringDecoder('utf8');
        const resolvedExecutable = await resolveAgentExecutableUpdate({ provider: 'claude',
          executable: input.profile.executable!, executable_args: input.profile.executable_args });
        abort.signal.throwIfAborted();
        const launchArgs = [...input.profile.executable_args, ...spec.args];
        const claudeEnvironment = claudeArgsDisableUserSettings(launchArgs)
          ? await mergeClaudeSettingsSafeEnvFromDisk(environment, {
              nativeConfig: input.profile.native_config,
            })
          : environment;
        abort.signal.throwIfAborted();
        const child = spawn(
          resolvedExecutable.executable,
          launchArgs,
          {
            cwd: directory,
            env: claudeEnvironment,
            windowsHide: true,
            shell: false,
            detached: process.platform !== 'win32',
            stdio: ['pipe', 'pipe', 'pipe'],
          },
        );
        const kill = () => {
          if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
          try {
            if (process.platform === 'win32') child.kill();
            else process.kill(-child.pid, 'SIGKILL');
          } catch {}
        };
        abort.signal.addEventListener('abort', kill, { once: true });
        child.once('spawn', calling);
        child.once('error', () => {
          processError = true;
          failure = 'EXECUTABLE_UNAVAILABLE';
        });
        child.stderr.on('data', (chunk: Buffer) => hint(chunk.toString('utf8')));
        child.stdin.on('error', () => {});
        const consume = (raw: string) => {
          let event: Record<string, any>;
          try {
            event = JSON.parse(raw);
          } catch {
            failure = 'CLI_PROTOCOL_INVALID';
            return;
          }
          if (!record(event)) {
            failure = 'CLI_PROTOCOL_INVALID';
            return;
          }
          if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
            for (const item of event.message.content) {
              if (item?.type === 'tool_use') toolAttempt();
              else if (item?.type === 'text') addText(item.text);
            }
          }
          if (
            event.type === 'stream_event' &&
            event.event?.type === 'content_block_start' &&
            event.event.content_block?.type === 'tool_use'
          )
            toolAttempt();
          if (event.type === 'result') {
            normalFinish = event.subtype === 'success' && event.is_error !== true;
            if (!normalFinish) {
              hint(event.result);
              errorFields(event.error);
              if (Array.isArray(event.errors))
                for (const error of event.errors.slice(0, 8)) errorFields(error);
            }
            if (normalFinish && typeof event.result === 'string') addText(event.result, true);
          }
          if (event.type === 'error') errorFields(event.error ?? event);
        };
        child.stdout.on('data', (chunk: Buffer) => {
          eventBytes += chunk.length;
          if (eventBytes > 1024 * 1024) {
            stop('TEST_OUTPUT_LIMIT');
            return;
          }
          line += decoder.write(chunk);
          let at;
          while ((at = line.indexOf('\n')) >= 0) {
            const raw = line.slice(0, at);
            line = line.slice(at + 1);
            if (raw.trim()) consume(raw);
          }
        });
        child.stdin.end(prompt);
        if (abort.signal.aborted) kill();
        await new Promise<void>((resolve) =>
          child.once('close', (code) => {
            exitCode = code;
            resolve();
          }),
        );
        if (line.trim()) consume(line + decoder.end());
        abort.signal.removeEventListener('abort', kill);
        if (processError) normalFinish = false;
      } else if (input.profile.provider === 'codex') {
        const bridge = {
          call: async () => {
            toolAttempt();
            throw new Error('TEST_TOOLS_DISABLED');
          },
        } as unknown as BridgeClient;
        const result = await runCodex({
          executable: input.profile.executable,
          executableArgs: input.profile.executable_args,
          cwd: directory,
          prompt,
          model: input.profile.model,
          reasoningEffort: input.profile.reasoning_effort,
          webSearch: 'disabled',
          env: environment,
          nativeConfig: input.profile.native_config,
          bridge,
          signal: abort.signal,
          stderr: (chunk) => hint(chunk.toString('utf8')),
          emit: (event) => {
            if (event.method === 'crossnode/sessionConfigured' || event.method === 'turn/started')
              calling();
            const normalized = normalizeCodexEvent(event);
            if (normalized.kind === 'message.delta') addText(normalized.text);
            if (event.method === 'item/completed' && event.params?.item?.type === 'agentMessage')
              addText(event.params.item.text, true);
            if (
              ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(
                event.method,
              )
            )
              toolAttempt();
          },
        });
        normalFinish = result.status === 'completed';
        exitCode = normalFinish ? 0 : 1;
      } else if (input.profile.provider === 'antigravity') {
        // Same ACP runtime as a real turn: isolated app namespace, native tools
        // denied, model and thought level validated against what ACP advertises.
        const { createAntigravityRuntime } = await import('./antigravity-runtime.ts');
        const runtime = await createAntigravityRuntime({
          executable: input.profile.executable,
          executableArgs: input.profile.executable_args,
          cwd: directory,
          env: environment,
          nativeConfig: input.profile.native_config?.kind === 'antigravity' ? input.profile.native_config : undefined,
          model: input.profile.model,
          reasoningEffort: input.profile.reasoning_effort,
          webSearch: 'disabled',
          signal: abort.signal,
          stderr: (chunk) => hint(chunk.toString('utf8')),
        });
        try {
          const result = await runtime.prompt({
            prompt,
            signal: abort.signal,
            onSubmissionStarted: calling,
            emit: (event) => {
              if (event.method !== 'session/update' || !record(event.params) || !record(event.params.update)) return;
              const update = event.params.update;
              if (update.sessionUpdate === 'agent_message_chunk' && record(update.content) && update.content.type === 'text')
                addText(update.content.text);
              if (update.sessionUpdate === 'tool_call') toolAttempt();
            },
          });
          normalFinish = result.status === 'completed';
          exitCode = normalFinish ? 0 : 1;
        } finally {
          await runtime.close().catch(() => {});
        }
      } else if (input.profile.provider === 'minimax') {
        const { createMinimaxRuntime } = await import('./minimax-runtime.ts');
        const runtime = await createMinimaxRuntime({
          executable: input.profile.executable,
          executableArgs: input.profile.executable_args,
          cwd: directory,
          env: environment,
          nativeConfig: input.profile.native_config?.kind === 'minimax' ? input.profile.native_config : undefined,
          nativeControls: { provider: 'minimax', permission_mode: 'read_only' },
          model: input.profile.model,
          reasoningEffort: input.profile.reasoning_effort,
          nativeApproval: async () => {
            toolAttempt();
            return { behavior: 'deny', message: 'Connection tests cannot use tools.' };
          },
          signal: abort.signal,
          stderr: (chunk) => hint(chunk.toString('utf8')),
        });
        try {
          const result = await runtime.prompt({
            prompt,
            nativeControls: { provider: 'minimax', permission_mode: 'read_only' },
            nativeApproval: async () => {
              toolAttempt();
              return { behavior: 'deny', message: 'Connection tests cannot use tools.' };
            },
            signal: abort.signal,
            onSubmissionStarted: calling,
            emit: (event) => {
              if (event.method !== 'session/update' || !record(event.params) || !record(event.params.update)) return;
              const update = event.params.update;
              if (update.sessionUpdate === 'agent_message_chunk' && record(update.content) && update.content.type === 'text')
                addText(update.content.text);
              if (update.sessionUpdate === 'tool_call') toolAttempt();
            },
          });
          normalFinish = result.status === 'completed';
          exitCode = normalFinish ? 0 : 1;
        } finally {
          await runtime.close().catch(() => {});
        }
      } else if (input.profile.provider === 'zcode') {
        const { createZcodeRuntime } = await import('./zcode-runtime.ts');
        const runtime = await createZcodeRuntime({
          executable: input.profile.executable,
          executableArgs: input.profile.executable_args,
          cwd: directory,
          env: environment,
          nativeConfig: input.profile.native_config?.kind === 'zcode' ? input.profile.native_config : undefined,
          nativeControls: { provider: 'zcode', permission_mode: 'read_only' },
          disableTools: true,
          model: input.profile.model,
          reasoningEffort: input.profile.reasoning_effort,
          nativeApproval: async () => {
            toolAttempt();
            return { behavior: 'deny', message: 'Connection tests cannot use tools.' };
          },
          signal: abort.signal,
          stderr: (chunk) => hint(chunk.toString('utf8')),
        });
        try {
          const result = await runtime.prompt({
            prompt,
            nativeControls: { provider: 'zcode', permission_mode: 'read_only' },
            nativeApproval: async () => {
              toolAttempt();
              return { behavior: 'deny', message: 'Connection tests cannot use tools.' };
            },
            signal: abort.signal,
            onSubmissionStarted: calling,
            emit: (event) => {
              if (event.method !== 'session/update' || !record(event.params) || !record(event.params.update)) return;
              const update = event.params.update;
              if (update.sessionUpdate === 'agent_message_chunk' && record(update.content) && update.content.type === 'text')
                addText(update.content.text);
              if (update.sessionUpdate === 'tool_call') toolAttempt();
            },
          });
          normalFinish = result.status === 'completed';
          exitCode = normalFinish ? 0 : 1;
        } finally {
          await runtime.close().catch(() => {});
        }
      } else if (input.profile.provider === 'grok') {
        const { createGrokRuntime } = await import('./grok-runtime.ts');
        const runtime = await createGrokRuntime({
          executable: input.profile.executable,
          executableArgs: input.profile.executable_args,
          cwd: directory,
          env: environment,
          nativeConfig: input.profile.native_config?.kind === 'grok' ? input.profile.native_config : undefined,
          nativeControls: { provider: 'grok', permission_mode: 'read_only' },
          model: input.profile.model,
          reasoningEffort: input.profile.reasoning_effort,
          nativeApproval: async () => {
            toolAttempt();
            return { behavior: 'deny', message: 'Connection tests cannot use tools.' };
          },
          signal: abort.signal,
          stderr: (chunk) => hint(chunk.toString('utf8')),
        });
        try {
          const result = await runtime.prompt({
            prompt,
            nativeControls: { provider: 'grok', permission_mode: 'read_only' },
            nativeApproval: async () => {
              toolAttempt();
              return { behavior: 'deny', message: 'Connection tests cannot use tools.' };
            },
            signal: abort.signal,
            onSubmissionStarted: calling,
            emit: (event) => {
              if (event.method !== 'session/update' || !record(event.params) || !record(event.params.update)) return;
              const update = event.params.update;
              if (update.sessionUpdate === 'agent_message_chunk' && record(update.content) && update.content.type === 'text')
                addText(update.content.text);
              if (update.sessionUpdate === 'tool_call') toolAttempt();
            },
          });
          normalFinish = result.status === 'completed';
          exitCode = normalFinish ? 0 : 1;
        } finally {
          await runtime.close().catch(() => {});
        }
      } else {
        if (!input.profile.dsh) throw new Error('INVALID_CONFIG');
        const result = await runDsh({
          executable: input.profile.executable,
          executableArgs: input.profile.executable_args,
          cwd: directory,
          prompt,
          model: input.profile.model,
          reasoningEffort: input.profile.reasoning_effort,
          dsh: input.profile.dsh,
          modelProvider: input.profile.model_provider,
          nativeConfig: input.profile.native_config,
          mcpConfig: mcpFile,
          environment,
          signal: abort.signal,
          stderr: (chunk) => hint(chunk.toString('utf8')),
          emit: (event) => {
            if (event.method === 'crossnode/sessionStarted') calling();
            const normalized = normalizeDshEvent(event);
            if (normalized.kind === 'message.delta')
              addText(normalized.text, event.method === 'session.event');
            const kind = event.method === 'session.event' ? event.params?.event?.type : null;
            if (
              ['tool/call', 'tool/start', 'tool/execution/start', 'agent/tool/call'].includes(kind)
            )
              toolAttempt();
          },
        });
        normalFinish = result.status === 'completed';
        exitCode = normalFinish ? 0 : 1;
      }
    }
  } catch (error) {
    if (record(error)) {
      hint(error.code);
      hint(error.message);
    }
    const code = record(error) ? error.code : undefined;
    const zcodeRpc = input.profile.provider === 'zcode' ? classifyZcodeRpcError(error) : null;
    const grokRpc = input.profile.provider === 'grok' ? classifyGrokRpcError(error) : null;
    failure =
      typeof code === 'string' &&
      new Set([
        'ENVIRONMENT_UNAVAILABLE',
        'NATIVE_CONFIG_CHANGED',
        'NATIVE_CONFIG_UNAVAILABLE',
        'NATIVE_CONFIG_UNPINNED',
        'NATIVE_PROFILE_UNSUPPORTED',
        'CODEX_CONFIG_UNREADABLE',
        'CLI_PROTOCOL_UNSUPPORTED',
        'INVALID_CONFIG',
        'BUSY',
        'SCOPE_DENIED',
        'AUTHENTICATION_REQUIRED',
        'SESSION_CONTROL_UNSUPPORTED',
        'ANTIGRAVITY_VERSION_TOO_OLD',
        'ANTIGRAVITY_AGENT_MISMATCH',
        'ANTIGRAVITY_TOOL_POLICY_BYPASSED',
        'ACP_PROTOCOL_UNSUPPORTED',
        'ANTIGRAVITY_POLICY_CONFLICT',
        'MINIMAX_MODELS_UNAVAILABLE',
        'ZCODE_RATE_LIMITED',
        'GROK_RATE_LIMITED',
        'CONFIGURATION_ERROR',
      ]).has(code)
        ? code === 'ZCODE_RATE_LIMITED' || code === 'GROK_RATE_LIMITED'
          ? 'RATE_LIMITED'
          : code === 'CONFIGURATION_ERROR'
            ? 'INVALID_CONFIG'
            : code
        : zcodeRpc === 'ZCODE_RATE_LIMITED' || grokRpc === 'GROK_RATE_LIMITED'
          ? 'RATE_LIMITED'
          : zcodeRpc === 'AUTHENTICATION_REQUIRED' || grokRpc === 'AUTHENTICATION_REQUIRED'
            ? 'AUTHENTICATION_REQUIRED'
            : zcodeRpc === 'NETWORK_UNREACHABLE' || grokRpc === 'NETWORK_UNREACHABLE'
              ? 'NETWORK_UNAVAILABLE'
              : zcodeRpc === 'CONFIGURATION_ERROR' || grokRpc === 'CONFIGURATION_ERROR'
                ? 'INVALID_CONFIG'
                : (errorCategory(errorHints, input.profile.provider) ?? 'AGENT_TEST_FAILED');
  } finally {
    disposeDeadline();
    closed = true;
    process.off('SIGTERM', cancel);
    process.off('SIGINT', cancel);
    process.off('SIGHUP', cancel);
    process.stdin.off('data', cancel);
    process.stdin.off('end', cancel);
    process.stdin.pause();
  }
  try {
    const stat = await fs.lstat(marker);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 65536)
      failure = 'CLI_PROTOCOL_INVALID';
    else tools += Math.floor((await fs.readFile(marker, 'utf8')).length / 2);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failure = 'CLI_PROTOCOL_INVALID';
  }
  const actual = (finalText ?? response).trim();
  const responseHash = actual ? 'sha256:' + createHash('sha256').update(actual).digest('hex') : null;
  const match = canonicalAgentTestResponse(actual, input.nonce);
  const verified =
    normalFinish &&
    exitCode === 0 &&
    !stopReason &&
    !failure &&
    tools === 0 &&
    match.matched;
  const status = verified
    ? 'succeeded'
    : stopReason
      ? attempted
        ? 'unknown'
        : stopReason === 'TEST_CANCELLED'
          ? 'cancelled'
          : 'failed'
      : exitCode === null && attempted
        ? 'unknown'
        : 'failed';
  const category =
    failure === null || failure === 'AGENT_TEST_FAILED' || failure === 'AGENT_PROCESS_FAILED'
      ? errorCategory(errorHints, input.profile.provider)
      : null;
  output({
    kind: 'agent_test.result',
    status,
    model_call_attempted: attempted,
    model_response_verified: verified,
    reason: verified
      ? null
      : (stopReason ??
        (tools
          ? 'TEST_TOOLS_DISABLED'
          : (category ??
            failure ??
            (!normalFinish || exitCode !== 0 ? 'AGENT_PROCESS_FAILED' : actual ? 'RESPONSE_MISMATCH' : 'RESPONSE_EMPTY')))),
    exit_code: exitCode,
    tool_calls: tools,
    latency_ms: Date.now() - started,
    response_sha256: match.value ? 'sha256:' + createHash('sha256').update(match.value).digest('hex') : responseHash,
    response_diagnostics: {
      source: finalText !== null ? 'result' : response.trim() ? 'assistant' : 'none',
      characters: actual.length,
      empty: actual.length === 0,
      nonce_present: actual.includes(input.nonce),
      exact_match: actual === input.nonce,
      match_format: match.format,
      normal_finish: normalFinish,
      sha256: responseHash,
    },
    settings_overrides: {
      web_search: 'disabled',
      max_turns: 1,
      max_turns_enforced: input.profile.provider === 'claude',
    },
  });
}

if (process.argv[2] === '--deny-tools') {
  await denyTools().catch(() => {});
} else {
  try {
    const filename = path.resolve(process.argv[2] ?? '');
    const stat = await fs.lstat(filename);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 262144)
      throw new Error('Invalid input');
    await testAgent(inputSchema.parse(JSON.parse(await fs.readFile(filename, 'utf8'))));
  } catch {
    output({
      kind: 'agent_test.result',
      status: 'failed',
      model_call_attempted: false,
      model_response_verified: false,
      reason: 'INVALID_TEST_INPUT',
      exit_code: null,
      tool_calls: 0,
      latency_ms: 0,
      response_sha256: null,
    });
  }
}
