import path from 'node:path';
import { z } from 'zod';
import { minimaxDataDirectory, readPreferredRegion, readSafeJson } from './minimax-account.ts';
import { quotaReaderResultSchema, unavailableQuota, type QuotaReaderResult } from './quota-reader-contract.ts';

type Options = {
  config?: Parameters<typeof minimaxDataDirectory>[0];
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  fetch?: typeof fetch;
};
const object = z.record(z.string(), z.unknown());
const numeric = (v: unknown) => {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined;
};
const millis = (n: number) => n < 1e11 ? n * 1000 : n;

async function credential(options: Options) {
  const env = options.env ?? process.env;
  const dir = minimaxDataDirectory(options.config, env);
  const region = env.MAVIS_REGION ?? await readPreferredRegion(dir);
  const key = env.MCODE_PROVIDER_API_KEY?.trim() || env.MINIMAX_API_KEY?.trim();
  if (key || env.MINIMAX_CN_API_KEY?.trim()) return {
    secret: key || env.MINIMAX_CN_API_KEY!.trim(), cn: !key || region === 'cn', oauth: false,
  };
  for (const lane of region === 'en' ? ['en', 'cn'] : ['cn', 'en']) {
    const root = path.join(dir, 'auth', 'prod', lane, 'mcode-public');
    const state = object.safeParse(await readSafeJson(path.join(root, 'auth-state.json'))).data;
    if (state?.status === 'anonymous' || state?.status === 'logging_out') continue;
    const auth = object.safeParse(await readSafeJson(path.join(root, 'auth.json'))).data;
    if (auth?.schemaVersion !== 1) continue;
    for (const item of Object.values(object.safeParse(auth.records).data ?? {})) {
      const row = object.safeParse(item).data;
      if (!row || typeof row.accessToken !== 'string' || !row.accessToken.trim()) continue;
      const expires = numeric(row.expiresAt ?? row.expiresAtMs);
      if (expires !== undefined && millis(expires) <= Date.now()) continue;
      return { secret: row.accessToken.trim(), cn: lane === 'cn', oauth: true };
    }
  }
}

function windowsFrom(body: unknown) {
  const root = object.parse(body);
  const data = object.safeParse(root.data).data ?? root;
  const base = object.safeParse(data.base_resp ?? root.base_resp).data;
  const windows: QuotaReaderResult['update']['quota']['windows'] = [];
  if (base?.status_code !== undefined && numeric(base.status_code) !== 0) return windows;
  for (const row of z.array(object).parse(data.model_remains)) {
    const model = row.model_name;
    if (typeof model !== 'string' || !/^[\w .()+-]{1,60}$/.test(model)) continue;
    for (const weekly of [false, true]) {
      const prefix = weekly ? 'current_weekly_' : 'current_interval_';
      const field = (suffix: string) => {
        const value = row[prefix + suffix];
        return numeric(suffix.endsWith('_percent') && typeof value === 'string'
          ? value.trim().replace(/%$/, '') : value);
      };
      const limit = field('total_count');
      const remaining = field('remains_count') ?? field('usage_count'); // The plan endpoint reports unused requests here.
      const counted = limit && remaining !== undefined && remaining <= limit;
      const left = field('remaining_percent');
      const spent = field('used_percent');
      const used = left !== undefined ? 100 - left : spent !== undefined
        ? spent * 100 / (field('total_percent') || 100)
        : counted ? 100 * (limit! - remaining!) / limit! : undefined;
      if (used === undefined || used < 0 || used > 100 || (!counted && field('status') === 3 && !used)) continue;
      const minutes = weekly ? 10080 : 300;
      const end = numeric(row[weekly ? 'weekly_end_time' : 'end_time']);
      const duration = numeric(row[weekly ? 'weekly_remains_time' : 'remains_time']);
      const reset = end && millis(end) > Date.now() ? millis(end)
        : duration ? Date.now() + duration * (duration > minutes * 60 ? 1 : 1000) : null;
      windows.push({
        id: prefix + windows.length, scope: model, label: weekly ? 'Weekly' : '5 hours',
        used_percent: used, window_minutes: minutes,
        ...(counted ? { unit: 'requests' as const, remaining, limit } : { unit: 'percent' as const }),
        resets_at: reset ? new Date(reset).toISOString() : null,
      });
      if (windows.length === 20) return windows;
    }
  }
  return windows;
}

export async function readMinimaxQuota(options: Options = {}): Promise<QuotaReaderResult> {
  const timeout = AbortSignal.timeout(5000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  try {
    signal.throwIfAborted();
    const auth = await credential(options);
    if (!auth) return unavailableQuota('minimax', 'auth_required');
    const api = auth.cn ? 'https://api.minimaxi.com' : 'https://api.minimax.io';
    const web = auth.cn ? 'https://www.minimax.cn' : 'https://www.minimax.io';
    const endpoints = auth.oauth ? [api + '/backend/account/token_plan/remains_percent']
      : [web + '/v1/token_plan/remains', api + '/v1/api/openplatform/coding_plan/remains'];
    for (const url of endpoints) {
      signal.throwIfAborted();
      const response = await (options.fetch ?? fetch)(url, {
        method: 'GET', redirect: 'error', signal, headers: { Authorization: 'Bearer ' + auth.secret },
      });
      if (response.status === 401 || response.status === 403) return unavailableQuota('minimax', 'auth_required');
      if (!response.ok) continue;
      const windows = windowsFrom(await response.json());
      if (windows.length) return quotaReaderResultSchema.parse({
        update: { version: 1, provider: 'minimax', observed_at: new Date().toISOString(),
          quota: { status: 'available', windows } },
        model_called: false, source: 'minimax_coding_plan',
      });
    }
  } catch { /* Do not expose credentials, response bodies or transport diagnostics. */ }
  return unavailableQuota('minimax', 'not_reported');
}
