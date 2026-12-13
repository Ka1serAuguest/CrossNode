import { createHash } from 'node:crypto';
import type { DashboardQuota, DashboardUpdate } from '../../contracts/src/dashboard.ts';
import type { RuntimeSettings } from './runtime-settings.ts';
import {
  nativeAgentEnvironment,
  readDshProviderReference,
  resolveDshRuntimeReference,
} from './native-config.ts';
import { dshNativeResolutionOptions } from './dsh-native.ts';

interface QuotaTarget {
  kind: 'deepseek_api' | 'opencode_go' | 'command_code';
  url: string;
  label: string;
}
export interface DshQuotaReadOptions {
  /** Already node-local environment; only the selected credential reference is resolved. */
  environment?: NodeJS.ProcessEnv;
  installAnchor?: string;
  executable?: string;
  executableArgs?: readonly string[];
  force?: boolean;
  fetcher?: typeof fetch;
  timeoutMs?: number;
  /** Transport metadata stays outside DashboardUpdate's numeric event payload. */
  onRetryAfter?: (milliseconds: number) => void;
}

const object = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const count = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= 0 &&
  value <= Number.MAX_SAFE_INTEGER;

/** Match an actual inference route, never a profile name or the model's vendor. */
export function dshQuotaTarget(baseURL: string): QuotaTarget | undefined {
  let url: URL;
  try {
    url = new URL(baseURL);
  } catch {
    return;
  }
  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return;
  if (url.hostname === 'api.deepseek.com' && /^\/(?:v1\/?|anthropic\/?)?$/.test(url.pathname)) {
    return {
      kind: 'deepseek_api',
      url: 'https://api.deepseek.com/user/balance',
      label: 'DeepSeek API',
    };
  }
  if (url.hostname === 'api.commandcode.ai' && /^\/(?:inference\/v1\/?|v1\/?)?$/.test(url.pathname)) {
    return {
      kind: 'command_code',
      url: 'https://api.commandcode.ai/alpha/billing/credits',
      label: 'Command Code',
    };
  }
  // Public OpenCode implementation: packages/core/src/usage-limits.ts::readGo.
  // https://github.com/anomalyco/opencode/blob/dev/packages/core/src/usage-limits.ts
  // The same allowance applies to Go's OpenAI, Anthropic and Gemini API families.
  if (
    url.hostname === 'opencode.ai' &&
    /^\/(?:zen\/go\/v1|inference\/go\/(?:v1|openai\/v1|anthropic\/v1|google\/v1beta))\/?$/.test(
      url.pathname,
    )
  ) {
    return {
      kind: 'opencode_go',
      url: 'https://opencode.ai/zen/go/v1/usage',
      label: 'OpenCode Go',
    };
  }
}
export function officialDeepSeekBalanceRoute(baseURL: string) {
  return dshQuotaTarget(baseURL)?.kind === 'deepseek_api';
}

/** Rolling credits only. Top-ups are separate and a full window does not imply a blocked account. */
export function parseCommandCodeQuota(value: unknown): DashboardQuota | undefined {
  if (!object(value) || value.success === false || !object(value.windowLimits)) return;
  const windows: DashboardQuota['windows'] = [];
  for (const [name, minutes] of [['fiveHour', 300], ['weekly', 10080]] as const) {
    const row = value.windowLimits[name];
    if (!object(row)) continue;
    const numeric = (n: unknown) => typeof n === 'string' && n.trim() ? Number(n) : n;
    const used = numeric(row.used), cap = numeric(row.cap), reset = numeric(row.resetAt);
    if (!count(used) || !count(cap) || cap === 0) continue;
    const ms = count(reset) && reset > 0 ? (reset < 1e11 ? reset * 1000 : reset) : NaN;
    windows.push({
      id: 'command-code-' + name, unit: 'percent', window_minutes: minutes,
      used_percent: Math.min(100, used / cap * 100),
      resets_at: Number.isFinite(new Date(ms).getTime()) ? new Date(ms).toISOString() : null,
    });
  }
  return windows.length ? { status: 'available', provider_label: 'Command Code', windows } : undefined;
}

export function parseOpenCodeGoQuota(value: unknown): DashboardQuota | undefined {
  if (!object(value) || !object(value.usage)) return;
  const windows: DashboardQuota['windows'] = [];
  for (const [id, label, minutes] of [
    ['rolling', '5 小时', 300],
    ['weekly', '每周', 10080],
    ['monthly', '每月', null],
  ] as const) {
    const row = value.usage[id];
    if (
      !object(row) ||
      !['ok', 'rate-limited'].includes(row.status) ||
      !count(row.percent) ||
      row.percent > 100
    )
      continue;
    const reset = typeof row.resetsAt === 'string' && /^\d{4}-\d\d-\d\dT/.test(row.resetsAt) &&
      Number.isFinite(Date.parse(row.resetsAt)) ? new Date(row.resetsAt).toISOString() : null;
    windows.push({
      id: 'opencode-go-' + id,
      label,
      unit: 'percent',
      used_percent: row.percent,
      resets_at: reset,
      ...(minutes ? { window_minutes: minutes } : {}),
      ...(id === 'monthly' ? { calendar_period: 'month' as const } : {}),
      ...(row.status === 'rate-limited' ? { limited: true } : {}),
    });
  }
  return windows.length ? { status: 'available', provider_label: 'OpenCode Go', windows } : undefined;
}

export function parseDeepSeekBalance(value: unknown): DashboardQuota | undefined {
  if (
    !object(value) ||
    !Array.isArray(value.balance_infos) ||
    !value.balance_infos.length ||
    value.balance_infos.length > 10
  )
    return;
  const windows: DashboardQuota['windows'] = [];
  for (const row of value.balance_infos) {
    if (
      !object(row) ||
      !['CNY', 'USD'].includes(row.currency) ||
      typeof row.total_balance !== 'string' ||
      !/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(row.total_balance) ||
      !count(Number(row.total_balance))
    )
      return;
    windows.push({
      id: 'balance-' + row.currency,
      label: row.currency === 'CNY' ? '人民币余额' : '美元余额',
      remaining: Number(row.total_balance),
      unit: row.currency,
    });
  }
  return { status: 'available', provider_label: 'DeepSeek API', windows };
}

function unavailable(
  reason: NonNullable<DashboardQuota['reason']>,
  target?: QuotaTarget,
  error = false,
): DashboardUpdate {
  return {
    version: 1,
    provider: 'dsh',
    observed_at: new Date().toISOString(),
    quota: {
      status: error ? 'error' : 'unavailable',
      windows: [],
      reason,
      ...(target ? { provider_label: target.label } : {}),
    },
  };
}

const cache = new Map<
  string,
  { expires: number; update: DashboardUpdate; rateLimited?: boolean }
>();

/** Fixed allowlisted GET requests only. No model call, endpoint discovery, account refresh or login. */
async function readProviderQuota(
  target: QuotaTarget,
  apiKey: string,
  signal: AbortSignal | undefined,
  options: DshQuotaReadOptions,
): Promise<DashboardUpdate> {
  if (signal?.aborted) return unavailable('read_failed', target, true);
  const cacheKey = createHash('sha256')
    .update(target.url)
    .update('\0')
    .update(apiKey)
    .digest('hex');
  const cached = cache.get(cacheKey);
  if (cached && cached.expires > Date.now() && !options.force) {
    if (cached.rateLimited) options.onRetryAfter?.(Math.ceil(cached.expires - Date.now()));
    return structuredClone(cached.update);
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timeout = Number.isFinite(options.timeoutMs)
    ? Math.max(10, Math.min(15000, options.timeoutMs!))
    : 6000;
  const timer = setTimeout(abort, timeout);
  timer.unref?.();
  try {
    const response = await (options.fetcher ?? fetch)(target.url, {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + apiKey, Accept: 'application/json' },
      redirect: 'error',
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const update = unavailable(
        response.status === 401
          ? 'auth_required'
          : response.status === 403
            ? 'permission_required'
            : response.status === 429
              ? 'rate_limited'
              : 'read_failed',
        target,
        ![401, 403].includes(response.status),
      );
      if (response.status === 429) {
        const header = response.headers.get('retry-after');
        const milliseconds = header
          ? /^\d+(?:\.\d+)?$/.test(header)
            ? Number(header) * 1000
            : Date.parse(header) - Date.now()
          : NaN;
        const retry =
          Number.isFinite(milliseconds) && milliseconds > 0
            ? Math.min(86400000, Math.max(1000, Math.ceil(milliseconds)))
            : 5000;
        if (cache.size >= 64) cache.delete(cache.keys().next().value!);
        cache.set(cacheKey, { expires: Date.now() + retry, update, rateLimited: true });
        options.onRetryAfter?.(retry);
      }
      return update;
    }
    if (!response.body) return unavailable('read_failed', target, true);
    const reader = response.body.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > 32768) {
          await reader.cancel();
          throw new Error('bounded_response');
        }
        parts.push(chunk.value);
      }
    } finally {
      reader.releaseLock();
    }
    if (controller.signal.aborted) return unavailable('read_failed', target, true);
    const value: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'));
    const quota =
      target.kind === 'opencode_go' ? parseOpenCodeGoQuota(value)
        : target.kind === 'command_code' ? parseCommandCodeQuota(value) : parseDeepSeekBalance(value);
    if (!quota) return unavailable('read_failed', target, true);
    const update: DashboardUpdate = {
      version: 1,
      provider: 'dsh',
      observed_at: new Date().toISOString(),
      quota,
    };
    if (cache.size >= 64) cache.delete(cache.keys().next().value!);
    cache.set(cacheKey, { expires: Date.now() + 5000, update });
    return structuredClone(update);
  } catch {
    return unavailable('read_failed', target, true);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

/** Resolve the task's pinned route first; model_provider overrides never read the default route's account. */
export async function readDshQuota(
  runtime: RuntimeSettings,
  signal?: AbortSignal,
  options: DshQuotaReadOptions = {},
): Promise<DashboardUpdate> {
  if (signal?.aborted) return unavailable('read_failed', undefined, true);
  let target: QuotaTarget | undefined;
  try {
    let native = runtime.native_config;
    let keyName: string;
    const dshOptions = dshNativeResolutionOptions(options);
    if (native?.kind === 'dsh') {
      native = await resolveDshRuntimeReference(native, runtime.model_provider, dshOptions);
      const selected = await readDshProviderReference(native, true, dshOptions);
      target = dshQuotaTarget(selected.provider.baseURL);
      if (!target) return unavailable('unsupported_provider');
      keyName = selected.provider.apiKeyEnv;
    } else if (
      native ||
      (runtime.model_provider && runtime.model_provider !== 'deepseek-official') ||
      (runtime.dsh?.provider && runtime.dsh.provider !== 'deepseek-official')
    ) {
      return unavailable('unsupported_provider');
    } else {
      // This is the controlled dsh-llm-deepseek-api-key adapter, not DeepSeek account/OAuth mode.
      // Account profiles with no API credential reference are not silently treated as this mode.
      if (!runtime.dsh || !runtime.environment_keys.includes('DEEPSEEK_API_KEY'))
        return unavailable('unsupported_auth');
      target = dshQuotaTarget('https://api.deepseek.com');
      keyName = 'DEEPSEEK_API_KEY';
    }
    if (!runtime.environment_keys.includes(keyName)) return unavailable('auth_required', target);
    const environment = await nativeAgentEnvironment(
      'dsh',
      { ...runtime, native_config: native },
      options.environment ?? process.env,
      dshOptions,
    );
    const key = environment[keyName];
    if (!key || /[\x00\r\n]/.test(key)) return unavailable('auth_required', target);
    if (signal?.aborted) return unavailable('read_failed', target, true);
    return await readProviderQuota(target!, key, signal, options);
  } catch (error) {
    const code = object(error) ? error.code : undefined;
    return unavailable(
      code === 'ENVIRONMENT_UNAVAILABLE' ? 'auth_required' : 'reader_unavailable',
      target,
      true,
    );
  }
}

/** Shared background wrapper; a refresh never delays a prompt and close aborts its own request. */
class QuotaRefresh {
  private controller?: AbortController;
  protected closed = false;
  private read: (signal: AbortSignal) => Promise<DashboardUpdate>;
  private emit: (update: DashboardUpdate) => void;
  constructor(
    read: (signal: AbortSignal) => Promise<DashboardUpdate>,
    emit: (update: DashboardUpdate) => void,
  ) {
    this.read = read;
    this.emit = emit;
  }
  refresh() {
    if (this.closed || this.controller) return;
    const controller = new AbortController();
    this.controller = controller;
    void this.read(controller.signal)
      .then((update) => {
        if (!this.closed && !controller.signal.aborted) {
          try {
            this.emit(update);
          } catch {}
        }
      })
      .catch(() => {})
      .finally(() => {
        if (this.controller === controller) this.controller = undefined;
      });
  }
  close() {
    this.closed = true;
    this.controller?.abort();
  }
}
export class DshQuotaReader extends QuotaRefresh {
  constructor(options: {
    runtime: RuntimeSettings;
    environment?: NodeJS.ProcessEnv;
    installAnchor?: string;
    executable?: string;
    executableArgs?: readonly string[];
    emit: (update: DashboardUpdate) => void;
  }) {
    super(
      (signal) =>
        readDshQuota(options.runtime, signal, {
          environment: options.environment,
          installAnchor: options.installAnchor,
          executable: options.executable,
          executableArgs: options.executableArgs,
        }),
      options.emit,
    );
  }
}

/** Compatibility face for callers that already resolved an explicit API route. */
export class DshBalanceReader extends QuotaRefresh {
  private immediate?: () => void;
  constructor(options: {
    baseURL?: string;
    apiKey?: string;
    emit: (quota: DashboardQuota, observedAt?: string) => void;
    fetcher?: typeof fetch;
  }) {
    const target = options.baseURL ? dshQuotaTarget(options.baseURL) : undefined;
    super(
      async (signal) =>
        !target
          ? unavailable('unsupported_provider')
          : !options.apiKey?.trim()
            ? unavailable('unsupported_auth', target)
            : readProviderQuota(target, options.apiKey, signal, { fetcher: options.fetcher }),
      (update) => options.emit(update.quota!, update.observed_at),
    );
    if (!target || !options.apiKey?.trim())
      this.immediate = () =>
        options.emit(
          unavailable(!target ? 'unsupported_provider' : 'unsupported_auth', target).quota!,
        );
  }
  override refresh() {
    if (this.closed) return;
    if (this.immediate) {
      try {
        this.immediate();
      } catch {}
    } else super.refresh();
  }
}
