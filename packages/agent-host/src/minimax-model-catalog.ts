import { spawn } from 'node:child_process';
import { acpSelectChoices } from './acp-config-options.ts';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { modelIdentifier } from '../../contracts/src/model-identifier.ts';
import { classifyMinimaxRpcError, classifyMinimaxText } from './minimax-diagnostics.ts';
import { resolveMinimaxLaunchExecutable } from './minimax-runtime.ts';
import {
  emptyModelCatalog,
  sortReasoningEfforts,
  type CatalogModel,
  type ModelCatalog,
} from './model-catalog.ts';
import { terminateOwned } from './owned-process.ts';
import { agentEnvironment } from './runtime-settings.ts';

type ObjectValue = Record<string, unknown>;
const record = (value: unknown): value is ObjectValue =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const effortId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const providerIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
const cleanLabel = (value: unknown, fallback: string): string =>
  typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\x00-\x1f\x7f]/.test(value)
    ? value
    : fallback;
const cleanDescription = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 && value.length <= 2000 && !/[\x00-\x1f\x7f]/.test(value)
    ? value
    : undefined;
const capitalizeEffort = (id: string): string =>
  id.length > 0 ? id.slice(0, 1).toUpperCase() + id.slice(1) : id;

const BLOCKED_EXECUTABLE_ARG_PATTERN =
  /^--(?:dangerously-skip-permissions|permission-mode|yolo|allow-dangerously-skip-permissions)(?:=|$)/i;
const MAX_FRAME_BYTES = 1024 * 1024;

const BUILTIN_EFFORT_IDS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

function resolveDefaultEffort(
  efforts: readonly { id: string; name: string }[],
  candidate?: string | null,
): string | null {
  if (candidate && candidate.toLowerCase() !== 'default' && efforts.some((e) => e.id === candidate)) {
    return candidate;
  }
  if (!efforts.length) return null;
  return (
    efforts.find((e) => e.id === 'high')?.id ??
    efforts.find((e) => e.id === 'medium')?.id ??
    efforts[Math.floor(efforts.length / 2)]!.id
  );
}

function buildFallbackModels(): CatalogModel[] {
  const efforts = BUILTIN_EFFORT_IDS.map((id) => ({ id, name: capitalizeEffort(id) }));
  return [
    {
      id: 'minimax/MiniMax-M4',
      name: 'MiniMax M4',
      reasoning_efforts: efforts.map((e) => ({ ...e })),
      default_reasoning_effort: 'high',
      is_default: true,
      provider: 'minimax',
      description: 'MiniMax · 400K context',
    },
    {
      id: 'minimax/MiniMax-M3.1-Flash',
      name: 'MiniMax M3.1 Flash',
      reasoning_efforts: efforts.map((e) => ({ ...e })),
      default_reasoning_effort: 'high',
      is_default: false,
      provider: 'minimax',
      description: 'MiniMax · 512K context',
    },
    {
      id: 'minimax/MiniMax-M3',
      name: 'MiniMax M3',
      reasoning_efforts: [],
      default_reasoning_effort: null,
      is_default: false,
      provider: 'minimax',
      description: 'MiniMax · 512K context',
    },
  ];
}

function buildFallbackCatalog(
  reason: string | null,
  signedIn: boolean,
): ModelCatalog {
  const models = buildFallbackModels();
  return {
    provider: 'minimax',
    models,
    current_model: models[0]!.id,
    current_reasoning_effort: models[0]!.default_reasoning_effort,
    source: 'native_configuration',
    reason,
    model_called: false,
    checked_at: new Date().toISOString(),
    account: { signed_in: signedIn },
  };
}

function selectConfigOption(configOptions: unknown, idOrCategory: string): ObjectValue | undefined {
  if (!Array.isArray(configOptions)) return undefined;
  const found = configOptions.find(
    (row) =>
      record(row) &&
      row.type === 'select' &&
      Array.isArray(row.options) &&
      (row.id === idOrCategory || row.category === idOrCategory),
  );
  return record(found) ? found : undefined;
}

function parseEffortsList(raw: unknown): Array<{ id: string; name: string }> {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: Array<{ id: string; name: string }> = [];
  for (const item of raw.slice(0, 20)) {
    let id: string | undefined;
    let name: string | undefined;
    if (typeof item === 'string') {
      id = item;
      name = capitalizeEffort(item);
    } else if (record(item)) {
      const candidate =
        typeof item.value === 'string'
          ? item.value
          : typeof item.id === 'string'
            ? item.id
            : undefined;
      if (candidate) {
        id = candidate;
        name = cleanLabel(item.name, capitalizeEffort(candidate));
      }
    }
    if (!id || id.toLowerCase() === 'default' || !effortId.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: cleanLabel(name, capitalizeEffort(id)) });
  }
  return sortReasoningEfforts(out);
}

function extractModelMeta(row: ObjectValue): {
  provider?: string;
  efforts?: Array<{ id: string; name: string }>;
  defaultEffort?: string | null;
  contextLimit?: number;
} {
  const meta =
    record(row._meta) && record(row._meta['minimax-code/model'])
      ? row._meta['minimax-code/model']
      : undefined;
  if (!meta) return {};

  const provider =
    typeof meta.providerId === 'string' && providerIdPattern.test(meta.providerId)
      ? meta.providerId
      : undefined;
  const contextLimit =
    typeof meta.contextLimit === 'number' &&
    Number.isFinite(meta.contextLimit) &&
    meta.contextLimit > 0
      ? meta.contextLimit
      : undefined;

  if (!record(meta.thinking)) {
    return { ...(provider ? { provider } : {}), ...(contextLimit ? { contextLimit } : {}) };
  }
  const thinking = meta.thinking;
  const efforts = parseEffortsList(thinking.effortOptions);
  const rawDefault = typeof thinking.defaultEffort === 'string' ? thinking.defaultEffort : null;
  const defaultEffort = resolveDefaultEffort(efforts, rawDefault);
  return {
    ...(provider ? { provider } : {}),
    ...(contextLimit ? { contextLimit } : {}),
    efforts,
    defaultEffort,
  };
}

function formatContextDescription(contextLimit: number | undefined, provider: string | undefined): string | undefined {
  if (!contextLimit) return undefined;
  const k = Math.round(contextLimit / 1000);
  const ctx = k >= 1000 ? `${(k / 1000).toFixed(k % 1000 === 0 ? 0 : 1)}M context` : `${k}K context`;
  return provider ? `${provider} · ${ctx}` : ctx;
}

/**
 * Project MiniMax Code ACP `session/new` (`configOptions` and/or `models.availableModels`)
 * into Crossnode's `ModelCatalog` schema.
 */
export function minimaxModels(configOptions: unknown, availableModels?: unknown): ModelCatalog {
  const out = emptyModelCatalog('minimax');
  const modelOption = selectConfigOption(configOptions, 'model');
  const thoughtOption =
    selectConfigOption(configOptions, 'thinkingEffort') ??
    selectConfigOption(configOptions, 'thought_level');

  const sessionEfforts = parseEffortsList(acpSelectChoices(thoughtOption?.options));
  const sessionCurrentEffort =
    typeof thoughtOption?.currentValue === 'string' &&
    sessionEfforts.some((e) => e.id === thoughtOption.currentValue)
      ? thoughtOption.currentValue
      : null;

  // Normalize availableModels whether caller passes `session.models.availableModels` (array)
  // or `session.models` ({ currentModelId, availableModels }).
  let availableRows: unknown[] = [];
  let availableCurrentModelId: string | undefined;
  if (Array.isArray(availableModels)) {
    availableRows = availableModels;
  } else if (record(availableModels)) {
    if (Array.isArray(availableModels.availableModels)) {
      availableRows = availableModels.availableModels;
    }
    if (typeof availableModels.currentModelId === 'string') {
      availableCurrentModelId = availableModels.currentModelId;
    }
  }

  const availableById = new Map<string, ObjectValue>();
  for (const row of availableRows.slice(0, 500)) {
    if (record(row) && typeof row.modelId === 'string' && modelIdentifier.test(row.modelId)) {
      if (!availableById.has(row.modelId)) availableById.set(row.modelId, row);
    }
  }

  const currentModelValue =
    typeof modelOption?.currentValue === 'string'
      ? modelOption.currentValue
      : availableCurrentModelId;

  const sourceRows: Array<{ id: string; raw: ObjectValue }> = [];
  if (modelOption && Array.isArray(modelOption.options)) {
    for (const row of acpSelectChoices(modelOption.options).slice(0, 500)) {
      if (!record(row) || typeof row.value !== 'string' || !modelIdentifier.test(row.value)) {
        continue;
      }
      sourceRows.push({ id: row.value, raw: row });
    }
  } else if (availableRows.length > 0) {
    for (const row of availableRows.slice(0, 500)) {
      if (!record(row) || typeof row.modelId !== 'string' || !modelIdentifier.test(row.modelId)) {
        continue;
      }
      sourceRows.push({ id: row.modelId, raw: row });
    }
  } else {
    return emptyModelCatalog('minimax', 'MODEL_CATALOG_INVALID');
  }

  const seen = new Set<string>();
  out.models = sourceRows.flatMap(({ id, raw }): CatalogModel[] => {
    if (seen.has(id)) return [];
    seen.add(id);

    const paired = availableById.get(id);
    const metaFromOption = extractModelMeta(raw);
    const metaFromAvailable = paired ? extractModelMeta(paired) : {};
    const provider =
      metaFromOption.provider ??
      metaFromAvailable.provider ??
      (id.includes('/') && providerIdPattern.test(id.split('/')[0]!)
        ? id.split('/')[0]
        : undefined);

    const isDefault = id === currentModelValue;
    let reasoningEfforts: Array<{ id: string; name: string }>;
    let defaultEffort: string | null;

    if (metaFromOption.efforts !== undefined) {
      reasoningEfforts = metaFromOption.efforts;
      defaultEffort = resolveDefaultEffort(
        reasoningEfforts,
        isDefault && sessionCurrentEffort ? sessionCurrentEffort : metaFromOption.defaultEffort,
      );
    } else if (metaFromAvailable.efforts !== undefined) {
      reasoningEfforts = metaFromAvailable.efforts;
      defaultEffort = resolveDefaultEffort(
        reasoningEfforts,
        isDefault && sessionCurrentEffort ? sessionCurrentEffort : metaFromAvailable.defaultEffort,
      );
    } else if (isDefault && sessionEfforts.length > 0) {
      reasoningEfforts = sessionEfforts.map((e) => ({ ...e }));
      defaultEffort = resolveDefaultEffort(reasoningEfforts, sessionCurrentEffort);
    } else {
      reasoningEfforts = [];
      defaultEffort = null;
    }

    const description =
      cleanDescription(raw.description) ??
      (paired ? cleanDescription(paired.description) : undefined) ??
      cleanDescription(
        formatContextDescription(
          metaFromOption.contextLimit ?? metaFromAvailable.contextLimit,
          provider,
        ),
      );

    return [
      {
        id,
        name: cleanLabel(raw.name ?? paired?.name, id),
        reasoning_efforts: reasoningEfforts,
        default_reasoning_effort: defaultEffort,
        is_default: isDefault,
        ...(provider ? { provider } : {}),
        ...(description ? { description } : {}),
      },
    ];
  });

  if (!out.models.length) {
    return emptyModelCatalog('minimax', 'MODEL_CATALOG_EMPTY');
  }
  if (!out.models.some((row) => row.is_default)) {
    out.models[0]!.is_default = true;
  }
  const activeModel = out.models.find((row) => row.is_default) ?? out.models[0]!;
  out.current_model = activeModel.id;
  out.current_reasoning_effort =
    sessionCurrentEffort && activeModel.reasoning_efforts.some((e) => e.id === sessionCurrentEffort)
      ? sessionCurrentEffort
      : activeModel.default_reasoning_effort;
  return out;
}

/** Build a passive ModelCatalog snapshot from an already-open resident MiniMax ACP session. */
export function buildMinimaxResidentCatalog(nativeSession: unknown): ModelCatalog | null {
  if (!record(nativeSession)) return null;
  const catalog = minimaxModels(nativeSession.configOptions, nativeSession.models);
  if (catalog.reason || !catalog.models.length) return null;
  catalog.account = { signed_in: true };
  return catalog;
}

/**
 * Read MiniMax Code's model catalog via a throwaway ACP session (`initialize`,
 * `session/new`, `session/close`) without sending any prompt. Falls back to the
 * verified built-in `mcode@0.8.5` catalog when unauthenticated so the picker stays usable.
 */
export async function readMinimaxModelCatalog(
  profile: {
    executable?: string;
    executable_args?: string[];
    environment_keys?: string[];
    native_config?: unknown;
  },
  timeoutMs = 22_000,
  signal?: AbortSignal,
): Promise<ModelCatalog> {
  signal?.throwIfAborted();
  if (!profile.executable) {
    return emptyModelCatalog('minimax', 'EXECUTABLE_REQUIRED');
  }

  let nativeConfig: { kind: 'minimax'; data_dir?: string; profile?: string } | undefined;
  if (profile.native_config !== undefined && profile.native_config !== null) {
    if (!record(profile.native_config) || profile.native_config.kind !== 'minimax') {
      return emptyModelCatalog('minimax', 'NATIVE_CONFIG_INVALID');
    }
    nativeConfig = {
      kind: 'minimax',
      ...(typeof profile.native_config.data_dir === 'string'
        ? { data_dir: profile.native_config.data_dir }
        : {}),
      ...(typeof profile.native_config.profile === 'string'
        ? { profile: profile.native_config.profile }
        : {}),
    };
  }

  const executableArgs = profile.executable_args ?? [];
  if (executableArgs.some((arg) => BLOCKED_EXECUTABLE_ARG_PATTERN.test(arg))) {
    return emptyModelCatalog('minimax', 'NATIVE_CONFIG_INVALID');
  }

  let tempRoot: string | undefined;
  try {
    const launch = await resolveMinimaxLaunchExecutable(profile.executable, executableArgs);
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-mcode-models-'));
    const env: NodeJS.ProcessEnv = profile.environment_keys?.length
      ? agentEnvironment(profile.environment_keys)
      : agentEnvironment([]);
    delete env.MAVIS_LOCAL_RUNTIME_DISABLE_TOOLS;
    env.MCODE_DISABLE_TELEMETRY = '1';
    env.DO_NOT_TRACK = '1';
    if (nativeConfig?.data_dir?.trim()) {
      env.MINIMAX_DATA_DIR = nativeConfig.data_dir.trim();
    }

    const acpArgs = [...launch.executableArgs, '--no-ptc', 'acp'];
    if (nativeConfig?.profile?.trim()) {
      acpArgs.push('--profile', nativeConfig.profile.trim());
    }

    signal?.throwIfAborted();
    const child = spawn(launch.executable, acpArgs, {
      cwd: tempRoot,
      env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    return await new Promise<ModelCatalog>((resolve) => {
      let settled = false;
      let sequence = 0;
      let buffer = '';
      let bytes = 0;
      let stderrText = '';
      const decoder = new StringDecoder('utf8');
      const pending = new Map<
        number,
        { resolve(value: unknown): void; reject(reason: unknown): void }
      >();

      const finish = (value: ModelCatalog) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        for (const entry of pending.values()) {
          entry.reject(Object.assign(new Error('closed'), { code: 'CLOSED' }));
        }
        pending.clear();
        void terminateOwned(child, { gracefulMs: 500 })
          .catch(() => {})
          .finally(() => resolve(value));
      };

      const onAbort = () => finish(emptyModelCatalog('minimax', 'CANCELLED'));
      const timer = setTimeout(() => {
        const classified = classifyMinimaxText(stderrText);
        if (classified === 'AUTHENTICATION_REQUIRED') {
          finish(buildFallbackCatalog('AUTHENTICATION_REQUIRED', false));
        } else {
          finish(emptyModelCatalog('minimax', classified ?? 'MODEL_CATALOG_TIMEOUT'));
        }
      }, timeoutMs);

      signal?.addEventListener('abort', onAbort, { once: true });

      const request = (method: string, params: ObjectValue) =>
        new Promise<unknown>((ok, fail) => {
          if (settled || child.stdin.destroyed) {
            fail(Object.assign(new Error('closed'), { code: 'CLOSED' }));
            return;
          }
          const id = ++sequence;
          pending.set(id, { resolve: ok, reject: fail });
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        });

      child.stderr.on('data', (chunk: Buffer) => {
        stderrText = (stderrText + chunk.toString('utf8')).slice(-8192);
      });
      child.stdin.on('error', () =>
        finish(emptyModelCatalog('minimax', 'MODEL_CATALOG_UNAVAILABLE')),
      );
      child.once('error', (cause: NodeJS.ErrnoException) =>
        finish(
          emptyModelCatalog(
            'minimax',
            cause.code === 'ENOENT' || cause.code === 'EACCES'
              ? 'EXECUTABLE_UNAVAILABLE'
              : 'MODEL_CATALOG_UNAVAILABLE',
          ),
        ),
      );
      child.once('close', () => {
        if (!settled) {
          const classified = classifyMinimaxText(stderrText);
          if (classified === 'AUTHENTICATION_REQUIRED') {
            finish(buildFallbackCatalog('AUTHENTICATION_REQUIRED', false));
          } else {
            finish(emptyModelCatalog('minimax', classified ?? 'MODEL_CATALOG_UNAVAILABLE'));
          }
        }
      });

      child.stdout.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_FRAME_BYTES * 4) {
          finish(emptyModelCatalog('minimax', 'MODEL_CATALOG_LIMIT'));
          return;
        }
        buffer += decoder.write(chunk);
        if (buffer.length > MAX_FRAME_BYTES) {
          finish(emptyModelCatalog('minimax', 'MODEL_CATALOG_LIMIT'));
          return;
        }
        let newline: number;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          let frame: unknown;
          try {
            frame = JSON.parse(line);
          } catch {
            finish(emptyModelCatalog('minimax', 'MODEL_CATALOG_INVALID'));
            return;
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
        const init = await request('initialize', {
          protocolVersion: 1,
          clientCapabilities: {
            auth: { terminal: true },
            plan: {},
            _meta: { 'minimax-code/extensions': { version: 1, notifications: true } },
          },
          clientInfo: { name: 'crossnode_model_catalog', version: '1.0.0' },
        });
        if (!record(init) || init.protocolVersion !== 1) {
          finish(emptyModelCatalog('minimax', 'ACP_PROTOCOL_UNSUPPORTED'));
          return;
        }

        let created: unknown;
        try {
          created = await request('session/new', { cwd: tempRoot, mcpServers: [] });
        } catch (firstCause) {
          const isAuthRequired =
            record(firstCause) &&
            (firstCause.code === -32000 || firstCause.rpcCode === -32000);
          if (isAuthRequired && env.MCODE_PROVIDER_API_KEY?.trim()) {
            const methodId =
              env.MAVIS_REGION === 'en'
                ? 'minimax-code-api-key-global'
                : 'minimax-code-api-key';
            await request('authenticate', { methodId });
            created = await request('session/new', { cwd: tempRoot, mcpServers: [] });
          } else {
            throw firstCause;
          }
        }

        const catalog = minimaxModels(
          record(created) ? created.configOptions : undefined,
          record(created) ? created.models : undefined,
        );

        const capabilities = record(init.agentCapabilities) ? init.agentCapabilities : {};
        const sessionCapabilities = record(capabilities.sessionCapabilities)
          ? capabilities.sessionCapabilities
          : {};
        if (
          record(created) &&
          typeof created.sessionId === 'string' &&
          record(sessionCapabilities.close)
        ) {
          await Promise.race([
            request('session/close', { sessionId: created.sessionId }).catch(() => {}),
            new Promise((done) => setTimeout(done, 1500)),
          ]);
        }

        if (catalog.reason || !catalog.models.length) {
          finish(buildFallbackCatalog(null, true));
          return;
        }
        catalog.account = { signed_in: true };
        finish(catalog);
      })().catch((cause: unknown) => {
        if (settled) return;
        const classified =
          classifyMinimaxRpcError(cause) ?? classifyMinimaxText(stderrText);
        if (classified === 'AUTHENTICATION_REQUIRED') {
          finish(buildFallbackCatalog('AUTHENTICATION_REQUIRED', false));
        } else if (classified) {
          finish(emptyModelCatalog('minimax', classified));
        } else {
          finish(emptyModelCatalog('minimax', 'MODEL_CATALOG_REJECTED'));
        }
      });
    });
  } catch (cause) {
    if (signal?.aborted) return emptyModelCatalog('minimax', 'CANCELLED');
    const code =
      record(cause) && typeof cause.code === 'string' && /^[A-Z0-9_]{1,100}$/.test(cause.code)
        ? cause.code
        : 'MODEL_CATALOG_UNAVAILABLE';
    return emptyModelCatalog('minimax', code);
  } finally {
    if (tempRoot) {
      await fs
        .rm(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
        .catch(() => {});
    }
  }
}
