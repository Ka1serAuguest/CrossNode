import {terminateOwned} from './owned-process.ts';
import { spawn, execFile } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { dashboardUpdateSchema } from '../../contracts/src/dashboard.ts';
import type { DashboardQuota, DashboardUpdate, ResetCreditResponse } from '../../contracts/src/dashboard.ts';
import { claudeModelQuotaId, normalizeClaudeQuota } from '../../contracts/src/claude-quota.ts';
import { agentEnvironment, runtimeSettingsSchema } from './runtime-settings.ts';
import { mergeClaudeSettingsSafeEnvFromDisk } from './claude-settings-env.ts';
import { executionHome, nativeAgentEnvironment, nativeCodexArguments } from './native-config.ts';
import { codexQuotaAccountKey, codexQuotaWindows } from './dashboard-codex.ts';

export const nativeQuotaInputSchema = z
  .object({
    provider: z.enum(['codex', 'claude']),
    executable: z
      .string()
      .min(1)
      .max(4096)
      .refine((value) => !value.includes('\0')),
    executable_args: z
      .array(
        z
          .string()
          .max(4096)
          .refine((value) => !value.includes('\0')),
      )
      .max(10)
      .default([]),
    runtime: runtimeSettingsSchema.optional(),
    timeout_ms: z.number().int().min(1000).max(30000).default(12000),
  })
  .strict();
export type NativeQuotaInput = z.input<typeof nativeQuotaInputSchema>;
export type NativeQuotaResult = {
  update: DashboardUpdate;
  source: 'codex_app_server' | 'claude_cli_usage' | 'claude_statusline_cache' | 'unavailable';
  model_called: false;
  retry_after_ms?: number;
};
type Input = z.output<typeof nativeQuotaInputSchema>;
type Reason = NonNullable<DashboardQuota['reason']>;
type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as RecordValue)
    : undefined;
const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);
const failure = (reason: Reason, error = false): DashboardQuota => ({
  status: error ? 'error' : 'unavailable',
  windows: [],
  reason,
});
interface Dependencies {
  /** Test seam. Values never belong to the serializable wire input. */
  environment?: NodeJS.ProcessEnv;
  now?: () => number;
  fetch?: typeof globalThis.fetch;
}


type ReaderResult = { value?: unknown; reason?: Reason };
/** Pipes and diagnostics stay private; only the caller's closed numeric projection escapes. */
function runReader(
  input: Input,
  args: string[],
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal,
  protocol?: {
    initial: unknown;
    receive: (
      message: RecordValue,
      send: (message: unknown) => void,
      done: (result: ReaderResult) => void,
    ) => void;
  },
): Promise<ReaderResult> {
  if (signal.aborted) return Promise.resolve({ reason: 'read_failed' });
  return new Promise((resolve) => {
    const child = spawn(input.executable, [...input.executable_args, ...args], {
      cwd: os.tmpdir(),
      env: environment,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let result: ReaderResult | undefined;
    let settled = false;
    let closed = false;
    let bytes = 0;
    let buffer = '';
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
    const decoder = new StringDecoder('utf8');
    const finish = (value: ReaderResult, graceful = false) => {
      if (settled) return;
      settled = true;
      result = value;
      signal.removeEventListener('abort', abort);
      if (closed) {
        resolve(value);
        return;
      }
      const gracefulMs = graceful && input.provider === 'claude' ? 4000 : 0;
      cleanupTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        resolve(graceful && value.value !== undefined ? value : { reason: 'read_failed' });
      }, gracefulMs + 2500);
      void terminateOwned(
        child,
        gracefulMs > 0 ? { gracefulMs, signal } : undefined,
      ).catch(() => {});
    };
    const abort = () => finish({ reason: 'read_failed' });
    signal.addEventListener('abort', abort, { once: true });
    const send = (value: unknown) => {
      if (!settled && !child.stdin.destroyed) child.stdin.write(JSON.stringify(value) + '\n');
    };
    child.stdin.on('error', () => {});
    child.stderr.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 256 * 1024) finish({ reason: 'read_failed' });
    });
    child.once('error', () => finish({ reason: 'reader_unavailable' }));
    child.once('close', (code) => {
      closed = true;
      clearTimeout(cleanupTimer);
      signal.removeEventListener('abort', abort);
      if (result) {
        resolve(result);
        return;
      }
      if (!protocol && (code === 0 || code === 1)) {
        try {
          finish({ value: JSON.parse(buffer + decoder.end()) });
          return;
        } catch {
          /* Closed invalid protocol. */
        }
      }
      finish({ reason: 'read_failed' });
    });
    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.length;
      buffer += decoder.write(chunk);
      if (bytes > 256 * 1024 || buffer.length > 128 * 1024) {
        finish({ reason: 'read_failed' });
        return;
      }
      if (!protocol) return;
      let newline: number;
      while (!settled && (newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        try {
          const message = record(JSON.parse(line));
          if (!message) throw new Error('Malformed native frame.');
          protocol.receive(message, send, (value) => finish(value, true));
        } catch {
          finish({ reason: 'read_failed' });
        }
      }
    });
    if (protocol) send(protocol.initial);
    else child.stdin.end();
  });
}

function resetCredits(result: RecordValue | undefined): DashboardQuota['reset_credits'] {
  const summary = record(result?.rateLimitResetCredits ?? result?.rate_limit_reset_credits);
  if (!summary) return;
  const text = (v: unknown) => typeof v === 'string' ? v : undefined;
  const date = (v: unknown) => finite(v) && Math.abs(v) <= 8.64e12 ? new Date(v * 1000).toISOString() : text(v);
  const credits = Array.isArray(summary.credits) ? summary.credits.flatMap(value => {
    const card = record(value);
    if (!card || typeof card.id !== 'string' || !card.id || (card.status != null && card.status !== 'available')) return [];
    return [{
      id: card.id, title: text(card.title), description: text(card.description),
      reset_type: text(card.resetType ?? card.reset_type), status: text(card.status),
      granted_at: date(card.grantedAt ?? card.granted_at), expires_at: date(card.expiresAt ?? card.expires_at),
    }];
  }) : undefined;
  const count = summary.availableCount ?? summary.available_count;
  return { available_count: finite(count) && Number.isSafeInteger(count) && count >= 0 ? count : credits?.length ?? 0,
    ...(credits ? { credits } : {}) };
}

export async function consumeCodexBankedReset(options: {
  executable: string; executableArgs?: string[]; env?: NodeJS.ProcessEnv; runtime?: Input['runtime'];
  creditId?: string; idempotencyKey: string; signal?: AbortSignal;
}): Promise<ResetCreditResponse> {
  const timeout = AbortSignal.timeout(15000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const input = nativeQuotaInputSchema.parse({ provider: 'codex', executable: options.executable,
    executable_args: options.executableArgs, runtime: options.runtime });
  const env = options.env ?? process.env;
  const environment = input.runtime ? await nativeAgentEnvironment('codex', input.runtime, env) : env;
  const outcomes = new Map<string, ResetCreditResponse['outcome']>([
    ['reset', 'reset'], ['nothingToReset', 'nothing_to_reset'],
    ['noCredit', 'no_credit'], ['alreadyRedeemed', 'already_redeemed'],
  ] as const);
  let initialized = false;
  const result = await runReader(input, [...nativeCodexArguments(input.runtime?.native_config), 'app-server', '--listen', 'stdio://'],
    environment, signal, {
      initial: { id: 1, method: 'initialize', params: {
        clientInfo: { name: 'crossnode_quota_reader', version: '0.1.0' }, capabilities: { experimentalApi: true },
      } },
      receive(message, send, done) {
        if (message.method || message.id !== (initialized ? 2 : 1)) return;
        if (message.error) return done({ value: record(message.error)?.code === -32601 ? 'unsupported' : 'failed' });
        if (!initialized) {
          initialized = true;
          send({ method: 'initialized', params: {} });
          send({ id: 2, method: 'account/rateLimitResetCredit/consume', params: {
            idempotencyKey: options.idempotencyKey, ...(options.creditId ? { creditId: options.creditId } : {}),
          } });
        } else done({ value: record(message.result)?.outcome });
      },
    });
  return { outcome: result.value === 'unsupported' ? 'unsupported' :
    outcomes.get(String(result.value)) ?? 'failed' };
}

async function codexQuota(
  input: Input,
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<DashboardQuota> {
  let account: RecordValue | undefined;
  let phase = 1;
  const args = [
    ...nativeCodexArguments(input.runtime?.native_config),
    'app-server',
    '--listen',
    'stdio://',
  ];
  // A status process has no reason to load native tools, hooks, plugins or agents.
  for (const feature of ['shell_tool', 'apps', 'hooks', 'multi_agent', 'remote_plugin', 'memories'])
    args.push('-c', `features.${feature}=false`);
  const result = await runReader(input, args, environment, signal, {
    initial: {
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: { name: 'crossnode_quota_reader', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      },
    },
    receive(message, send, done) {
      if (message.method && message.id !== undefined) {
        send({
          id: message.id,
          error: { code: -32601, message: 'Quota reads cannot execute native requests.' },
        });
        return;
      }
      if (message.id !== phase) return;
      if (message.error) {
        done({ reason: 'read_failed' });
        return;
      }
      const response = record(message.result);
      if (phase === 1) {
        send({ method: 'initialized', params: {} });
        phase = 2;
        send({ id: 2, method: 'account/read', params: { refreshToken: false } });
      } else if (phase === 2) {
        account = record(response?.account);
        if (response?.requiresOpenaiAuth === false) {
          done({
            value: { ...failure('unsupported_provider'), provider_label: 'Codex · 自定义渠道' },
          });
          return;
        }
        if (!account) {
          done({ value: failure('auth_required') });
          return;
        }
        if (!['chatgpt', 'chatgptAuthTokens'].includes(String(account.type))) {
          done({ value: failure('unsupported_auth') });
          return;
        }
        phase = 3;
        send({ id: 3, method: 'account/rateLimits/read', params: {} });
      } else {
        const windows = codexQuotaWindows(message.result);
        const credits = resetCredits(response);
        const key = account && codexQuotaAccountKey(account);
        done({
          value: {
            status: windows.length ? 'available' : 'unavailable',
            windows,
            ...(credits ? { reset_credits: credits } : {}),
            ...(key ? { account_key: key } : {}),
            ...(!windows.length ? { reason: 'not_reported' } : {}),
          },
        });
      }
    },
  });
  return result.reason
    ? failure(result.reason, result.reason === 'read_failed')
    : (result.value as DashboardQuota);
}

async function smallJson(file: string, max = 32768): Promise<unknown> {
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > max) return null;
    const bytes = Buffer.alloc(max + 1);
    const read = await handle.read(bytes, 0, bytes.length, 0);
    if (read.bytesRead > max) return null;
    return JSON.parse(bytes.subarray(0, read.bytesRead).toString('utf8'));
  } finally {
    await handle.close();
  }
}

function externalClaude(environment: NodeJS.ProcessEnv): boolean {
  if (
    ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'].some((key) =>
      /^(1|true)$/i.test(environment[key] ?? ''),
    )
  )
    return true;
  if (!environment.ANTHROPIC_BASE_URL) return false;
  try {
    const url = new URL(environment.ANTHROPIC_BASE_URL);
    return (
      url.origin !== 'https://api.anthropic.com' ||
      (url.pathname !== '/' && url.pathname !== '') ||
      !!url.search ||
      !!url.username ||
      !!url.password
    );
  } catch {
    return true;
  }
}

type ClaudeResult = {
  quota: DashboardQuota;
  source: NativeQuotaResult['source'];
  observed?: number;
  retry_after_ms?: number;
};
function resetDate(value: unknown): string | null {
  const date = new Date(typeof value === 'string' ? value : finite(value) ? value * 1000 : NaN);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** A scope's property order and absent optional fields do not create another allowance. */
function canonicalScope(value: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  if (Array.isArray(value)) {
    const entries = value.map(canonicalScope).filter(entry => entry !== undefined);
    return entries.length ? entries : undefined;
  }
  const fields = record(value);
  if (!fields) return value;
  const entries = Object.keys(fields).sort().flatMap(key => {
    if (key === 'display_name' && typeof fields.id === 'string' && fields.id) return [];
    const inner = canonicalScope(fields[key]);
    return inner === undefined ? [] : [[key, inner] as const];
  });
  return entries.length ? Object.fromEntries(entries) : undefined;
}

const PROXY_KEY_GROUPS: ReadonlyArray<readonly [string, string]> = [
  ['HTTPS_PROXY', 'https_proxy'],
  ['HTTP_PROXY', 'http_proxy'],
  ['ALL_PROXY', 'all_proxy'],
  ['NO_PROXY', 'no_proxy'],
];

function ownEnvSnapshot(source: NodeJS.ProcessEnv | undefined): Record<string, string | undefined> {
  const snapshot: Record<string, string | undefined> = Object.create(null);
  if (!source) return snapshot;
  for (const [key, value] of Object.entries(source)) snapshot[key] = value;
  return snapshot;
}

function validProxyEnvValue(key: string, value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048 || /[\r\n\0]/.test(trimmed)) return undefined;
  if (key === 'NO_PROXY' || key === 'no_proxy') return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (
      !['http:', 'https:', 'socks5:', 'socks5h:'].includes(parsed.protocol) ||
      !parsed.hostname
    )
      return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

function mergeClaudeProxyEnvironment(
  environment: NodeJS.ProcessEnv,
  configured: NodeJS.ProcessEnv | undefined,
  hostEnvironment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...environment };
  const layers = [
    ownEnvSnapshot(environment),
    ownEnvSnapshot(configured),
    ownEnvSnapshot(hostEnvironment),
  ];
  for (const [upper, lower] of PROXY_KEY_GROUPS) {
    delete merged[upper];
    delete merged[lower];
    for (const layer of layers) {
      const upperValue = validProxyEnvValue(upper, layer[upper]);
      const lowerValue = validProxyEnvValue(lower, layer[lower]);
      if (upperValue !== undefined || lowerValue !== undefined) {
        if (upperValue !== undefined) merged[upper] = upperValue;
        if (lowerValue !== undefined) merged[lower] = lowerValue;
        break;
      }
    }
  }
  return merged;
}

const cleanIdentityText = (value: unknown, max = 320): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || /[\x00-\x1f\x7f]/.test(trimmed)) return undefined;
  return trimmed;
};

/** Opaque SHA-256 account identity derived from Claude initialize account fields; never emits PII. */
export function claudeAccountKey(rawAccount: unknown): string | undefined {
  const account = record(rawAccount);
  if (!account) return undefined;
  const accountUuid = cleanIdentityText(account.accountUuid ?? account.account_uuid, 160);
  const organizationUuid = cleanIdentityText(
    account.organizationUuid ?? account.organization_uuid,
    160,
  );
  const email = cleanIdentityText(account.email, 320)?.toLowerCase();
  const organization = cleanIdentityText(account.organization, 320);
  const apiProvider = cleanIdentityText(account.apiProvider ?? account.api_provider, 80);
  if (!accountUuid && !organizationUuid && !email && !organization) return undefined;
  return (
    'claude:' +
    createHash('sha256')
      .update(
        JSON.stringify([
          accountUuid ?? null,
          organizationUuid ?? null,
          email ?? null,
          organization ?? null,
          apiProvider ?? null,
        ]),
      )
      .digest('hex')
  );
}

/** Map native Claude get_usage control errors into closed quota reasons without leaking raw error text. */
export function classifyClaudeUsageError(rawError: unknown): DashboardQuota | null {
  const text =
    typeof rawError === 'string'
      ? rawError
      : typeof record(rawError)?.message === 'string'
        ? String(record(rawError)?.message)
        : '';
  if (!text) return null;
  if (/429|rate[- ]?limit|too many requests/i.test(text)) {
    return failure('rate_limited', true);
  }
  if (/\b401\b|unauthenticated|not logged in/i.test(text)) {
    return failure('auth_required');
  }
  if (/\b403\b|permission|scope/i.test(text)) {
    return failure('permission_required');
  }
  if (/auth/i.test(text)) {
    return failure('auth_required');
  }
  return null;
}

/** Native Claude usage uses percentages; SDK rate_limit_event uses a different fractional field. */
export function projectClaudeQuota(raw: unknown, accountKey?: string): DashboardQuota {
  const data = record(raw);
  const windows: DashboardQuota['windows'] = [];
  const labels: Record<string, string> = {
    five_hour: '5小时额度',
    seven_day: '每周额度',
    seven_day_opus: 'Opus 每周额度',
    seven_day_sonnet: 'Sonnet 每周额度',
    seven_day_oauth_apps: 'OAuth 应用每周额度',
    seven_day_cowork: 'Cowork 每周额度',
    seven_day_overage_included: 'Fable 每周额度',
  };
  const scopes: Record<string, string> = {
    seven_day_opus: 'Opus',
    seven_day_sonnet: 'Sonnet',
    seven_day_oauth_apps: 'OAuth',
    seven_day_cowork: 'Cowork',
    seven_day_overage_included: 'Fable',
  };
  for (const id of [
    'five_hour',
    'seven_day',
    'seven_day_opus',
    'seven_day_sonnet',
    'seven_day_oauth_apps',
    'seven_day_cowork',
    'seven_day_overage_included',
  ]) {
    const entry = record(data?.[id]);
    if (!entry || !finite(entry.utilization) || entry.utilization < 0 || entry.utilization > 100)
      continue;
    windows.push({
      id: id === 'seven_day_overage_included' ? 'seven_day_fable' : id,
      label: labels[id],
      ...(scopes[id] ? { scope: scopes[id] } : {}),
      unit: 'percent',
      used_percent: entry.utilization,
      resets_at: resetDate(entry.resets_at),
      window_minutes: id === 'five_hour' ? 300 : 10080,
    });
  }
  // Current native versions also expose explicitly scoped windows. Preserve
  // their identities without emitting the source account or arbitrary fields.
  if (Array.isArray(data?.limits)) {
    for (const value of data.limits.slice(0, 20)) {
      const entry = record(value);
      if (
        !entry ||
        typeof entry.kind !== 'string' ||
        !/^[a-z][a-z0-9_]{0,49}$/i.test(entry.kind) ||
        !finite(entry.percent) ||
        entry.percent < 0 ||
        entry.percent > 100
      )
        continue;
      if (entry.scope !== null && entry.scope !== undefined && !record(entry.scope)) continue;
      const originalScope = record(entry.scope);
      const scope = record(canonicalScope(originalScope));
      const model = record(originalScope?.model);
      const label =
        typeof model?.display_name === 'string' && model.display_name.trim().length > 0 &&
        model.display_name.length <= 60 && !/[\x00-\x1f\x7f]/.test(model.display_name)
          ? model.display_name.trim()
          : undefined;
      const identity = createHash('sha256')
        .update(JSON.stringify(scope ?? {}))
        .digest('hex')
        .slice(0, 16);
      const reset = resetDate(entry.resets_at);
      const alias =
        entry.kind === 'session'
          ? 'five_hour'
          : entry.kind === 'weekly_all'
            ? 'seven_day'
            : entry.kind === 'weekly_scoped'
              ? claudeModelQuotaId(originalScope)
            : undefined;
      // Both native representations can be present in one response. A legacy
      // five_hour and an unscoped session are the same bucket even when one
      // omits the reset or the two projections were sampled at different times.
      const id = alias && (alias === 'seven_day_fable' || !scope) ? alias : `limit:${entry.kind}:${identity}`;
      const previous = windows.findIndex(window => window.id === id);
      const scopeLabel = scope ? label ?? '专项' : undefined;
      const projected: DashboardQuota['windows'][number] = {
        id,
        ...(scope && label ? { scope: label } : {}),
        label:
          entry.kind === 'session'
            ? `${scopeLabel ? scopeLabel + ' · ' : ''}5小时额度`
            : entry.kind === 'weekly_all'
              ? `${scopeLabel ? scopeLabel + ' · ' : ''}每周额度`
              : entry.kind === 'weekly_scoped'
                ? `${label ?? '专项'} · 每周额度`
                : (label ?? entry.kind),
        unit: 'percent',
        used_percent: entry.percent,
        resets_at: reset ?? (previous >= 0 ? windows[previous].resets_at : null),
        ...(['session', 'weekly_all', 'weekly_scoped'].includes(entry.kind)
          ? { window_minutes: entry.kind === 'session' ? 300 : 10080 }
          : {}),
      };
      // Prefer the structured representation. Preserve separate explicitly
      // scoped buckets, not merely every row with a different reset or value.
      if (previous >= 0) windows[previous] = projected;
      else if (windows.length < 20) windows.push(projected);
    }
  }
  // SDK get_usage control replies carry per-model weekly buckets in model_scoped[].
  if (Array.isArray(data?.model_scoped)) {
    for (const item of data.model_scoped.slice(0, 20)) {
      const entry = record(item);
      const label =
        typeof entry?.display_name === 'string' &&
        entry.display_name.trim().length > 0 &&
        entry.display_name.length <= 60 &&
        !/[\x00-\x1f\x7f]/.test(entry.display_name)
          ? entry.display_name.trim()
          : undefined;
      if (!label || !finite(entry?.utilization) || entry.utilization < 0 || entry.utilization > 100)
        continue;
      const originalScope = { model: { display_name: label } };
      const scope = record(canonicalScope(originalScope));
      const alias = claudeModelQuotaId(originalScope);
      const identity = createHash('sha256')
        .update(JSON.stringify(scope ?? {}))
        .digest('hex')
        .slice(0, 16);
      const id = alias ?? `limit:weekly_scoped:${identity}`;
      const previous = windows.findIndex((window) => window.id === id);
      const reset = resetDate(entry.resets_at);
      const projected: DashboardQuota['windows'][number] = {
        id,
        scope: label,
        label: `${label} · 每周额度`,
        unit: 'percent',
        used_percent: entry.utilization,
        resets_at: reset ?? (previous >= 0 ? windows[previous].resets_at : null),
        window_minutes: 10080,
      };
      if (previous >= 0) windows[previous] = projected;
      else if (windows.length < 20) windows.push(projected);
    }
  }
  const extra = projectClaudeSpend(data?.spend) ?? projectClaudeExtraUsage(data?.extra_usage);
  if (extra) {
    // Keep the billing meter visible even when a response has many model rows.
    // The dashboard transport is bounded to twenty windows.
    if (windows.length >= 20) windows.pop();
    windows.push(extra);
  }
  const validAccountKey =
    typeof accountKey === 'string' && /^[a-z0-9:_-]{1,160}$/i.test(accountKey)
      ? accountKey
      : undefined;
  return windows.length
    ? normalizeClaudeQuota({
        status: 'available',
        provider_label: 'Claude',
        windows,
        ...(validAccountKey ? { account_key: validAccountKey } : {}),
      })
    : {
        ...failure('not_reported'),
        ...(validAccountKey ? { account_key: validAccountKey } : {}),
      };
}

type SpendMoney = {
  amountMinor: number;
  currency?: string;
  exponent: number;
  major: number;
};

function parseSpendMoney(raw: unknown): SpendMoney | null | undefined {
  if (raw === null) return null;
  const item = record(raw);
  if (!item) return undefined;
  if (item.amount_minor === null) return null;
  if (
    !finite(item.amount_minor) ||
    item.amount_minor < 0 ||
    item.amount_minor > Number.MAX_SAFE_INTEGER
  )
    return undefined;
  const exponent =
    finite(item.exponent) && Number.isInteger(item.exponent) && item.exponent >= 0 && item.exponent <= 6
      ? item.exponent
      : undefined;
  if (exponent === undefined) return undefined;
  let currency: string | undefined;
  if (item.currency !== undefined && item.currency !== null) {
    if (typeof item.currency !== 'string' || !/^[a-z]{3}$/i.test(item.currency)) return undefined;
    currency = item.currency.toUpperCase();
  }
  const scale = 10 ** exponent;
  return {
    amountMinor: item.amount_minor,
    ...(currency ? { currency } : {}),
    exponent,
    major: item.amount_minor / scale,
  };
}

/** Structured Anthropic spend object with explicit minor-unit exponent and currency. */
function projectClaudeSpend(value: unknown): DashboardQuota['windows'][number] | undefined {
  const entry = record(value);
  if (!entry) return;
  const enabled = typeof entry.enabled === 'boolean' ? entry.enabled : undefined;
  const usedParsed = parseSpendMoney(entry.used);
  const limitParsed = parseSpendMoney(entry.limit);
  const used = usedParsed && usedParsed !== null ? usedParsed : undefined;
  const limit = limitParsed && limitParsed !== null ? limitParsed : undefined;
  if (used?.currency && limit?.currency && used.currency !== limit.currency) return;
  const currency = used?.currency ?? limit?.currency;
  const money = currency === 'USD' || currency === 'CNY';
  const computedPercent =
    used && limit && limit.major > 0 ? Math.min(100, (used.major / limit.major) * 100) : undefined;
  const explicitPercent =
    finite(entry.utilization) && entry.utilization >= 0 && entry.utilization <= 100
      ? entry.utilization
      : finite(entry.percent) && entry.percent >= 0 && entry.percent <= 100
        ? entry.percent
        : undefined;
  const percent = computedPercent ?? explicitPercent;
  if (percent === undefined && !(money && used !== undefined) && enabled !== false) return;
  const remainingMajor =
    used && limit
      ? used.exponent === limit.exponent
        ? Math.max(0, limit.amountMinor - used.amountMinor) / 10 ** used.exponent
        : Math.max(0, limit.major - used.major)
      : undefined;
  const resetsAt = resetDate(entry.resets_at);
  return {
    id: 'extra_usage',
    label: '额外付费用量' + (!money && currency ? `（${currency}）` : ''),
    unit: money ? currency : 'percent',
    calendar_period: 'month',
    ...(money
      ? {
          used: used !== undefined ? used.major : usedParsed === null ? null : undefined,
          limit: limit !== undefined ? limit.major : limitParsed === null ? null : undefined,
          remaining:
            remainingMajor !== undefined
              ? remainingMajor
              : limitParsed === null || usedParsed === null
                ? null
                : undefined,
        }
      : {}),
    ...(percent !== undefined ? { used_percent: percent } : {}),
    ...(resetsAt ? { resets_at: resetsAt } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(enabled === true && used !== undefined && limit !== undefined
      ? { limited: used.major >= limit.major }
      : {}),
  };
}

/** Usage credits are monthly spend, not another model allowance. The SDK
 * reports minor currency units; do not invent dollars when currency is absent. */
function projectClaudeExtraUsage(value: unknown): DashboardQuota['windows'][number] | undefined {
  const entry = record(value);
  if (!entry) return;
  const amount = (value: unknown): value is number => finite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
  const spent = amount(entry.used_credits) ? entry.used_credits : undefined;
  const cap = amount(entry.monthly_limit) ? entry.monthly_limit : undefined;
  const currency = typeof entry.currency === 'string' && /^[a-z]{3}$/i.test(entry.currency)
    ? entry.currency.toUpperCase() : undefined;
  const money = currency === 'USD' || currency === 'CNY';
  const percent = finite(entry.utilization) && entry.utilization >= 0 && entry.utilization <= 100
    ? entry.utilization : cap !== undefined && cap > 0 && spent !== undefined ? Math.min(100, spent / cap * 100) : undefined;
  const enabled = typeof entry.is_enabled === 'boolean' ? entry.is_enabled : undefined;
  if (percent === undefined && !(money && spent !== undefined) && enabled !== false) return;
  return {
    id: 'extra_usage', label: '额外付费用量' + (!money && currency ? `（${currency}）` : ''),
    unit: money ? currency : 'percent', calendar_period: 'month',
    ...(money ? { used: spent !== undefined ? spent / 100 : entry.used_credits === null ? null : undefined,
      limit: cap !== undefined ? cap / 100 : entry.monthly_limit === null ? null : undefined,
      remaining: cap !== undefined && spent !== undefined ? Math.max(0, cap - spent) / 100
        : entry.monthly_limit === null || entry.used_credits === null ? null : undefined } : {}),
    ...(percent !== undefined ? { used_percent: percent } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(enabled === true && cap !== undefined && spent !== undefined ? { limited: spent >= cap } : {}),
  };
}

/**
 * Ask the native Claude CLI for plan rate limits via its read-only control protocol.
 * No model turn or transcript scan is run; the CLI handles native keyrings and OAuth token refresh.
 */
async function claudeCliUsage(
  input: Input,
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<ClaudeResult | null> {
  const initId = 'crossnode-quota-init';
  const usageId = 'crossnode-quota-usage';
  const args = [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--no-session-persistence',
    '--tools',
    '',
    '--strict-mcp-config',
    '--setting-sources',
    '',
  ];
  let initAccount: RecordValue | undefined;
  let accountKey: string | undefined;
  const effectiveEnvironment = await mergeClaudeSettingsSafeEnvFromDisk(environment);
  const result = await runReader(input, args, effectiveEnvironment, signal, {
    initial: {
      type: 'control_request',
      request_id: initId,
      request: { subtype: 'initialize', hooks: {} },
    },
    receive(message, send, done) {
      if (message.type === 'control_request' && typeof message.request_id === 'string') {
        send({
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: message.request_id,
            error: 'Quota reads cannot execute native requests.',
          },
        });
        return;
      }
      if (message.type !== 'control_response') return;
      const response = record(message.response);
      if (!response) return;
      if (response.request_id === initId) {
        if (response.subtype !== 'success') {
          const classified = classifyClaudeUsageError(response.error);
          if (classified) {
            done({ value: { earlyQuota: classified, earlySource: 'claude_cli_usage' } });
            return;
          }
          done({ reason: 'read_failed' });
          return;
        }
        initAccount = record(record(response.response)?.account);
        const initApiProvider =
          typeof initAccount?.apiProvider === 'string' ? initAccount.apiProvider : undefined;
        const externalInitProvider =
          initApiProvider !== undefined && !['firstParty', 'anthropic'].includes(initApiProvider);
        if (externalInitProvider) {
          done({ value: { earlyQuota: failure('unsupported_provider'), earlySource: 'unavailable' } });
          return;
        }
        if (initAccount?.tokenSource === 'none') {
          done({ value: { earlyQuota: failure('auth_required'), earlySource: 'unavailable' } });
          return;
        }
        accountKey = claudeAccountKey(initAccount);
        send({
          type: 'control_request',
          request_id: usageId,
          request: { subtype: 'get_usage', skip_behaviors: true },
        });
        return;
      }
      if (response.request_id === usageId) {
        if (response.subtype !== 'success') {
          const classified = classifyClaudeUsageError(response.error);
          if (classified) {
            done({ value: { earlyQuota: classified, earlySource: 'claude_cli_usage' } });
            return;
          }
          done({ reason: 'read_failed' });
          return;
        }
        done({ value: { usage: response.response } });
      }
    },
  });
  const wrapped = record(result.value);
  if (wrapped?.earlyQuota) {
    const early = wrapped.earlyQuota as DashboardQuota;
    const earlySource =
      wrapped.earlySource === 'claude_cli_usage' ? 'claude_cli_usage' : 'unavailable';
    return {
      quota: accountKey && !early.account_key ? { ...early, account_key: accountKey } : early,
      source: earlySource,
    };
  }
  const payload = record(wrapped?.usage);
  if (!payload) return null;
  if (payload.rate_limits_available === false) {
    return {
      quota: {
        ...failure(initAccount?.tokenSource === 'none' ? 'auth_required' : 'unsupported_auth'),
        ...(accountKey ? { account_key: accountKey } : {}),
      },
      source: 'claude_cli_usage',
    };
  }
  const rateLimits = record(payload.rate_limits);
  if (!rateLimits) return null;
  const usageInput =
    rateLimits.spend === undefined && record(payload.spend)
      ? { ...rateLimits, spend: payload.spend }
      : rateLimits;
  const projected = projectClaudeQuota(usageInput, accountKey);
  if (projected.status !== 'available' || !projected.windows.length) return null;
  return { quota: projected, source: 'claude_cli_usage' };
}

async function claudeQuota(
  input: Input,
  environment: NodeJS.ProcessEnv,
  hostEnvironment: NodeJS.ProcessEnv,
  signal: AbortSignal,
  now: number,
): Promise<ClaudeResult> {
  if (externalClaude(environment))
    return { quota: failure('unsupported_provider'), source: 'unavailable' };
  const home = executionHome(environment).directory;
  const selected = environment.CLAUDE_CONFIG_DIR ?? path.join(home, '.claude');
  let settings: RecordValue | undefined;
  try {
    settings = record(await smallJson(path.join(selected, 'settings.json')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      return { quota: failure('read_failed', true), source: 'unavailable' };
  }
  const configured = record(settings?.env) as NodeJS.ProcessEnv | undefined;
  if (configured && externalClaude(configured))
    return { quota: failure('unsupported_provider'), source: 'unavailable' };
  if (
    settings?.apiKeyHelper ||
    environment.ANTHROPIC_API_KEY ||
    environment.ANTHROPIC_AUTH_TOKEN ||
    configured?.ANTHROPIC_API_KEY ||
    configured?.ANTHROPIC_AUTH_TOKEN
  )
    return { quota: failure('unsupported_auth'), source: 'unavailable' };
  if (
    configured?.CLAUDE_CODE_OAUTH_TOKEN &&
    configured.CLAUDE_CODE_OAUTH_TOKEN !== environment.CLAUDE_CODE_OAUTH_TOKEN
  )
    return { quota: failure('unsupported_auth'), source: 'unavailable' };
  const cliEnv = mergeClaudeProxyEnvironment(environment, configured, hostEnvironment);
  const nativeUsage = await claudeCliUsage(input, cliEnv, signal);
  if (nativeUsage) return nativeUsage;
  if (signal.aborted) return { quota: failure('read_failed', true), source: 'unavailable' };
  // Legacy statusline caches have no account identity. Consult native auth only
  // when CLI get_usage did not return a definitive answer.
  const status = await runReader(input, ['auth', 'status'], environment, signal);
  if (status.reason) return { quota: failure(status.reason, true), source: 'unavailable' };
  const auth = record(status.value);
  if (auth?.loggedIn === false || auth?.authMethod === 'none')
    return { quota: failure('auth_required'), source: 'unavailable' };
  if (!['claude.ai', 'oauth_token'].includes(String(auth?.authMethod)))
    return { quota: failure('unsupported_auth'), source: 'unavailable' };
  if (
    typeof auth?.apiProvider === 'string' &&
    !['firstParty', 'anthropic'].includes(auth.apiProvider)
  )
    return { quota: failure('unsupported_provider'), source: 'unavailable' };
  const reported = typeof auth?.configDirectory === 'string' ? auth.configDirectory : selected;
  if (path.resolve(reported) !== path.resolve(selected))
    return { quota: failure('read_failed', true), source: 'unavailable' };
  // Remote Console's legacy cache has no account/config identity. Limit fallback
  // to its actual default configuration and never install/change statusLine.
  if (
    auth?.authMethod === 'claude.ai' &&
    !environment.CLAUDE_CODE_OAUTH_TOKEN &&
    !configured?.CLAUDE_CODE_OAUTH_TOKEN &&
    path.resolve(selected) === path.resolve(home, '.claude')
  ) {
    try {
      const cache = record(
        await smallJson(path.join(home, '.local/share/remote-console/claude-quota.json'), 8192),
      );
      const observed = finite(cache?.observedAt) ? cache.observedAt * 1000 : NaN;
      const credentialStat = await fs
        .stat(path.join(selected, '.credentials.json'))
        .catch(() => null);
      if (
        cache?.version === 1 &&
        Number.isFinite(observed) &&
        observed <= now + 60000 &&
        now - observed <= 300000 &&
        (!credentialStat || credentialStat.mtimeMs <= observed)
      ) {
        const limits = record(cache.rate_limits);
        const windows: DashboardQuota['windows'] = [];
        for (const id of ['five_hour', 'seven_day']) {
          const entry = record(limits?.[id]);
          if (
            !entry ||
            !finite(entry.used_percentage) ||
            entry.used_percentage < 0 ||
            entry.used_percentage > 100 ||
            !finite(entry.resets_at)
          )
            continue;
          const reset = new Date(entry.resets_at * 1000);
          if (!Number.isFinite(reset.getTime()) || reset.getTime() <= now) continue;
          windows.push({
            id,
            unit: 'percent',
            used_percent: entry.used_percentage,
            resets_at: reset.toISOString(),
            window_minutes: id === 'five_hour' ? 300 : 10080,
          });
        }
        if (windows.length)
          return {
            quota: {
              status: 'available',
              windows,
            },
            source: 'claude_statusline_cache',
            observed,
          };
      }
    } catch {
      /* Missing or unverifiable cached observations are not zero usage. */
    }
  }
  return { quota: failure('not_reported'), source: 'unavailable' };
}

/** No prompt, thread, login or token-refresh command is ever sent. */
export async function readNativeQuota(
  input: NativeQuotaInput,
  signal?: AbortSignal,
  dependencies: Dependencies = {},
): Promise<NativeQuotaResult> {
  const parsed = nativeQuotaInputSchema.parse(input);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), parsed.timeout_ms);
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const now = dependencies.now ?? Date.now;
  const build = (
    quota: DashboardQuota,
    source: NativeQuotaResult['source'],
    observed = now(),
  ): NativeQuotaResult => ({
    update: dashboardUpdateSchema.parse({
      version: 1,
      provider: parsed.provider,
      observed_at: new Date(observed).toISOString(),
      quota: { provider_label: parsed.provider === 'codex' ? 'Codex' : 'Claude', ...quota },
    }),
    source,
    model_called: false,
  });
  try {
    const hostEnvironment = dependencies.environment ?? process.env;
    const environment = parsed.runtime
      ? await nativeAgentEnvironment(parsed.provider, parsed.runtime, hostEnvironment)
      : agentEnvironment([], hostEnvironment);
    if (combined.aborted) return build(failure('read_failed', true), 'unavailable');
    if (parsed.provider === 'codex')
      return build(await codexQuota(parsed, environment, combined), 'codex_app_server');
    const result = await claudeQuota(parsed, environment, hostEnvironment, combined, now());
    return {
      ...build(result.quota, result.source, result.observed),
      ...(result.retry_after_ms ? { retry_after_ms: result.retry_after_ms } : {}),
    };
  } catch {
    return build(failure('read_failed', true), 'unavailable');
  } finally {
    clearTimeout(timer);
  }
}
