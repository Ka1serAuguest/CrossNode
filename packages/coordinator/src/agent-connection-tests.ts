import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import type { DatabaseSync } from 'node:sqlite';
import type { ClientChannel, SFTPWrapper } from 'ssh2';
import { z } from 'zod';
import { id, fail, publicError } from '../../contracts/src/index.ts';
import { markRequestRejected } from '../../contracts/src/request-outcome.ts';
import { hash, canonical } from '../../p0-host/src/hash.ts';
import { windowsExecution } from '../../p0-host/src/windows-executor.ts';
import {
  readRemoteBundleBytes,
  resolveLocalRunnerSpawn,
} from '../../platform/src/protected-runtime.ts';
import { runtimeSettings } from '../../agent-host/src/runtime-settings.ts';
import { nativeAgentEnvironment } from '../../agent-host/src/native-config.ts';
import { dshNativeResolutionOptions } from '../../agent-host/src/dsh-native.ts';
import type { AgentProfile } from '../../agent-host/src/profile.ts';
import { secureDirectory } from '../../../scripts/fixture.ts';
import { inside } from '../../p0-host/src/files.ts';
import { Nodes, nodeRuntimeHash, remoteCommand, shellQuote } from './nodes.ts';
import { execRemoteNodeChannel, WINDOWS_LOGON_EXEC_FAILED_EXIT } from './windows-logon-exec.ts';
import { windowsSessionDirectoryCommands } from './windows-session-directory.ts';
import { buildWindowsAclCommand } from './windows-acl.ts';
import { probeAgentProfile } from './agent-runtime.ts';
import { draftAgentProfileSchema, prepareDraftAgentProfile } from './agent-draft.ts';
import type { PreparedAgentDraft } from './agent-draft.ts';
import { agentTestTimeoutSchema } from '../../agent-host/src/agent-test-timeout.ts';
import { startSessionDeadline } from '../../agent-host/src/session-time-limit.ts';
import { agentTestResponseDiagnosticsSchema } from '../../agent-host/src/agent-test-diagnostics.ts';
import { readAntigravityModelCatalog } from '../../agent-host/src/antigravity-model-catalog.ts';
import { classifyAntigravityAcpVersion } from '../../agent-host/src/antigravity-runtime.ts';
import { readMinimaxModelCatalog } from '../../agent-host/src/minimax-model-catalog.ts';
import { readZcodeModelCatalog } from '../../agent-host/src/zcode-model-catalog.ts';
import { readGrokModelCatalog } from '../../agent-host/src/grok-model-catalog.ts';
import { readRemoteModelCatalog } from './remote-model-reader.ts';
import { readLocalModelCatalog } from '../../agent-host/src/model-catalog.ts';
import type { CatalogProfile } from '../../agent-host/src/model-catalog.ts';
import type { AgentTestResponseDiagnostics } from '../../agent-host/src/agent-test-diagnostics.ts';

export const agentTestStartSchema = z
  .object({
    id,
    profile: draftAgentProfileSchema,
    mode: z.enum(['configuration', 'inference']).default('configuration'),
    confirm_model_call: z.boolean().default(false),
    timeout_ms: agentTestTimeoutSchema,
  })
  .strict()
  .refine((value) => value.mode !== 'inference' || value.confirm_model_call, {
    message: 'An inference test requires explicit confirmation of a real model call.',
    path: ['confirm_model_call'],
  });
const runnerResultSchema = z.object({
  kind: z.literal('agent_test.result'),
  status: z.enum(['succeeded', 'failed', 'unknown', 'cancelled']),
  model_call_attempted: z.boolean(),
  model_response_verified: z.boolean(),
  response_diagnostics: agentTestResponseDiagnosticsSchema.optional(),
  response_sha256: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/)
    .nullable()
    .optional(),
  reason: z
    .string()
    .regex(/^[A-Z0-9_]{1,100}$/)
    .nullable(),
  exit_code: z.number().int().nullable(),
  tool_calls: z.number().int().min(0),
  latency_ms: z.number().min(0),
});
type RunnerResult = z.infer<typeof runnerResultSchema>;
type TestState =
  | 'accepted'
  | 'checking'
  | 'running'
  | 'cancelling'
  | 'succeeded'
  | 'failed'
  | 'unknown'
  | 'cancelled';
export interface AgentConnectionTest {
  id: string;
  state: TestState;
  mode: 'configuration' | 'inference';
  provider: AgentProfile['provider'];
  node_id: string;
  draft_hash: string;
  resolved_executable: string;
  executable_source: 'profile' | 'node';
  execution_user: string;
  model: string | null;
  model_source: 'profile' | 'native_default';
  node_revision: number | null;
  node_runtime_hash: string | null;
  created_at: string;
  updated_at: string;
  reason: string | null;
  model_call_attempted: boolean | null;
  model_response_verified: boolean;
  response_diagnostics?: AgentTestResponseDiagnostics;
  configuration_saved: false;
  project_access: false;
  tools_enabled: false;
  test_overrides: { web_search: 'disabled'; requested_max_turns: 1; max_turns_enforced: boolean };
  cli_check?: { available: boolean; version: string | null; version_verified?: boolean; reason: string | null };
  exit_code?: number | null;
  tool_calls?: number;
  latency_ms?: number;
  cleanup_complete?: boolean;
  timeout_ms?: number | null;
}
interface ActiveTest {
  record: AgentConnectionTest;
  abort: AbortController;
  submitted: boolean;
  timedOut: boolean;
  stop?: () => void;
  done: Promise<void>;
}

/** Owner-only disposable tests. No production project grants or profile/session rows. */
export class AgentConnectionTests {
  private live = new Map<string, ActiveTest>();
  private closing = false;
  readonly directory: string;
  readonly db: DatabaseSync;
  readonly nodes: Nodes;
  private options: {
    validate?: (profile: AgentProfile) => Promise<void>;
    busy?: (profile: AgentProfile) => boolean;
  };
  constructor(
    db: DatabaseSync,
    nodes: Nodes,
    directory: string,
    options: AgentConnectionTests['options'] = {},
  ) {
    this.db = db;
    this.nodes = nodes;
    this.options = options;
    this.directory = path.resolve(directory);
    db.exec(
      'CREATE TABLE IF NOT EXISTS agent_connection_tests(id TEXT PRIMARY KEY,request_hash TEXT NOT NULL,record_json TEXT NOT NULL)',
    );
    for (const row of db.prepare('SELECT id,record_json FROM agent_connection_tests').all()) {
      const record = JSON.parse(String(row.record_json)) as AgentConnectionTest;
      if (['accepted', 'checking', 'running', 'cancelling'].includes(record.state)) {
        record.state = 'unknown';
        record.reason = 'COORDINATOR_RESTARTED';
        record.updated_at = new Date().toISOString();
        if (record.mode === 'inference') record.model_call_attempted = null;
        db.prepare('UPDATE agent_connection_tests SET record_json=? WHERE id=?').run(
          JSON.stringify(record),
          String(row.id),
        );
      }
    }
  }
  private write(record: AgentConnectionTest) {
    record.updated_at = new Date().toISOString();
    this.db
      .prepare('UPDATE agent_connection_tests SET record_json=? WHERE id=?')
      .run(JSON.stringify(record), record.id);
  }
  get(testId: string) {
    const row = this.db
      .prepare('SELECT record_json FROM agent_connection_tests WHERE id=?')
      .get(testId);
    if (!row) fail('NOT_FOUND', 'Agent connection test was not found.');
    const record = JSON.parse(String(row.record_json)) as AgentConnectionTest;
    let stale = false;
    if (record.node_id !== 'local')
      try {
        stale =
          this.nodes.get(record.node_id).revision !== record.node_revision ||
          nodeRuntimeHash(this.nodes.config(record.node_id)) !== record.node_runtime_hash;
      } catch {
        stale = true;
      }
    return { ...record, stale };
  }
  isNodeBusy(nodeId: string) {
    return [...this.live.values()].some((test) => test.record.node_id === nodeId);
  }
  get activeCount() {
    return this.live.size;
  }
  listActive(): AgentConnectionTest[] {
    return [...this.live.values()].map((test) => ({ ...test.record }));
  }
  isRuntimeBusy(nodeId: string, provider: string) {
    return [...this.live.values()].some(
      (test) => test.record.node_id === nodeId && test.record.provider === provider,
    );
  }
  cancelNode(nodeId: string) {
    for (const test of this.live.values())
      if (test.record.node_id === nodeId) this.cancel(test.record.id);
  }
  async start(input: unknown) {
    if (this.closing) fail('BUSY', 'Agent connection tests are closing.');
    const args = agentTestStartSchema.parse(input);
    const prepared = prepareDraftAgentProfile(args.profile, this.nodes);
    const requestHash = hash(
      canonical({
        profile: prepared.profile,
        mode: args.mode,
        timeout_ms: args.timeout_ms,
        draft_hash: prepared.draft_hash,
      }),
    );
    const previous = this.db
      .prepare('SELECT request_hash FROM agent_connection_tests WHERE id=?')
      .get(args.id);
    if (previous) {
      if (previous.request_hash !== requestHash)
        fail('IDEMPOTENCY_CONFLICT', 'Test ID belongs to a different configuration.');
      return this.get(args.id);
    }
    if (this.live.size >= 2 || this.options.busy?.(prepared.profile))
      fail('BUSY', 'The Agent runtime is in use or two tests are already active.');
    if (prepared.node_id !== 'local') {
      try { this.nodes.client(prepared.node_id); }
      catch (error) { markRequestRejected(error); throw error; }
    }
    await this.options.validate?.(prepared.profile);
    // Recheck after asynchronous storage validation and before accepting an intent.
    if (this.closing || this.live.size >= 2 || this.options.busy?.(prepared.profile))
      fail('BUSY', 'Agent runtime availability changed.');
    const refreshed = prepareDraftAgentProfile(args.profile, this.nodes);
    if (refreshed.draft_hash !== prepared.draft_hash)
      fail('VERSION_CONFLICT', 'Node configuration changed during test preparation.');
    const existing = this.db
      .prepare('SELECT request_hash FROM agent_connection_tests WHERE id=?')
      .get(args.id);
    if (existing) {
      if (existing.request_hash !== requestHash)
        fail('IDEMPOTENCY_CONFLICT', 'Test ID belongs to a different configuration.');
      return this.get(args.id);
    }
    const now = new Date().toISOString();
    const record: AgentConnectionTest = {
      id: args.id,
      state: 'accepted',
      mode: args.mode,
      provider: prepared.profile.provider,
      node_id: prepared.node_id,
      draft_hash: prepared.draft_hash,
      resolved_executable: prepared.resolved_executable,
      executable_source: prepared.executable_source,
      execution_user: prepared.execution_user,
      node_revision: prepared.node_revision,
      model: prepared.profile.model ?? null,
      model_source: prepared.profile.model ? 'profile' : 'native_default',
      node_runtime_hash: prepared.node_runtime_hash,
      created_at: now,
      timeout_ms: args.timeout_ms,
      updated_at: now,
      reason: null,
      model_call_attempted: false,
      model_response_verified: false,
      configuration_saved: false,
      project_access: false,
      tools_enabled: false,
      test_overrides: {
        web_search: 'disabled',
        requested_max_turns: 1,
        max_turns_enforced: prepared.profile.provider === 'claude',
      },
    };
    this.db
      .prepare('INSERT INTO agent_connection_tests VALUES(?,?,?)')
      .run(args.id, requestHash, JSON.stringify(record));
    const state: ActiveTest = {
      record,
      abort: new AbortController(),
      submitted: false,
      timedOut: false,
      done: Promise.resolve(),
    };
    this.live.set(args.id, state);
    state.done = this.run(state, prepared, args.timeout_ms).finally(() =>
      this.live.delete(args.id),
    );
    return this.get(args.id);
  }
  cancel(testId: string) {
    const state = this.live.get(testId);
    if (state) {
      state.record.state = 'cancelling';
      state.record.reason = 'CANCEL_REQUESTED';
      this.write(state.record);
      state.abort.abort();
      state.stop?.();
    }
    return this.get(testId);
  }
  private async run(state: ActiveTest, draft: PreparedAgentDraft, timeoutMs: number | null) {
    const record = state.record;
    const nonce = randomBytes(24).toString('hex');
    const disposeDeadline = startSessionDeadline(timeoutMs, () => {
      state.timedOut = true;
      state.abort.abort();
      state.stop?.();
    });
    const directory = path.join(this.directory, record.id);
    let cleanup: (() => Promise<void>) | undefined;
    let acceptingFrames = true;
    const ownedChannels = new Set<ClientChannel>();
    let ownedSftp: SFTPWrapper | undefined;
    try {
      record.state = 'checking';
      this.write(record);
      const probe = await this.bounded(
        probeAgentProfile(
          draft.record,
          this.nodes,
          Math.min(timeoutMs ?? 60000, 60000),
          state.abort.signal,
        ),
        state.abort.signal,
        timeoutMs,
      );
      record.cli_check = {
        available: probe.available,
        version: probe.version,
        ...(record.provider === 'antigravity' && classifyAntigravityAcpVersion(probe.version) === 'unverified_newer'
          ? { version_verified: false } : {}),
        reason: probe.reason,
      };
      if (state.abort.signal.aborted) throw new Error('Stopped');
      if (!probe.available) {
        record.state = 'failed';
        record.reason = probe.reason ?? 'CLI_UNAVAILABLE';
        return;
      }
      // agy and mcode start and answer `initialize` without credentials; only a prompt-free
      // `session/new` shows whether the CLI is authenticated and its API is reachable.
      if (record.mode === 'configuration' && (draft.profile.provider === 'antigravity' || draft.profile.provider === 'minimax' || draft.profile.provider === 'zcode' || draft.profile.provider === 'grok')) {
        const access = record.node_id === 'local'
          ? draft.profile.provider === 'minimax'
            ? await readMinimaxModelCatalog(
                { ...draft.profile, executable: draft.resolved_executable } as CatalogProfile,
                Math.min(timeoutMs ?? 30000, 30000),
                state.abort.signal,
              )
            : draft.profile.provider === 'zcode'
              ? await readZcodeModelCatalog(
                  {
                    provider: 'zcode',
                    executable: draft.resolved_executable,
                    executable_args: draft.profile.executable_args,
                    environment_keys: draft.profile.environment_keys,
                    native_config: draft.profile.native_config?.kind === 'zcode' ? draft.profile.native_config : null,
                  },
                  {
                    timeoutMs: Math.min(timeoutMs ?? 30000, 30000),
                    signal: state.abort.signal,
                  },
                )
              : draft.profile.provider === 'grok'
                ? await readGrokModelCatalog(
                    { ...draft.profile, executable: draft.resolved_executable } as CatalogProfile,
                    state.abort.signal,
                  )
                : await readAntigravityModelCatalog(
                { ...draft.profile, executable: draft.resolved_executable } as CatalogProfile,
                Math.min(timeoutMs ?? 30000, 30000),
                state.abort.signal,
              )
          : await readRemoteModelCatalog(
              { ...draft.profile, executable: draft.resolved_executable } as CatalogProfile,
              this.nodes,
              state.abort.signal,
            );
        if (state.abort.signal.aborted) throw new Error('Stopped');
        if (access.reason) {
          record.state = 'failed';
          record.reason = access.reason;
          return;
        }
      }
      if (record.mode === 'configuration' && draft.profile.provider === 'codex') {
        const access = record.node_id === 'local'
          ? await readLocalModelCatalog(
              { ...draft.profile, executable: draft.resolved_executable } as CatalogProfile,
              Math.min(timeoutMs ?? 15000, 15000),
              state.abort.signal,
              { configOnly: true },
            )
          : await readRemoteModelCatalog(
              { ...draft.profile, executable: draft.resolved_executable } as CatalogProfile,
              this.nodes,
              state.abort.signal,
              { configOnly: true },
            );
        if (state.abort.signal.aborted) throw new Error('Stopped');
        if (
          access.reason === 'CODEX_CONFIG_UNREADABLE' ||
          access.reason === 'CLI_PROTOCOL_UNSUPPORTED'
        ) {
          record.state = 'failed';
          record.reason = access.reason;
          return;
        }
      }
      if (record.mode === 'configuration') {
        record.state = 'succeeded';
        return;
      }
      const runner = await readRemoteBundleBytes(
        'crossnode-agent-test.mjs',
        new URL('../../../dist/remote/crossnode-agent-test.mjs', import.meta.url),
      );
      if (runner.length > 4 * 1024 * 1024) fail('OUTPUT_LIMIT', 'Agent test runner is too large.');
      const input = JSON.stringify({
        profile: { ...draft.profile, executable: draft.resolved_executable },
        nonce,
        timeout_ms: timeoutMs,
        monitor_stdin: record.node_id !== 'local',
      });
      let result: RunnerResult | null = null;
      let resultCount = 0;
      let runnerExit: number | null = null;
      let runnerError = false;
      const decoder = new StringDecoder('utf8');
      let buffer = '';
      let total = 0;
      const collect = (stream: 'stdout' | 'stderr', bytes: Buffer) => {
        if (!acceptingFrames) return;
        if (stream === 'stderr') return; // Raw CLI diagnostics can contain credentials.
        total += bytes.length;
        if (total > 65536) {
          state.abort.abort();
          state.stop?.();
          return;
        }
        buffer += decoder.write(bytes);
        let end;
        while ((end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          let frame;
          try {
            frame = JSON.parse(line);
          } catch {
            continue;
          }
          if (frame?.kind === 'agent_test.stage' && frame.stage === 'calling') {
            record.model_call_attempted = true;
            record.state = 'running';
            this.write(record);
          }
          const parsed = runnerResultSchema.safeParse(frame);
          if (parsed.success) {
            result = parsed.data;
            resultCount++;
          }
        }
      };
      if (record.node_id === 'local') {
        if (process.platform !== 'win32')
          fail('UNSUPPORTED', 'Local Agent tests require the Windows executor.');
        await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
        const rootStat = await fs.lstat(this.directory);
        if (
          !rootStat.isDirectory() ||
          rootStat.isSymbolicLink() ||
          path.relative(this.directory, await fs.realpath(this.directory)) !== ''
        )
          fail('SCOPE_DENIED', 'Agent test root must be a real private directory.');
        await secureDirectory(this.directory);
        await fs.mkdir(directory, { mode: 0o700 });
        const directoryStat = await fs.lstat(directory);
        if (
          !directoryStat.isDirectory() ||
          directoryStat.isSymbolicLink() ||
          path.relative(directory, await fs.realpath(directory)) !== ''
        )
          fail('SCOPE_DENIED', 'Agent test directory changed.');
        cleanup = async () => {
          const real = await fs.realpath(directory);
          if (!inside(this.directory, real) || path.relative(directory, real) !== '')
            fail('SCOPE_DENIED', 'Agent test cleanup path changed.');
          await fs.rm(real, { recursive: true });
        };
        const inputFile = path.join(directory, 'input.json');
        await fs.writeFile(inputFile, input, { mode: 0o600, flag: 'wx' });
        if (state.abort.signal.aborted) throw new Error('Stopped');
        const testTarget = resolveLocalRunnerSpawn(
          'crossnode-agent-test',
          [inputFile],
          path.resolve('dist/remote/crossnode-agent-test.mjs'),
        );
        const execution = windowsExecution(
          testTarget.executable,
          testTarget.args,
          directory,
          await nativeAgentEnvironment(
            draft.profile.provider,
            runtimeSettings(draft.profile),
            process.env,
            draft.profile.provider === 'dsh'
              ? dshNativeResolutionOptions(draft.profile)
              : undefined,
          ),
          collect,
        );
        state.submitted = true;
        let forceStop: ReturnType<typeof setTimeout> | undefined;
        state.stop = () => {
          if (!execution.child.stdin.writableEnded) execution.child.stdin.end('C');
          forceStop ??= setTimeout(() => {
            if (execution.child.exitCode === null && execution.child.signalCode === null)
              execution.child.kill();
          }, 3000);
          forceStop.unref();
        };
        execution.child.once('close', () => clearTimeout(forceStop));
        await this.bounded(
          new Promise<void>((resolve) => {
            execution.child.once('error', () => {
              runnerError = true;
            });
            execution.child.once('close', () => resolve());
          }),
          undefined,
          timeoutMs === null ? null : timeoutMs + 5000,
          undefined,
          () => state.stop?.(),
        );
        runnerExit = execution.exitCode;
        runnerError ||= execution.error !== null;
      } else {
        const config = this.nodes.config(record.node_id);
        const remoteDirectory =
          config.remote_root + '/agent-test-' + record.id + '-' + randomBytes(6).toString('hex');
        let sftp: SFTPWrapper | undefined;
        let channel: ClientChannel | undefined;
        cleanup = async () => {
          if (sftp) {
            for (const name of [
              'input.json',
              'runner.mjs',
              'agent-test.mcp.json',
              'agent-test-tools.log',
            ])
              await new Promise<void>((resolve, reject) =>
                sftp!.unlink(remoteDirectory + '/' + name, (error) =>
                  !error || (error as Error & { code?: number }).code === 2
                    ? resolve()
                    : reject(error),
                ),
              );
            await new Promise<void>((resolve, reject) =>
              sftp!.rmdir(remoteDirectory, (error) =>
                !error || (error as Error & { code?: number }).code === 2
                  ? resolve()
                  : reject(error),
              ),
            );
            sftp.end();
          }
        };
        const setupCommands = config.remote_platform === 'windows'
          ? windowsSessionDirectoryCommands(config, remoteDirectory, 'create')
          : ['mkdir -p -- ' +
              shellQuote(config.remote_root) +
              ' && mkdir -m 700 -- ' +
              shellQuote(remoteDirectory)];
        for (const setupCommand of setupCommands) {
        const setup = await this.bounded(
          this.nodes.exec(record.node_id, setupCommand),
          state.abort.signal,
          60000,
          (late) => late.close(),
        );
        ownedChannels.add(setup);
        state.stop = () => {
          setup.close();
          sftp?.end();
        };
        await this.bounded(this.channelDone(setup), state.abort.signal, 60000, undefined, () =>
          setup.close(),
        );
        }
        if (state.abort.signal.aborted) throw new Error('Stopped');
        sftp = await this.bounded(
          this.nodes.sftp(record.node_id),
          state.abort.signal,
          60000,
          (late) => late.end(),
        );
        ownedSftp = sftp;
        const upload = (name: string, bytes: string | Buffer) =>
          new Promise<void>((resolve, reject) =>
            sftp!.writeFile(remoteDirectory + '/' + name, bytes, { mode: 0o600 }, (error) =>
              error ? reject(error) : resolve(),
            ),
          );
        await this.bounded(upload('runner.mjs', runner), state.abort.signal, 60000, undefined, () =>
          sftp?.end(),
        );
        await this.bounded(upload('input.json', input), state.abort.signal, 60000, undefined, () =>
          sftp?.end(),
        );
        if (config.remote_platform === 'windows') {
          for (const name of ['runner.mjs', 'input.json']) {
            const check = await this.bounded(this.nodes.exec(record.node_id,
              buildWindowsAclCommand(remoteDirectory + '/' + name)), state.abort.signal, 60000,
              late => late.close());
            ownedChannels.add(check);
            await this.bounded(this.channelDone(check), state.abort.signal, 60000, undefined, () => check.close());
          }
        }
        if (config.execution_user && config.execution_user !== config.username) {
          const chown = await this.bounded(
            this.nodes.exec(
              record.node_id,
              'chown -R -- ' +
                shellQuote(config.execution_user) +
                ' ' +
                shellQuote(remoteDirectory),
            ),
            state.abort.signal,
            60000,
            (late) => late.close(),
          );
          ownedChannels.add(chown);
          state.stop = () => {
            chown.close();
            sftp?.end();
          };
          await this.bounded(this.channelDone(chown), state.abort.signal, 60000, undefined, () =>
            chown.close(),
          );
        }
        if (state.abort.signal.aborted) throw new Error('Stopped');
        state.submitted = true; // A lost acknowledgement cannot prove the model never started.
        const runRemoteTest = async (useWindowsLogon: boolean) => {
          const launched = await this.bounded(
            execRemoteNodeChannel(
              this.nodes,
              record.node_id,
              [remoteDirectory + '/runner.mjs', remoteDirectory + '/input.json'],
              { useWindowsLogon },
            ),
            state.abort.signal,
            60000,
            (late) => {
              late.channel.end('cancel\n');
              late.channel.close();
            },
          );
          channel = launched.channel;
          ownedChannels.add(channel);
          let forceClose: ReturnType<typeof setTimeout> | undefined;
          state.stop = () => {
            try {
              channel!.end('cancel\n');
            } catch {}
            forceClose ??= setTimeout(() => channel!.close(), 3000);
            forceClose.unref();
          };
          if (state.abort.signal.aborted) state.stop();
          channel.on('data', (bytes: Buffer) => collect('stdout', bytes));
          channel.stderr.resume();
          await this.bounded(
            new Promise<void>((resolve) => {
              channel!.once('error', () => {
                runnerError = true;
                resolve();
              });
              channel!.once('close', (code: number | null) => {
                runnerExit = code;
                resolve();
              });
            }),
            undefined,
            timeoutMs === null ? null : timeoutMs + 5000,
            undefined,
            () => channel!.close(),
          );
          clearTimeout(forceClose);
          return launched.usedWindowsLogon;
        };
        const usedLogon = await runRemoteTest(
          draft.profile.provider === 'antigravity' && config.remote_platform === 'windows',
        );
        if (
          usedLogon &&
          runnerExit === WINDOWS_LOGON_EXEC_FAILED_EXIT &&
          !result &&
          !record.model_call_attempted &&
          !state.abort.signal.aborted
        ) {
          runnerExit = null;
          runnerError = false;
          buffer = '';
          total = 0;
          await runRemoteTest(false);
        }
      }
      const received = result as RunnerResult | null;
      if (state.abort.signal.aborted) throw new Error('Stopped');
      if (
        !received ||
        resultCount !== 1 ||
        runnerError ||
        runnerExit === null ||
        (received.status === 'succeeded' && runnerExit !== 0)
      ) {
        record.state = 'unknown';
        record.reason = 'TEST_RESULT_UNCONFIRMED';
        record.model_call_attempted = record.model_call_attempted || null;
        return;
      }
      record.model_call_attempted =
        record.model_call_attempted === true || received.model_call_attempted;
      record.exit_code = received.exit_code;
      record.tool_calls = received.tool_calls;
      record.latency_ms = received.latency_ms;
      record.response_diagnostics = received.response_diagnostics;
      const verified =
        received.status === 'succeeded' &&
        received.model_response_verified &&
        received.model_call_attempted &&
        received.response_sha256 === hash(nonce) &&
        received.exit_code === 0 &&
        received.tool_calls === 0;
      record.model_response_verified = verified;
      record.state = verified
        ? 'succeeded'
        : received.status === 'succeeded'
          ? 'failed'
          : received.status;
      record.reason = verified ? null : (received.reason ?? 'MODEL_RESPONSE_NOT_VERIFIED');
    } catch (error) {
      if (state.submitted) {
        record.state = 'unknown';
        record.model_call_attempted = record.model_call_attempted || null;
      } else record.state = state.abort.signal.aborted && !state.timedOut ? 'cancelled' : 'failed';
      record.reason = state.timedOut
        ? 'TEST_TIMEOUT'
        : state.abort.signal.aborted
          ? 'TEST_CANCELLED'
          : publicError(error).code;
    } finally {
      acceptingFrames = false;
      disposeDeadline();
      if (cleanup)
        try {
          await this.bounded(cleanup(), undefined, 4000, undefined, () => ownedSftp?.end());
          record.cleanup_complete = true;
        } catch {
          record.cleanup_complete = false;
        }
      for (const channel of ownedChannels)
        try {
          channel.removeAllListeners('data');
          channel.close();
        } catch {}
      ownedSftp?.end();
      this.write(record);
    }
  }
  private bounded<T>(
    pending: Promise<T>,
    signal?: AbortSignal,
    timeoutMs: number | null = 60000,
    late?: (value: T) => void,
    onStop?: () => void,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let done = false;
      const finish = (error: unknown, value?: T) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', aborted);
        error ? reject(error) : resolve(value as T);
      };
      const stopped = (message: string) => {
        try {
          onStop?.();
        } catch {}
        finish(new Error(message));
      };
      const aborted = () => stopped('Agent test stage interrupted');
      const timer =
        timeoutMs === null
          ? undefined
          : setTimeout(() => stopped('Agent test stage timed out'), timeoutMs);
      signal?.addEventListener('abort', aborted, { once: true });
      if (signal?.aborted) aborted();
      void pending.then(
        (value) => {
          if (done) {
            try {
              late?.(value);
            } catch {}
          } else finish(null, value);
        },
        (error) => finish(error),
      );
    });
  }
  private channelDone(channel: ClientChannel) {
    channel.resume();
    channel.stderr.resume();
    return new Promise<void>((resolve, reject) => {
      channel.once('error', reject);
      channel.once('close', (code: number) =>
        code === 0 ? resolve() : reject(new Error('Agent test setup failed')),
      );
    });
  }
  async close() {
    this.closing = true;
    for (const testId of this.live.keys()) this.cancel(testId);
    await Promise.allSettled([...this.live.values()].map((test) => test.done));
  }
}
