import { spawn } from 'node:child_process';
import { acpSelectChoices } from './acp-config-options.ts';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { modelIdentifier } from '../../contracts/src/model-identifier.ts';
import {
  prepareGrokChildEnvironment,
  type GrokNativeConfig,
} from './grok-account.ts';
import { classifyGrokRpcError, classifyGrokText } from './grok-diagnostics.ts';
import {
  emptyModelCatalog,
  effortId,
  modelCatalogSchema,
  sortReasoningEfforts,
  type CatalogModel,
  type CatalogProfile,
  type ModelCatalog,
} from './model-catalog.ts';
import { terminateOwned } from './owned-process.ts';
import { agentEnvironment } from './runtime-settings.ts';

type ObjectValue = Record<string, unknown>;
const record = (value: unknown): value is ObjectValue =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const cleanText = (value: unknown, max = 200): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value)
    ? value.trim()
    : undefined;

const MAX_FRAME_BYTES = 1024 * 1024;
const CATALOG_TIMEOUT_MS = 25_000;

const FALLBACK_GROK_MODELS: CatalogModel[] = [
  {
    id: 'grok-4.7',
    name: 'Grok 4.7',
    reasoning_efforts: [],
    default_reasoning_effort: null,
    is_default: true,
    provider: 'grok',
    description: "SpaceXAI's most powerful model, built for complex coding and knowledge work.",
  },
  {
    id: 'grok-4.6',
    name: 'Grok 4.6',
    reasoning_efforts: [],
    default_reasoning_effort: null,
    is_default: false,
    provider: 'grok',
    description: 'The predecessor to Grok 4.7, built for complex coding and knowledge work.',
  },
  {
    id: 'composer-2.5',
    name: 'Composer 2.5',
    reasoning_efforts: [],
    default_reasoning_effort: null,
    is_default: false,
    provider: 'grok',
    description: 'Fast and efficient coding model for everyday engineering tasks.',
  },
  {
    id: 'grok-4.5',
    name: 'Grok 4.5',
    reasoning_efforts: [],
    default_reasoning_effort: null,
    is_default: false,
    provider: 'grok',
    description: 'General-purpose Grok Build coding model.',
  },
];

function buildFallbackCatalog(reason: string | null, signedIn: boolean): ModelCatalog {
  return modelCatalogSchema.parse({
    provider: 'grok',
    models: FALLBACK_GROK_MODELS,
    current_model: FALLBACK_GROK_MODELS[0].id,
    current_reasoning_effort: null,
    source: 'native_configuration',
    reason,
    model_called: false,
    checked_at: new Date().toISOString(),
    account: { signed_in: signedIn },
  });
}

function modelId(value: unknown): string | undefined {
  const id = cleanText(value);
  return id && modelIdentifier.test(id) ? id : undefined;
}

function parseEffortOptions(configOptions: unknown): {
  efforts: Array<{ id: string; name: string }>;
  current: string | null;
} {
  if (!Array.isArray(configOptions)) return { efforts: [], current: null };
  for (const option of configOptions) {
    if (!record(option)) continue;
    const id = typeof option.id === 'string' ? option.id.toLowerCase() : '';
    const category = typeof option.category === 'string' ? option.category.toLowerCase() : '';
    if (
      id !== 'reasoning_effort' &&
      id !== 'thought_level' &&
      id !== 'thinking_effort' &&
      category !== 'thought_level'
    ) {
      continue;
    }
    const rawOptions = acpSelectChoices(option.options);
    const seenEfforts = new Set<string>();
    const efforts: Array<{ id: string; name: string }> = [];
    for (const item of rawOptions) {
      if (!record(item)) continue;
      const val = cleanText(item.value, 39);
      if (!val || !effortId.test(val) || seenEfforts.has(val)) continue;
      seenEfforts.add(val);
      efforts.push({ id: val, name: cleanText(item.name, 200) ?? val });
    }
    const selected = cleanText(option.currentValue, 39);
    const current = selected && effortId.test(selected) ? selected : null;
    return { efforts: sortReasoningEfforts(efforts), current };
  }
  return { efforts: [], current: null };
}

export function grokModels(
  configOptions: unknown,
  availableModelsInput?: unknown,
): ModelCatalog {
  const out = emptyModelCatalog('grok');
  const { efforts, current: currentEffort } = parseEffortOptions(configOptions);

  let currentModel: string | null = null;
  const models: CatalogModel[] = [];
  const seen = new Set<string>();
  let invalidId = false;
  const addModel = (value: unknown, item: ObjectValue) => {
    const id = modelId(value);
    if (!id) {
      invalidId = true;
      return;
    }
    if (seen.has(id)) return;
    seen.add(id);
    const description = cleanText(item.description, 2000);
    models.push({
      id,
      name: cleanText(item.name) ?? id,
      reasoning_efforts: efforts,
      default_reasoning_effort: currentEffort,
      is_default: false,
      provider: 'grok',
      ...(description ? { description } : {}),
    });
  };

  const modelSource = record(availableModelsInput)
    ? record(availableModelsInput.result)
      ? availableModelsInput.result
      : availableModelsInput
    : undefined;

  if (modelSource) {
    currentModel = modelId(modelSource.currentModelId) ?? null;
    const list = Array.isArray(modelSource.availableModels) ? modelSource.availableModels : [];
    for (const item of list) {
      if (record(item)) addModel(item.modelId ?? item.id, item);
    }
  }

  if (Array.isArray(configOptions)) {
    for (const opt of configOptions) {
      if (!record(opt)) continue;
      if (opt.id !== 'model' && opt.category !== 'model') continue;
      currentModel = modelId(opt.currentValue) ?? currentModel;
      for (const item of acpSelectChoices(opt.options)) {
        if (record(item)) addModel(item.value, item);
      }
    }
  }

  if (models.length === 0) {
    return emptyModelCatalog('grok', invalidId ? 'MODEL_CATALOG_INVALID' : 'MODEL_CATALOG_EMPTY');
  }

  if (!currentModel || !seen.has(currentModel)) currentModel = models[0].id;
  for (const m of models) m.is_default = m.id === currentModel;

  const parsed = modelCatalogSchema.safeParse({
    ...out,
    models,
    current_model: currentModel,
    current_reasoning_effort: currentEffort,
    source: 'agent',
    reason: null,
    checked_at: new Date().toISOString(),
  });
  return parsed.success ? parsed.data : emptyModelCatalog('grok', 'MODEL_CATALOG_INVALID');
}

export function buildGrokResidentCatalog(nativeSession: ObjectValue): ModelCatalog | null {
  const catalog = grokModels(
    nativeSession.configOptions,
    nativeSession.models ?? nativeSession.modelState,
  );
  if (catalog.reason || catalog.models.length === 0) return null;
  catalog.account = { signed_in: true };
  return catalog;
}

export async function readGrokModelCatalog(
  profile: CatalogProfile,
  signal?: AbortSignal,
): Promise<ModelCatalog> {
  if (signal?.aborted) return emptyModelCatalog('grok', 'CANCELLED');
  const executable = profile.executable?.trim() || 'grok';
  const nativeConfig: GrokNativeConfig | undefined =
    profile.native_config?.kind === 'grok' ? profile.native_config : undefined;
  const baseEnv = agentEnvironment(profile.environment_keys ?? []);
  const env = await prepareGrokChildEnvironment(baseEnv, nativeConfig, {
    executable,
  });

  let tempRoot: string | undefined;
  try {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-grok-catalog-'));
    return await new Promise<ModelCatalog>((resolve) => {
      let settled = false;
      let nextId = 1;
      let stderrText = '';
      let buffer = '';
      let bytes = 0;
      const decoder = new StringDecoder('utf8');
      const pending = new Map<
        number,
        { resolve: (value: unknown) => void; reject: (err: unknown) => void }
      >();

      const child = spawn(
        executable,
        [...(profile.executable_args ?? []), 'agent', '--no-leader', 'stdio'],
        {
          cwd: tempRoot,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: false,
          windowsHide: true,
        },
      );

      let terminating: Promise<void> | undefined;
      const finish = (catalog: ModelCatalog) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        for (const entry of pending.values()) entry.reject(new Error('closed'));
        pending.clear();
        terminating = terminateOwned(child, { gracefulMs: 1000 })
          .then(() => undefined)
          .catch(() => undefined);
        void terminating.finally(() => resolve(catalog));
      };

      child.stdin.on('error', () => {
        finish(emptyModelCatalog('grok', 'MODEL_CATALOG_UNAVAILABLE'));
      });

      const onAbort = () => finish(emptyModelCatalog('grok', 'CANCELLED'));
      signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        const classified = classifyGrokText(stderrText);
        finish(emptyModelCatalog('grok', classified ?? 'MODEL_CATALOG_TIMEOUT'));
      }, CATALOG_TIMEOUT_MS);

      const request = (method: string, params: ObjectValue) =>
        new Promise<unknown>((res, rej) => {
          const id = nextId++;
          pending.set(id, { resolve: res, reject: rej });
          try {
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
          } catch (err) {
            pending.delete(id);
            rej(err);
          }
        });

      child.stderr.on('data', (chunk: Buffer) => {
        if (stderrText.length < 16_384) stderrText += chunk.toString('utf8');
      });

      child.on('error', () => {
        finish(emptyModelCatalog('grok', 'MODEL_CATALOG_UNAVAILABLE'));
      });

      child.on('exit', () => {
        if (!settled) {
          const classified = classifyGrokText(stderrText);
          if (classified === 'AUTHENTICATION_REQUIRED') {
            finish(buildFallbackCatalog('AUTHENTICATION_REQUIRED', false));
          } else {
            finish(emptyModelCatalog('grok', classified ?? 'MODEL_CATALOG_UNAVAILABLE'));
          }
        }
      });

      child.stdout.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_FRAME_BYTES * 4) {
          finish(emptyModelCatalog('grok', 'MODEL_CATALOG_LIMIT'));
          return;
        }
        buffer += decoder.write(chunk);
        if (buffer.length > MAX_FRAME_BYTES) {
          finish(emptyModelCatalog('grok', 'MODEL_CATALOG_LIMIT'));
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
            continue;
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
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'crossnode_model_catalog', version: '1.0.0' },
        });
        if (!record(init) || init.protocolVersion !== 1) {
          finish(emptyModelCatalog('grok', 'ACP_PROTOCOL_UNSUPPORTED'));
          return;
        }

        const methodId = env.XAI_API_KEY?.trim() ? 'xai.api_key' : 'cached_token';
        let signedIn = true;
        let authFailure: string | null = null;
        try {
          await request('authenticate', { methodId, _meta: { headless: true } });
        } catch (authCause) {
          const authClassified = classifyGrokRpcError(authCause) ?? classifyGrokText(stderrText);
          signedIn = false;
          authFailure = authClassified ?? 'AUTH_FAILED';
        }

        let listed: unknown;
        let listFailure: string | null = null;
        let sessionConfigOptions: unknown;
        let sessionModels: unknown;
        if (signedIn) {
          try {
            listed = await request('_x.ai/models/list', {});
          } catch (listCause) {
            listed = undefined;
            listFailure = classifyGrokRpcError(listCause) ?? classifyGrokText(stderrText) ?? 'MODEL_LIST_FAILED';
          }
          // Probe a throwaway session so dynamic configOptions (including reasoning_effort) are populated
          // on initial catalog discovery rather than waiting for the first resident session.
          try {
            const created = await request('session/new', {
              cwd: tempRoot,
              mcpServers: [],
            });
            if (record(created)) {
              if (Array.isArray(created.configOptions)) {
                sessionConfigOptions = created.configOptions;
              }
              sessionModels = created.models ?? created.modelState;
              if (typeof created.sessionId === 'string') {
                await request('session/close', { sessionId: created.sessionId }).catch(() => {});
              }
            }
          } catch {
            // Best-effort: models/list or initialize modelState still yields a usable catalog if session/new fails.
          }
        }

        const initMeta = record(init._meta) ? init._meta : undefined;
        const catalog = grokModels(
          sessionConfigOptions,
          listed ?? sessionModels ?? initMeta?.modelState,
        );
        if (catalog.reason || !catalog.models.length) {
          const failure = authFailure ?? listFailure;
          if (
            failure === 'NETWORK_UNREACHABLE' ||
            failure === 'GROK_RATE_LIMITED' ||
            failure === 'CONFIGURATION_ERROR'
          ) {
            finish(emptyModelCatalog('grok', failure));
            return;
          }
          finish(buildFallbackCatalog(failure ?? 'STATIC_FALLBACK', signedIn));
          return;
        }
        catalog.account = { signed_in: signedIn };
        finish(catalog);
      })().catch((cause: unknown) => {
        if (settled) return;
        const classified = classifyGrokRpcError(cause) ?? classifyGrokText(stderrText);
        if (classified === 'AUTHENTICATION_REQUIRED') {
          finish(buildFallbackCatalog('AUTHENTICATION_REQUIRED', false));
        } else if (classified) {
          finish(emptyModelCatalog('grok', classified));
        } else {
          finish(emptyModelCatalog('grok', 'MODEL_CATALOG_REJECTED'));
        }
      });
    });
  } catch {
    return emptyModelCatalog('grok', signal?.aborted ? 'CANCELLED' : 'MODEL_CATALOG_UNAVAILABLE');
  } finally {
    if (tempRoot) {
      await fs
        .rm(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
        .catch(() => {});
    }
  }
}
