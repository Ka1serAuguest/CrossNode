import { spawn } from 'node:child_process';
import { acpSelectChoices } from './acp-config-options.ts';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  classifyAntigravityRpcError,
  classifyAntigravityText,
  flushAntigravityChildLog,
  hasProxyEnvironment,
  probeAntigravityService,
  readAntigravityServerLog,
} from './antigravity-diagnostics.ts';
import {
  antigravitySelectOption,
  inspectAntigravityAgent,
  prepareAntigravityChildEnvironment,
  prepareAntigravityCrossnodePolicy,
} from './antigravity-runtime.ts';
import {
  emptyModelCatalog,
  sortReasoningEfforts,
  type CatalogModel,
  type CatalogProfile,
  type ModelCatalog,
} from './model-catalog.ts';
import { terminateOwned } from './owned-process.ts';
import { agentEnvironment } from './runtime-settings.ts';
import { modelIdentifier } from '../../contracts/src/model-identifier.ts';
import {
  extractAntigravityAvailableCommands,
  type AntigravityAdvertisedCommand,
} from './antigravity-slash-commands.ts';

type ObjectValue = Record<string, unknown>;
const record = (value: unknown): value is ObjectValue => !!value && typeof value === 'object' && !Array.isArray(value);
const effortId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const label = (value: unknown, fallback: string) =>
  typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\x00-\x1f\x7f]/.test(value) ? value : fallback;
const BLOCKED_ARG_PATTERN =
  /^--(?:dangerously-skip-permissions|gemini-dir|app-data-dir|include-default-customizations|config|permission|mode)(?:=|$)/;
const MAX_FRAME_BYTES = 1024 * 1024;
/** Per-model thought-level reads share this budget; models left unread keep the session-wide list. */
const THOUGHT_LEVEL_BUDGET_MS = 6000;
const THOUGHT_LEVEL_CALL_MS = 2500;

function selectOption(configOptions: unknown, category: string) {
  const option = antigravitySelectOption(configOptions, category);
  return Array.isArray(option?.options) ? option : undefined;
}

/**
 * The thought levels ACP advertises for the session's current model. They are
 * model-specific (e.g. only Gemini 4 Hydrogen has `xhigh`, Orchestrator and
 * GPT-OSS have none), so a list read under one model must not be reused for another.
 */
export function antigravityThoughtLevels(configOptions: unknown) {
  const thought = selectOption(configOptions, 'thought_level');
  const efforts = sortReasoningEfforts(
    acpSelectChoices(thought?.options).slice(0, 20).flatMap(row =>
      record(row) && typeof row.value === 'string' && effortId.test(row.value)
        ? [{ id: row.value, name: label(row.name, row.value) }] : []),
  );
  const current = typeof thought?.currentValue === 'string' && efforts.some(e => e.id === thought.currentValue)
    ? thought.currentValue : null;
  return { efforts, current };
}

/**
 * Project ACP `session/new` configOptions into the picker. These are exactly the
 * values `session/set_config_option` accepts, so a selected model never fails
 * the runtime's advertised-value check. `agy models` is deliberately not used:
 * it lists combined IDs (e.g. `gemini-4-carbon-medium`, Claude variants) that
 * the ACP model option does not accept.
 *
 * Every model starts with the current model's thought levels; the reader then
 * replaces them with each model's own list when ACP reports it.
 */
export function antigravityModels(configOptions: unknown): ModelCatalog {
  const out = emptyModelCatalog('antigravity');
  const model = selectOption(configOptions, 'model');
  if (!model) return emptyModelCatalog('antigravity', 'MODEL_CATALOG_INVALID');
  const { efforts: reasoning_efforts, current: currentEffort } = antigravityThoughtLevels(configOptions);
  const rows = acpSelectChoices(model.options).slice(0, 500);
  out.models = rows.flatMap((row): CatalogModel[] => {
    if (!record(row) || typeof row.value !== 'string' || !modelIdentifier.test(row.value)) return [];
    return [{
      id: row.value,
      name: label(row.name, row.value),
      reasoning_efforts: [...reasoning_efforts],
      default_reasoning_effort: currentEffort,
      is_default: row.value === model.currentValue,
      ...(typeof row.description === 'string' && row.description.length > 0 && row.description.length <= 2000
        && !/[\x00-\x1f\x7f]/.test(row.description) ? { description: row.description } : {}),
    }];
  });
  out.models = out.models.filter((row, index) => out.models.findIndex(other => other.id === row.id) === index);
  if (!out.models.length) return emptyModelCatalog('antigravity', 'MODEL_CATALOG_EMPTY');
  out.current_model = out.models.find(row => row.is_default)?.id ?? null;
  out.current_reasoning_effort = currentEffort;
  return out;
}

const EFFORT_SUFFIX = /^(?:minimal|low|medium|high|xhigh|max)$/;
const EFFORT_RANK = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * `session/new` also returns `models.availableModels`, the combined
 * `<model>-<level>` IDs shown by `agy models` (e.g. `gemini-4-hydrogen-xhigh`).
 * They are not valid ACP model values, but they state which thought levels each
 * model supports. Returns the model IDs whose levels were determined; a model
 * listed only without a level suffix (Orchestrator, GPT-OSS) has none.
 */
export function applyAntigravityAvailableModels(catalog: ModelCatalog, availableModels: unknown): Set<string> {
  const resolved = new Set<string>();
  if (!Array.isArray(availableModels)) return resolved;
  const rows = availableModels.slice(0, 1000).flatMap(row => record(row) && typeof row.modelId === 'string'
    ? [{ id: row.modelId, name: typeof row.name === 'string' ? row.name : '' }] : []);
  const ids = new Set(catalog.models.map(model => model.id));
  for (const model of catalog.models) {
    if (model.is_default) continue; // configOptions already describe the current model exactly.
    const known = new Map(model.reasoning_efforts.map(effort => [effort.id, effort.name]));
    const variants = rows.flatMap(row => {
      if (!row.id.startsWith(model.id + '-')) return [];
      const suffix = row.id.slice(model.id.length + 1);
      if (!EFFORT_SUFFIX.test(suffix) || ids.has(row.id)) return [];
      const named = /\(([^()]{1,40})\)\s*$/.exec(row.name)?.[1];
      return [{ id: suffix, name: known.get(suffix) ?? label(named, suffix) }];
    }).filter((row, index, all) => all.findIndex(other => other.id === row.id) === index)
      .sort((left, right) => EFFORT_RANK.indexOf(left.id) - EFFORT_RANK.indexOf(right.id));
    if (variants.length) {
      model.reasoning_efforts = variants;
      if (!variants.some(effort => effort.id === model.default_reasoning_effort)) model.default_reasoning_effort = null;
      resolved.add(model.id);
    } else if (rows.some(row => row.id === model.id)) {
      model.reasoning_efforts = [];
      model.default_reasoning_effort = null;
      resolved.add(model.id);
    }
  }
  return resolved;
}

/** A successful `session/new` proves the CLI is signed in; the tier name is display-only. */
export function antigravityAccount(created: unknown): NonNullable<ModelCatalog['account']> {
  const meta = record(created) && record(created._meta) && record(created._meta.antigravity) ? created._meta.antigravity : {};
  const tier = record(meta.tier) ? meta.tier.name : undefined;
  const plan = typeof tier === 'string' && tier.length <= 100 && /^[^\x00-\x1f\x7f]+$/.test(tier) ? tier : undefined;
  return { signed_in: true, ...(plan ? { plan } : {}) };
}

/** Build a passive ModelCatalog snapshot from an already-open resident Antigravity ACP session. */
export function buildAntigravityResidentCatalog(nativeSession: unknown): ModelCatalog | null {
  if (!record(nativeSession)) return null;
  const catalog = antigravityModels(nativeSession.configOptions);
  if (catalog.reason) return null;
  applyAntigravityAvailableModels(
    catalog,
    record(nativeSession.models) ? nativeSession.models.availableModels : undefined,
  );
  catalog.account = antigravityAccount(nativeSession);
  if (Array.isArray(nativeSession.availableCommands)) {
    catalog.slash_commands = extractAntigravityAvailableCommands(nativeSession.availableCommands);
  }
  return catalog;
}

export type AntigravityCatalogDependencies = {
  /** Resolve false when Google's services are unreachable from this machine. */
  probe?: (signal: AbortSignal) => Promise<boolean>;
};

/**
 * Read the picker from a throwaway ACP context: initialize, `session/new` in an
 * owned temporary directory with no MCP servers, then `session/close`. No prompt
 * is sent, so no model is called. Uses the same isolated policy and child
 * environment as the runtime so the result reflects what a turn will accept.
 *
 * agy answers `initialize` locally but `session/new` waits on Google, and it
 * retries silently when the network is down. A parallel TCP probe and the
 * server log turn that silent stall into NETWORK_UNREACHABLE or
 * AUTHENTICATION_REQUIRED instead of a bare timeout.
 */
export async function readAntigravityModelCatalog(
  profile: CatalogProfile,
  timeoutMs = 22000,
  signal?: AbortSignal,
  dependencies: AntigravityCatalogDependencies = {},
): Promise<ModelCatalog> {
  signal?.throwIfAborted();
  if (!profile.executable) return emptyModelCatalog('antigravity', 'EXECUTABLE_REQUIRED');
  if (profile.native_config && profile.native_config.kind !== 'antigravity')
    return emptyModelCatalog('antigravity', 'NATIVE_CONFIG_INVALID');
  const executableArgs = profile.executable_args ?? [];
  if (executableArgs.some(arg => BLOCKED_ARG_PATTERN.test(arg)))
    return emptyModelCatalog('antigravity', 'NATIVE_CONFIG_INVALID');

  let tempRoot: string | undefined;
  try {
    const policy = await prepareAntigravityCrossnodePolicy({
      nativeConfig: profile.native_config?.kind === 'antigravity' ? profile.native_config : undefined,
      env: process.env,
    });
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-agy-models-'));
    const env = await prepareAntigravityChildEnvironment(tempRoot, agentEnvironment(profile.environment_keys), {}, { policy });
    const logDirectory = path.join(policy.geminiDir, policy.appDataDir, 'log');
    const probe = dependencies.probe ?? (hasProxyEnvironment(env) ? undefined
      : (probeSignal: AbortSignal) => probeAntigravityService(5000, undefined, probeSignal));
    signal?.throwIfAborted();
    const startedAt = Date.now();
    const child = spawn(profile.executable, [...executableArgs, 'acp', '--gemini-dir', policy.geminiDir,
      '--app-data-dir', policy.appDataDir, '--include-default-customizations=false', '--disable-telemetry'], {
      cwd: tempRoot, env, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
    });
    return await new Promise<ModelCatalog>(resolve => {
      let settled = false, diagnosing = false, sequence = 0, buffer = '', bytes = 0, networkDown = false;
      let notifiedOptions: unknown;
      let advertisedCommands: AntigravityAdvertisedCommand[] | undefined;
      const decoder = new StringDecoder('utf8');
      const pending = new Map<number, { resolve(value: unknown): void; reject(reason: unknown): void }>();
      const probeController = new AbortController();
      const finish = (value: ModelCatalog) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        probeController.abort();
        signal?.removeEventListener('abort', onAbort);
        for (const entry of pending.values()) entry.reject(Object.assign(new Error('closed'), { code: 'CLOSED' }));
        pending.clear();
        void terminateOwned(child).catch(() => {}).finally(() => resolve(value));
      };
      const onAbort = () => finish(emptyModelCatalog('antigravity', 'CANCELLED'));
      // Close stdin first so agy flushes Go's buffered glog to disk before reading it.
      const diagnose = async (fallback: string) => {
        if (settled || diagnosing) return;
        diagnosing = true;
        clearTimeout(timer);
        probeController.abort();
        for (const entry of pending.values()) entry.reject(Object.assign(new Error('closed'), { code: 'CLOSED' }));
        pending.clear();
        await flushAntigravityChildLog(child);
        if (settled) return;
        const logged = classifyAntigravityText(await readAntigravityServerLog(logDirectory, child.pid, startedAt).catch(() => ''));
        finish(emptyModelCatalog('antigravity', logged ?? (networkDown ? 'NETWORK_UNREACHABLE' : fallback)));
      };
      const timer = setTimeout(() => void diagnose('MODEL_CATALOG_TIMEOUT'), timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      const request = (method: string, params: ObjectValue) => new Promise<unknown>((ok, fail) => {
        if (settled || child.stdin.destroyed) { fail(Object.assign(new Error('closed'), { code: 'CLOSED' })); return; }
        const id = ++sequence;
        pending.set(id, { resolve: ok, reject: fail });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
      child.stderr.resume();
      child.stdin.on('error', () => { if (!diagnosing) finish(emptyModelCatalog('antigravity', 'MODEL_CATALOG_UNAVAILABLE')); });
      child.once('error', (cause: NodeJS.ErrnoException) =>
        finish(emptyModelCatalog('antigravity', cause.code === 'ENOENT' || cause.code === 'EACCES'
          ? 'EXECUTABLE_UNAVAILABLE' : 'MODEL_CATALOG_UNAVAILABLE')));
      child.once('close', () => { if (!diagnosing) finish(emptyModelCatalog('antigravity', 'MODEL_CATALOG_UNAVAILABLE')); });
      let wakeCommands: (() => void) | undefined;
      child.stdout.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_FRAME_BYTES * 4) { finish(emptyModelCatalog('antigravity', 'MODEL_CATALOG_LIMIT')); return; }
        buffer += decoder.write(chunk);
        if (buffer.length > MAX_FRAME_BYTES) { finish(emptyModelCatalog('antigravity', 'MODEL_CATALOG_LIMIT')); return; }
        let newline: number;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          let frame: unknown;
          try { frame = JSON.parse(line); } catch { finish(emptyModelCatalog('antigravity', 'MODEL_CATALOG_INVALID')); return; }
          if (record(frame) && frame.method === 'session/update' && record(frame.params) && record(frame.params.update)
            && frame.params.update.sessionUpdate === 'config_option_update' && Array.isArray(frame.params.update.configOptions))
            notifiedOptions = frame.params.update.configOptions;
          if (record(frame) && frame.method === 'session/update' && record(frame.params) && record(frame.params.update)
            && frame.params.update.sessionUpdate === 'available_commands_update' && Array.isArray(frame.params.update.availableCommands)) {
            advertisedCommands = extractAntigravityAvailableCommands(frame.params.update.availableCommands);
            wakeCommands?.();
          }
          if (!record(frame) || typeof frame.id !== 'number') continue;
          const entry = pending.get(frame.id);
          if (!entry) continue;
          pending.delete(frame.id);
          if (record(frame.error)) entry.reject(frame.error);
          else entry.resolve(frame.result);
        }
      });
      void (async () => {
        const init = await request('initialize', { protocolVersion: 1, clientCapabilities: {},
          clientInfo: { name: 'crossnode_model_catalog', version: '1.0.0' } });
        if (!record(init) || init.protocolVersion !== 1) {
          finish(emptyModelCatalog('antigravity', 'ACP_PROTOCOL_UNSUPPORTED'));
          return;
        }
        const agent = inspectAntigravityAgent(init.agentInfo);
        if ('error' in agent) {
          finish(emptyModelCatalog('antigravity', agent.error));
          return;
        }
        // Only session/new needs Google. A failed probe while it is still
        // pending ends the wait early instead of running out the timeout.
        if (probe) void probe(probeController.signal).then(reachable => {
          if (reachable || settled) return;
          networkDown = true;
          finish(emptyModelCatalog('antigravity', 'NETWORK_UNREACHABLE'));
        }, () => {});
        const created = await request('session/new', { cwd: tempRoot, mcpServers: [] });
        const catalog = antigravityModels(record(created) ? created.configOptions : undefined);
        // When Google is unreachable through a proxy, agy still opens a degraded
        // session (mode option only, no models). Close cleanly so glog flushes, then explain from the log.
        if (catalog.reason === 'MODEL_CATALOG_INVALID') {
          if (!settled) await diagnose('MODEL_CATALOG_INVALID');
          return;
        }
        const modelOption = selectOption(record(created) ? created.configOptions : undefined, 'model');
        if (!catalog.reason) catalog.account = antigravityAccount(created);
        if (!catalog.reason && advertisedCommands) catalog.slash_commands = advertisedCommands;
        const resolved = applyAntigravityAvailableModels(catalog,
          record(created) && record(created.models) ? created.models.availableModels : undefined);
        if (record(created) && typeof created.sessionId === 'string' && modelOption && typeof modelOption.id === 'string') {
          // Switch the throwaway session through each model (no prompt is sent)
          // and record the thought levels ACP advertises for it.
          const deadline = Date.now() + THOUGHT_LEVEL_BUDGET_MS;
          for (const row of catalog.models) {
            if (row.is_default || resolved.has(row.id) || settled || Date.now() >= deadline) continue;
            notifiedOptions = undefined;
            const result = await Promise.race([
              request('session/set_config_option', { sessionId: created.sessionId, configId: modelOption.id, value: row.id })
                .then(value => ({ value }), () => null),
              new Promise<null>(done => setTimeout(() => done(null), Math.min(THOUGHT_LEVEL_CALL_MS, Math.max(0, deadline - Date.now())))),
            ]);
            if (!result) continue;
            const options = record(result.value) && Array.isArray(result.value.configOptions) ? result.value.configOptions : notifiedOptions;
            if (selectOption(options, 'model')?.currentValue !== row.id) continue;
            const levels = antigravityThoughtLevels(options);
            row.reasoning_efforts = levels.efforts;
            row.default_reasoning_effort = levels.current;
          }
        }
        if (!advertisedCommands && !settled) {
          await new Promise<void>(done => {
            const waitTimer = setTimeout(done, 800);
            wakeCommands = () => { clearTimeout(waitTimer); done(); };
          });
          wakeCommands = undefined;
        }
        const capabilities = record(init.agentCapabilities) ? init.agentCapabilities : {};
        const sessionCapabilities = record(capabilities.sessionCapabilities) ? capabilities.sessionCapabilities : {};
        if (record(created) && typeof created.sessionId === 'string' && record(sessionCapabilities.close))
          await Promise.race([
            request('session/close', { sessionId: created.sessionId }).catch(() => {}),
            new Promise(done => setTimeout(done, 2000)),
          ]);
        if (!catalog.reason && advertisedCommands) catalog.slash_commands = advertisedCommands;
        finish(catalog);
      })().catch((cause: unknown) => {
        if (settled) return;
        const message = record(cause) && typeof cause.message === 'string' ? cause.message : '';
        const classified = classifyAntigravityRpcError(cause)
          ?? (/auth|sign in|log ?in/i.test(message) ? 'AUTHENTICATION_REQUIRED' : null);
        if (classified) finish(emptyModelCatalog('antigravity', classified));
        else void diagnose('MODEL_CATALOG_REJECTED');
      });
    });
  } catch (cause) {
    if (signal?.aborted) return emptyModelCatalog('antigravity', 'CANCELLED');
    const code = record(cause) && typeof cause.code === 'string' && /^[A-Z0-9_]{1,100}$/.test(cause.code)
      ? cause.code : 'MODEL_CATALOG_UNAVAILABLE';
    return emptyModelCatalog('antigravity', code);
  } finally {
    if (tempRoot) await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
  }
}
