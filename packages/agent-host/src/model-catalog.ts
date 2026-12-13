import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import { agentProfileSchema } from './profile.ts';
import { CrossnodeError } from '../../contracts/src/index.ts';
import { agentEnvironment } from './runtime-settings.ts';
import { mergeClaudeSettingsSafeEnvFromDisk } from './claude-settings-env.ts';
import { nativeCodexArguments, readDshProviderCatalogue } from './native-config.ts';
import { dshNativeResolutionOptions } from './dsh-native.ts';
import { terminateOwned } from './owned-process.ts';
import { modelIdentifier } from '../../contracts/src/model-identifier.ts';
import {
  antigravityAdvertisedCommandSchema,
  type AntigravityAdvertisedCommand,
} from './antigravity-slash-commands.ts';

export const catalogProfileSchema = z
  .object({
    ...agentProfileSchema.shape,
    id: agentProfileSchema.shape.id.optional(),
    name: agentProfileSchema.shape.name.optional(),
  })
  .strict();
export type CatalogProfile = z.infer<typeof catalogProfileSchema>;
const identifier = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
export const effortId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const text = (v: unknown, max = 200): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= max && !/[\x00-\x1f\x7f]/.test(v);
export interface CatalogModel {
  id: string;
  name: string;
  reasoning_efforts: Array<{ id: string; name: string }>;
  default_reasoning_effort: string | null;
  is_default: boolean;
  provider?: string;
  resolved_model?: string;
  description?: string;
  supports_fast_mode?: boolean;
}
export interface ModelCatalog {
  provider: CatalogProfile['provider'];
  models: CatalogModel[];
  current_model: string | null;
  current_reasoning_effort: string | null;
  current_model_provider?: string | null;
  /** Fast selection inherited from Codex config/read when the conversation has no override. */
  current_fast_mode?: boolean;
  source: 'agent' | 'native_configuration' | 'unavailable';
  reason: string | null;
  model_called: false;
  checked_at: string;
  /** Sign-in state observed while reading the catalog (Antigravity only). Never contains credentials or identity. */
  account?: { signed_in: boolean; plan?: string };
  /** Passive ACP `available_commands_update` snapshot captured during catalog read (Antigravity only). */
  slash_commands?: AntigravityAdvertisedCommand[];
  cache?: { status: 'hit' | 'stale' | 'miss' | 'refreshed'; age_ms: number; refreshing: boolean; refresh_error?: string;
    identity?: string; content_version?: string; last_checked_at?: string; changed_at?: string };
  timings?: { connection_ms: number; runner_ms: number; total_ms: number; transport: 'cached_runner' | 'uploaded_runner' | 'stdin' | 'local' };
}
export const modelCatalogSchema = z
  .object({
    provider: z.enum(['claude', 'codex', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok']),
    models: z
      .array(
        z
          .object({
            id: z.string().regex(modelIdentifier),
            name: z.string().min(1).max(200),
            reasoning_efforts: z
              .array(
                z.object({ id: z.string().regex(effortId), name: z.string().max(200) }).strict(),
              )
              .max(20),
            default_reasoning_effort: z.string().regex(effortId).nullable(),
            is_default: z.boolean(),
            provider: z.string().regex(identifier).optional(),
            resolved_model: z.string().regex(modelIdentifier).optional(),
            description: z.string().min(1).max(2000).regex(/^[^\x00-\x1f\x7f]+$/).optional(),
            supports_fast_mode: z.boolean().optional(),
          })
          .strict(),
      )
      .max(500),
    current_model: z.string().regex(modelIdentifier).nullable(),
    current_reasoning_effort: z.string().regex(effortId).nullable(),
    current_model_provider: z.string().regex(identifier).nullable().optional(),
    current_fast_mode: z.boolean().optional(),
    source: z.enum(['agent', 'native_configuration', 'unavailable']),
    reason: z
      .string()
      .regex(/^[A-Z0-9_]{1,100}$/)
      .nullable(),
    model_called: z.literal(false),
    checked_at: z.string().datetime(),
    account: z.object({
      signed_in: z.boolean(),
      plan: z.string().min(1).max(100).regex(/^[^\x00-\x1f\x7f]+$/).optional(),
    }).strict().optional(),
    slash_commands: z.array(antigravityAdvertisedCommandSchema).max(100).optional(),
    cache: z.object({
      status: z.enum(['hit', 'stale', 'miss', 'refreshed']), age_ms: z.number().nonnegative(),
      refreshing: z.boolean(), refresh_error: z.string().regex(/^[A-Z0-9_]{1,100}$/).optional(),
      identity: z.string().regex(/^[a-f0-9]{64}$/).optional(),
      content_version: z.string().regex(/^[a-f0-9]{64}$/).optional(),
      last_checked_at: z.string().datetime().optional(),
      changed_at: z.string().datetime().optional(),
    }).strict().optional(),
    timings: z.object({
      connection_ms: z.number().nonnegative(), runner_ms: z.number().nonnegative(),
      total_ms: z.number().nonnegative(), transport: z.enum(['cached_runner', 'uploaded_runner', 'stdin', 'local']),
    }).strict().optional(),
  })
  .strict();
export const emptyModelCatalog = (
  provider: CatalogProfile['provider'],
  reason: string | null = null,
): ModelCatalog => ({
  provider,
  models: [],
  current_model: null,
  current_reasoning_effort: null,
  source: reason ? 'unavailable' : 'agent',
  reason,
  model_called: false,
  checked_at: new Date().toISOString(),
});
const EFFORT_RANK = new Map<string, number>([
  ['disabled', 0],
  ['none', 1],
  ['off', 2],
  ['minimal', 3],
  ['low', 4],
  ['medium', 5],
  ['high', 6],
  ['xhigh', 7],
  ['max', 8],
  ['ultra', 9],
  ['persistent', 10],
]);

/** Sort reasoning effort options ascending (lowest -> highest); unknown IDs keep relative order at the end. */
export function sortReasoningEfforts<T extends { id: string }>(list: ReadonlyArray<T>): T[] {
  if (list.length < 2) return [...list];
  return [...list].sort((left, right) => {
    const l = EFFORT_RANK.get(left.id.toLowerCase()) ?? 999;
    const r = EFFORT_RANK.get(right.id.toLowerCase()) ?? 999;
    return l - r;
  });
}

function efforts(value: unknown): CatalogModel['reasoning_efforts'] {
  if (!Array.isArray(value)) return [];
  return sortReasoningEfforts(
    value.slice(0, 20).flatMap((v) => {
      const id = typeof v === 'string' ? v : (v?.reasoningEffort ?? v?.id);
      return typeof id === 'string' && effortId.test(id)
        ? [{ id, name: text(v?.name) ? v.name : id }]
        : [];
    }),
  );
}
export function isCodexFastTier(tier: unknown): boolean {
  return tier === 'priority' || tier === 'fast';
}

export function codexModels(result: unknown, configuration: unknown): ModelCatalog {
  const out = emptyModelCatalog('codex');
  const data = (result as any)?.data;
  if (!Array.isArray(data)) return emptyModelCatalog('codex', 'MODEL_CATALOG_INVALID');
  if (data.length > 500) return emptyModelCatalog('codex', 'MODEL_CATALOG_LIMIT');
  const c = (configuration as any)?.config;
  // App Server can still advertise priority in model/list when the feature is disabled.
  const fastDisabled = c?.features?.fast_mode === false;
  out.models = data.flatMap((m: any) => {
    if (!m || typeof m.model !== 'string' || !identifier.test(m.model) || m.hidden) return [];
    const hasServiceTiers = Array.isArray(m.serviceTiers);
    const hasSpeedTiers = Array.isArray(m.additionalSpeedTiers);
    const supportsFast =
      (hasServiceTiers && m.serviceTiers.some((tier: any) => isCodexFastTier(typeof tier === 'string' ? tier : tier?.id))) ||
      (hasSpeedTiers && m.additionalSpeedTiers.some(isCodexFastTier));
    return [
      {
        id: m.model,
        name: text(m.displayName) ? m.displayName : m.model,
        ...(text(m.description, 2000) ? { description: m.description } : {}),
        reasoning_efforts: efforts(m.supportedReasoningEfforts),
        default_reasoning_effort:
          typeof m.defaultReasoningEffort === 'string' &&
          effortId.test(m.defaultReasoningEffort)
            ? m.defaultReasoningEffort
            : null,
        is_default: m.isDefault === true,
        ...(fastDisabled || hasServiceTiers || hasSpeedTiers ? { supports_fast_mode: !fastDisabled && supportsFast } : {}),
      },
    ];
  });
  if (fastDisabled || typeof c?.service_tier === 'string')
    out.current_fast_mode = !fastDisabled && isCodexFastTier(c.service_tier);
  if (typeof c?.model === 'string' && identifier.test(c.model)) out.current_model = c.model;
  if (typeof c?.model_reasoning_effort === 'string' && effortId.test(c.model_reasoning_effort))
    out.current_reasoning_effort = c.model_reasoning_effort;
  for (const p of [c, ...Object.values(c?.profiles ?? {})] as any[]) {
    if (
      typeof p?.model === 'string' &&
      identifier.test(p.model) &&
      !out.models.some((m) => m.id === p.model)
    )
      out.models.push({
        id: p.model,
        name: p.model,
        reasoning_efforts:
          typeof p.model_reasoning_effort === 'string' && effortId.test(p.model_reasoning_effort)
            ? [{ id: p.model_reasoning_effort, name: p.model_reasoning_effort }]
            : [],
        default_reasoning_effort:
          typeof p.model_reasoning_effort === 'string' && effortId.test(p.model_reasoning_effort)
            ? p.model_reasoning_effort
            : null,
        is_default: p === c,
        ...(fastDisabled ? { supports_fast_mode: false } : {}),
      });
  }
  return out;
}
export function claudeModels(result: unknown): ModelCatalog {
  const out = emptyModelCatalog('claude');
  const models = (result as any)?.models;
  if (!Array.isArray(models)) return emptyModelCatalog('claude', 'MODEL_CATALOG_INVALID');
  out.models = models.slice(0, 500).flatMap((m: any) =>
    m && typeof m.value === 'string' && modelIdentifier.test(m.value)
      ? [
          {
            id: m.value,
            name: text(m.displayName) ? m.displayName : m.value,
            reasoning_efforts: efforts(m.supportedEffortLevels),
            default_reasoning_effort: null,
            is_default: m.value === 'default',
            ...(typeof m.resolvedModel === 'string' && modelIdentifier.test(m.resolvedModel)
              ? { resolved_model: m.resolvedModel } : {}),
            ...(text(m.description, 2000) ? { description: m.description } : {}),
            ...(typeof m.supportsFastMode === 'boolean' ? { supports_fast_mode: m.supportsFastMode } : {}),
          },
        ]
      : [],
  );
  return out;
}
/** Project only model identifiers and capability names out of DSH's boot-free dump. */
export function dshModels(input: unknown, selectedProvider?: string): ModelCatalog {
  const out = emptyModelCatalog('dsh');
  out.source = 'native_configuration';
  let visited = 0;
  let limitExceeded = false;
  function walk(value: unknown, depth = 0) {
    if (!value || typeof value !== 'object') return;
    if (++visited > 20000 || depth > 18) {
      limitExceeded = true;
      return;
    }
    // Both model extraction and recursion must see the same scoped provider map.
    // Keep the container in the walk so depth and node budgets still apply to the selected branch.
    let v = value as any;
    if (selectedProvider && v.providers && typeof v.providers === 'object') {
      const providers = Object.hasOwn(v.providers, selectedProvider)
        ? { [selectedProvider]: v.providers[selectedProvider] }
        : {};
      v = { ...v, providers };
    }
    const inScope = !selectedProvider || typeof v.provider !== 'string' || v.provider === selectedProvider;
    if (inScope && typeof v.provider === 'string' && typeof v.model === 'string' && identifier.test(v.model)) {
      out.current_model = v.model;
      out.current_model_provider = v.provider;
    }
    if (inScope && typeof v.reasoningEffort === 'string' && effortId.test(v.reasoningEffort))
      out.current_reasoning_effort = v.reasoningEffort;
    if (v.providers && typeof v.providers === 'object')
      for (const [provider, p] of Object.entries(v.providers) as any) {
        if (!identifier.test(provider) || !Array.isArray(p?.models)) continue;
        if (p.models.length > 256) limitExceeded = true;
        for (const m of p.models.slice(0, 256))
          if (typeof m?.id === 'string' && identifier.test(m.id)) {
            const choices =
              m.reasoningEfforts && typeof m.reasoningEfforts === 'object'
                ? Object.keys(m.reasoningEfforts).filter((id) => effortId.test(id))
                : [];
            if (!out.models.some((row) => row.id === m.id && row.provider === provider)) {
              if (out.models.length === 500) {
                limitExceeded = true;
                continue;
              }
              out.models.push({
                id: m.id,
                name: text(m.name) ? m.name : m.id,
                provider,
                reasoning_efforts: sortReasoningEfforts(choices.map((id) => ({ id, name: id }))),
                default_reasoning_effort: null,
                is_default: false,
              });
            }
          }
      }
    for (const [key, child] of Object.entries(v))
      if (!/key|token|secret|password|credential|headers|env/i.test(key)) walk(child, depth + 1);
  }
  walk(input);
  // A bounded reader must never present a silently truncated list as complete.
  if (limitExceeded) return emptyModelCatalog('dsh', 'MODEL_CATALOG_LIMIT');
  for (const model of out.models)
    model.is_default =
      model.id === out.current_model &&
      (!out.current_model_provider || model.provider === out.current_model_provider);
  if (!out.models.length) {
    out.source = 'unavailable';
    out.reason = 'MODEL_CATALOG_EMPTY';
  }
  return out;
}

/** Metadata-only subprocesses: never create a thread, send a prompt or boot a DSH profile. */
export async function readLocalModelCatalog(
  profile: CatalogProfile,
  timeoutMs = profile.provider === 'antigravity' ? 22000 : profile.provider === 'minimax' || profile.provider === 'grok' ? 25000 : profile.provider === 'zcode' ? 20000 : 15000,
  signal?: AbortSignal,
  options: { configOnly?: boolean } = {},
): Promise<ModelCatalog> {
  signal?.throwIfAborted();
  // Antigravity only advertises selectable models through ACP session/new
  // configOptions; read them from a throwaway, prompt-free context.
  if (profile.provider === 'antigravity') {
    const { readAntigravityModelCatalog } = await import('./antigravity-model-catalog.ts');
    return readAntigravityModelCatalog(profile, timeoutMs, signal);
  }
  if (profile.provider === 'minimax') {
    const { readMinimaxModelCatalog } = await import('./minimax-model-catalog.ts');
    return readMinimaxModelCatalog(profile, timeoutMs, signal);
  }
  if (profile.provider === 'zcode') {
    const { readZcodeModelCatalog } = await import('./zcode-model-catalog.ts');
    return readZcodeModelCatalog(profile, { timeoutMs, signal, probeServer: !options.configOnly });
  }
  if (profile.provider === 'grok') {
    const { readGrokModelCatalog } = await import('./grok-model-catalog.ts');
    return readGrokModelCatalog(profile, signal);
  }
  if (!profile.executable) return emptyModelCatalog(profile.provider, 'EXECUTABLE_REQUIRED');
  if (profile.native_config && profile.native_config.kind !== profile.provider)
    return emptyModelCatalog(profile.provider, 'NATIVE_CONFIG_INVALID');
  if (profile.provider === 'dsh' && profile.native_config?.kind === 'dsh') {
    try {
      const p = await readDshProviderCatalogue(
        profile.native_config,
        dshNativeResolutionOptions(profile),
      );
      return dshModels({ providers: p.providers, defaults: p.defaults });
    } catch (error) {
      return emptyModelCatalog(
        'dsh',
        error instanceof CrossnodeError ? error.code : 'NATIVE_CONFIG_UNAVAILABLE',
      );
    }
  }
  const env = agentEnvironment(profile.environment_keys);
  const native = profile.native_config;
  if (native?.kind === 'codex' && native.home) env.CODEX_HOME = native.home;
  if (native?.kind === 'claude') env.CLAUDE_CONFIG_DIR = native.config_dir;
  const args = [...profile.executable_args];
  if (profile.provider === 'codex')
    args.push(
      ...nativeCodexArguments(native),
      'app-server',
      '--listen',
      'stdio://',
      '-c',
      'features.hooks=false',
      '-c',
      'features.shell_tool=false',
      '-c',
      'features.apps=false',
      '-c',
      'web_search="disabled"',
    );
  if (profile.provider === 'claude')
    args.push(
      '--print',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--setting-sources',
      '',
      '--strict-mcp-config',
      '--mcp-config',
      '{"mcpServers":{}}',
      '--tools',
      '',
      '--settings',
      '{"disableAllHooks":true}',
    );
  if (profile.provider === 'dsh') args.push('--dump-config');
  const effectiveEnv =
    profile.provider === 'claude' ? await mergeClaudeSettingsSafeEnvFromDisk(env) : env;
  const yaml = profile.provider === 'dsh' ? await import('yaml') : undefined;
  return new Promise((resolve) => {
    const child = spawn(profile.executable!, args, {
      env: effectiveEnv,
      cwd: os.tmpdir(),
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let settled = false,
      buffer = '',
      bytes = 0,
      phase = 1,
      config: unknown;
    const codexModelRows: unknown[] = [];
    const codexModelCursors = new Set<string>();
    const decoder = new StringDecoder('utf8');
    const finish = (value: ModelCatalog, graceful = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      if (graceful && profile.provider === 'claude') {
        // Allow Claude CLI to finish any in-flight OAuth refresh write before exiting.
        void terminateOwned(child, { gracefulMs: 4000, signal })
          .catch(() => {})
          .finally(() => resolve(value));
        return;
      }
      void terminateOwned(child).catch(() => {});
      resolve(value);
    };
    const timer = setTimeout(
      () => finish(emptyModelCatalog(profile.provider, 'MODEL_CATALOG_TIMEOUT')),
      timeoutMs,
    );
    const cancel = () => finish(emptyModelCatalog(profile.provider, 'CANCELLED'));
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) { cancel(); return; }
    const send = (v: unknown) => child.stdin.write(JSON.stringify(v) + '\n');
    const codexConfigErrorPattern =
      /(?:\bconfig\.toml\b|\bservice_tier\b|error loading configuration|failed to (?:load|parse|read) (?:codex )?config(?:uration)?|invalid config(?:uration)?)/i;
    let stderrText = '';
    child.stdin.on('error', () => {});
    child.stderr.on('data', (b: Buffer) => {
      bytes += b.length;
      if (profile.provider === 'codex' && stderrText.length < 4096)
        stderrText += b.toString('utf8').slice(0, 4096 - stderrText.length);
      if (bytes > 2 * 1024 * 1024)
        finish(emptyModelCatalog(profile.provider, 'MODEL_CATALOG_LIMIT'));
    });
    child.on('error', () => finish(emptyModelCatalog(profile.provider, 'EXECUTABLE_UNAVAILABLE')));
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 2 * 1024 * 1024) {
        finish(emptyModelCatalog(profile.provider, 'MODEL_CATALOG_LIMIT'));
        return;
      }
      buffer += decoder.write(chunk);
      if (profile.provider === 'dsh') return;
      let end;
      while ((end = buffer.indexOf('\n')) >= 0 && !settled) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let m: any;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (
          profile.provider === 'claude' &&
          m.type === 'control_response' &&
          m.response?.request_id === 'crossnode-models'
        ) {
          finish(
            m.response.subtype === 'success'
              ? claudeModels(m.response.response)
              : emptyModelCatalog('claude', 'MODEL_CATALOG_REJECTED'),
            true,
          );
          return;
        }
        if (profile.provider === 'codex' && m.id === phase) {
          if (m.error) {
            const reason =
              phase === 2
                ? m.error?.code === -32601
                  ? 'CLI_PROTOCOL_UNSUPPORTED'
                  : 'CODEX_CONFIG_UNREADABLE'
                : 'MODEL_CATALOG_REJECTED';
            finish(emptyModelCatalog('codex', reason));
            return;
          }
          if (phase === 1) {
            phase = 2;
            send({ method: 'initialized', params: {} });
            send({
              id: 2,
              method: 'config/read',
              params: { includeLayers: false, cwd: os.tmpdir() },
            });
          } else if (phase === 2) {
            config = m.result;
            if (options.configOnly) {
              finish(emptyModelCatalog('codex', null));
              return;
            }
            phase = 3;
            send({ id: 3, method: 'model/list', params: { limit: 100, includeHidden: false } });
          } else {
            const rows = m.result?.data;
            const cursor = m.result?.nextCursor;
            if (!Array.isArray(rows) || (cursor != null && (typeof cursor !== 'string' || !cursor || codexModelCursors.has(cursor)))) {
              finish(emptyModelCatalog('codex', 'MODEL_CATALOG_INVALID'));
              return;
            }
            codexModelRows.push(...rows);
            if (codexModelRows.length > 500) {
              finish(emptyModelCatalog('codex', 'MODEL_CATALOG_LIMIT'));
              return;
            }
            if (cursor != null) {
              codexModelCursors.add(cursor);
              phase++;
              send({id:phase, method:'model/list', params:{limit:100, includeHidden:false, cursor}});
            } else finish(codexModels({data:codexModelRows}, config));
          }
        }
      }
    });
    child.on('close', () => {
      if (settled) return;
      if (profile.provider === 'dsh' && yaml)
        try {
          const doc = yaml.parseDocument(buffer, { maxAliasCount: 0 } as any);
          if (doc.errors.length) throw new Error();
          finish(
            dshModels(
              doc.toJS({ maxAliasCount: 0 }),
              native?.kind === 'dsh' ? native.provider : profile.dsh?.provider,
            ),
          );
          return;
        } catch {}
      if (profile.provider === 'codex' && codexConfigErrorPattern.test(stderrText)) {
        finish(emptyModelCatalog('codex', 'CODEX_CONFIG_UNREADABLE'));
        return;
      }
      finish(emptyModelCatalog(profile.provider, 'MODEL_CATALOG_UNAVAILABLE'));
    });
    if (profile.provider === 'codex')
      send({
        id: 1,
        method: 'initialize',
        params: {
          clientInfo: { name: 'crossnode_model_catalog', version: '1.0.0' },
          capabilities: { experimentalApi: true },
        },
      });
    if (profile.provider === 'claude')
      send({
        type: 'control_request',
        request_id: 'crossnode-models',
        request: { subtype: 'initialize', hooks: {} },
      });
  });
}
