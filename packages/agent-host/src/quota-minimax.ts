import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DashboardQuota } from '../../contracts/src/dashboard.ts';
import { unavailableQuota, type QuotaReaderResult } from './quota-reader-contract.ts';

export type MiniMaxPlanSite = 'cn' | 'io';
type Plan = { site: MiniMaxPlanSite; key: string };
export type MiniMaxPlanStatus =
  | { configured: false; source: 'none' }
  | { configured: true; source: 'env' | 'file'; site: MiniMaxPlanSite; masked: string };

export function minimaxPlanFilePath(homeDir = os.homedir()): string {
  return path.join(homeDir, '.crossnode', 'minimax-quota.json');
}

function validPlan(value: unknown): value is Plan {
  return record(value) && (value.site === 'cn' || value.site === 'io') &&
    typeof value.key === 'string' && !!value.key.trim() && !/[\r\n]/.test(value.key);
}

function planFile(filePath: string) {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error('Expected a regular M Plan file, not a symlink or directory.');
  return stat;
}

// Keep subscription keys separate from mcode credentials and never try a key on the other site.
function resolvePlan(env?: NodeJS.ProcessEnv, filePath?: string) {
  const vars = env ?? process.env;
  const domestic = vars.CROSSNODE_MINIMAX_CN_QUOTA_KEY?.trim();
  const global = vars.CROSSNODE_MINIMAX_QUOTA_KEY?.trim();
  if (domestic) return { source: 'env', plan: { site: 'cn', key: domestic } } as const;
  if (global) return { source: 'env', plan: { site: 'io', key: global } } as const;
  if (env !== undefined && filePath === undefined) return;
  try {
    const file = filePath ?? minimaxPlanFilePath();
    const stat = planFile(file);
    if (!stat || stat.size > 4096) return;
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (validPlan(value)) return { source: 'file', plan: { site: value.site, key: value.key.trim() } } as const;
  } catch { /* Missing or invalid local settings leave quota unconfigured. */ }
}

export function minimaxPlan(env?: NodeJS.ProcessEnv, filePath?: string): Plan | undefined {
  return resolvePlan(env, filePath)?.plan;
}

export function readMinimaxPlanStatus(env?: NodeJS.ProcessEnv, filePath?: string): MiniMaxPlanStatus {
  const resolved = resolvePlan(env, filePath);
  if (!resolved) return { configured: false, source: 'none' };
  const { source, plan: { site, key } } = resolved;
  const masked = key.length > 8 ? key.slice(0, 4) + '…' + key.slice(-4) : '••••';
  return { configured: true, source, site, masked };
}

export function writeMinimaxPlanKey(site: MiniMaxPlanSite, key: string, filePath = minimaxPlanFilePath()) {
  if (!validPlan({ site, key })) throw new Error('Invalid M Plan region or key.');
  const data = JSON.stringify({ site, key: key.trim() });
  if (Buffer.byteLength(data) > 4096) throw new Error('M Plan key is too long.');
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  planFile(filePath);
  const temp = filePath + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, data, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, filePath);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

export function clearMinimaxPlanKey(filePath = minimaxPlanFilePath()) {
  if (planFile(filePath)) fs.unlinkSync(filePath);
}

export function minimaxPlanIdentity(plan: Plan | undefined): string {
  return plan ? createHash('sha256').update(plan.site + '\0' + plan.key).digest('hex') : 'unconfigured';
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function percent(value: unknown): number | undefined {
  const n = typeof value === 'string' && /^\d+(?:\.\d+)?%?$/.test(value)
    ? Number(value.replace('%', '')) : value;
  return typeof n === 'number' && n >= 0 && n <= 100 ? n : undefined;
}

// https://platform.minimax.cn/docs/m-plan/usage-rules#api-query
export function parseMiniMaxWindows(value: unknown, now = Date.now()): DashboardQuota['windows'] {
  if (!record(value) || !Array.isArray(value.model_remains)) return [];
  const rows = value.model_remains.filter(record);
  const row = rows.find(item => item.model_name === 'general') ?? rows[0];
  if (!row) return [];
  const windows: DashboardQuota['windows'] = [];
  for (const [period, prefix, minutes] of [['interval', '', 300], ['weekly', 'weekly_', 10080]] as const) {
    const state = row['current_' + period + '_status'];
    if (state === 3) continue; // This plan has no such limit.
    const used = state === 2 ? 100 : percent(row['current_' + period + '_used_percent']);
    if (used === undefined) continue;
    const end = row[prefix + 'end_time'];
    const left = row[prefix + 'remains_time'];
    const reset = typeof end === 'number' && end > 0 ? end
      : typeof left === 'number' && left > 0 ? now + left : 0;
    windows.push({
      id: period === 'weekly' ? 'weekly' : 'five_hour',
      unit: 'percent', window_minutes: minutes, used_percent: used, remaining: 100 - used,
      resets_at: reset > 0 && Number.isFinite(new Date(reset).getTime()) ? new Date(reset).toISOString() : null,
      ...(state === 2 ? { limited: true } : {}),
    });
  }
  return windows;
}

export async function readMiniMaxQuota(
  signal?: AbortSignal,
  plan = minimaxPlan(),
  fetcher: typeof fetch = fetch,
): Promise<QuotaReaderResult> {
  const unavailable = (reason: NonNullable<DashboardQuota['reason']>) => unavailableQuota('minimax', reason);
  // With no separate plan configured the native mcode source still exposes no quota.
  if (!plan) return unavailable('unsupported_provider');
  const account_key = minimaxPlanIdentity(plan);
  const failed = (reason: NonNullable<DashboardQuota['reason']>) => {
    const result = unavailable(reason);
    result.update.quota.account_key = account_key;
    return result;
  };
  const deadline = AbortSignal.timeout(6000);
  const request = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    request.throwIfAborted();
    const endpoint = plan.site === 'cn'
      ? 'https://api.minimax.cn/backend/account/token_plan/remains_percent'
      : 'https://api.minimax.io/backend/account/token_plan/remains_percent';
    const response = await fetcher(endpoint, {
      method: 'GET', redirect: 'error', signal: request,
      headers: { Authorization: 'Bearer ' + plan.key, Accept: 'application/json' },
    });
    if (!response.ok) {
      await response.body?.cancel();
      return failed(response.status === 429 ? 'rate_limited' : response.status === 401 ? 'auth_required'
        : response.status === 403 ? 'permission_required' : 'read_failed');
    }
    if (!response.body) return failed('read_failed');
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > 32768) return failed('read_failed');
      chunks.push(chunk);
    }
    request.throwIfAborted();
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!record(value) || !record(value.base_resp)) return failed('read_failed');
    const code = value.base_resp.status_code;
    if (code !== 0) return failed(code === 1016 || code === 1004 ? 'auth_required'
      : code === 1003 ? 'permission_required' : 'read_failed');
    const windows = parseMiniMaxWindows(value);
    if (!windows.length) return failed('read_failed');
    return {
      update: { version: 1, provider: 'minimax', observed_at: new Date().toISOString(),
        quota: { status: 'available', provider_label: 'M Plan', account_key, windows } },
      source: 'minimax_plan', model_called: false,
    };
  } catch {
    return failed('read_failed');
  }
}
