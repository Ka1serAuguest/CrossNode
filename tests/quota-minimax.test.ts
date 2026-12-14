import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { procedures } from '../packages/coordinator/src/contracts.ts';
import {
  clearMinimaxPlanKey, minimaxPlan, minimaxPlanFilePath, minimaxPlanIdentity, parseMiniMaxWindows,
  readMiniMaxQuota, readMinimaxPlanStatus, writeMinimaxPlanKey,
} from '../packages/agent-host/src/quota-minimax.ts';
import { quotaReaderResultSchema } from '../packages/agent-host/src/quota-reader-contract.ts';
import { dshQuotaTarget, parseCommandCodeQuota } from '../packages/agent-host/src/quota-dsh.ts';
import { minimaxWeeklyFirst, quotaCompactSegments, quotaDisplayViews } from '../packages/workbench/src/lib-quota-presentation.ts';
import { shouldShowQuotaSection } from '../packages/workbench/src/lib-dashboard-reading.ts';
import { agentEnvironment } from '../packages/agent-host/src/runtime-settings.ts';

test('local M Plan settings update immediately, mask keys, prefer environment and clear cleanly', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'minimax-plan-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = minimaxPlanFilePath(home);
  assert.equal(file, path.join(home, '.crossnode', 'minimax-quota.json'));
  const env = { CROSSNODE_MINIMAX_QUOTA_KEY: 'global', CROSSNODE_MINIMAX_CN_QUOTA_KEY: 'china' };
  const key = 'sk-cn-private-7890';
  writeMinimaxPlanKey('cn', key, file);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(minimaxPlan({}, file), { site: 'cn', key });
  assert.deepEqual(readMinimaxPlanStatus({}, file), { configured: true, source: 'file', site: 'cn', masked: 'sk-c…7890' });
  assert.deepEqual(minimaxPlan(env, file), { site: 'cn', key: 'china' });
  assert.deepEqual(readMinimaxPlanStatus({ CROSSNODE_MINIMAX_QUOTA_KEY: 'global' }, file),
    { configured: true, source: 'env', site: 'io', masked: '••••' });
  writeMinimaxPlanKey('io', 'replacement', file);
  assert.deepEqual(minimaxPlan({}, file), { site: 'io', key: 'replacement' });
  for (const invalid of ['', '  ', 'key\nvalue', 'a'.repeat(4096)]) {
    assert.throws(() => writeMinimaxPlanKey('cn', invalid, file));
    assert.equal(minimaxPlan({}, file)?.key, 'replacement');
  }
  clearMinimaxPlanKey(file);
  clearMinimaxPlanKey(file);
  assert.deepEqual(readMinimaxPlanStatus({}, file), { configured: false, source: 'none' });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), []);
});

test('local M Plan rejects invalid files and refuses to read, overwrite or clear a symlink', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'minimax-link-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, 'plan.json');
  for (const value of [{ site: 'other', key: 'key' }, { site: 'io', key: 'x\r' },
    { site: 'cn', key: ' ' }, { site: 'cn', key: 'a'.repeat(4096) }]) {
    fs.writeFileSync(file, JSON.stringify(value));
    assert.equal(minimaxPlan({}, file), undefined);
  }
  writeMinimaxPlanKey('cn', 'original', file);
  const link = path.join(home, 'link.json');
  fs.symlinkSync(file, link, 'file');
  assert.equal(minimaxPlan({}, link), undefined);
  assert.throws(() => writeMinimaxPlanKey('io', 'replacement', link), /symlink/);
  assert.throws(() => clearMinimaxPlanKey(link), /symlink/);
  assert.equal(minimaxPlan({}, file)?.key, 'original');
});

test('M Plan RPC requires a site for saves and permits clearing without a site', () => {
  const schema = procedures['system.minimax_plan_quota.set'];
  assert.equal(schema.safeParse({ key: 'private' }).success, false);
  assert.equal(schema.safeParse({ site: 'io', key: 'private' }).success, true);
  assert.equal(schema.safeParse({ key: null }).success, true);
  assert.equal(schema.safeParse({ site: 'cn', key: 'a\nb' }).success, false);
});

const now = Date.parse('2026-12-12T08:00:00Z');
const general = {
  model_name: 'general', current_interval_status: 1, current_interval_used_percent: '8%',
  end_time: now + 1500000, current_weekly_status: 1, current_weekly_used_percent: '19%',
  weekly_remains_time: 540000000,
};
const mock = { model_remains: [general], base_resp: { status_code: 0 } };

test('M Plan uses only the separate key on the selected site and never starts mcode', async () => {
  assert.equal(minimaxPlan({ MINIMAX_API_KEY: 'unrelated' }), undefined);
  for (const site of ['cn', 'io'] as const) {
    const name = site === 'cn' ? 'CROSSNODE_MINIMAX_CN_QUOTA_KEY' : 'CROSSNODE_MINIMAX_QUOTA_KEY';
    const env = { [name]: 'private-subscription' };
    assert.equal(agentEnvironment([], env)[name], undefined);
    const plan = minimaxPlan(env)!;
    assert.notEqual(minimaxPlanIdentity(plan), minimaxPlanIdentity({site, key: 'another'}));
    const result = await readMiniMaxQuota(undefined, plan, async (url, options) => {
      assert.equal(url, 'https://api.minimax.' + site + '/backend/account/token_plan/remains_percent');
      assert.equal(options?.redirect, 'error');
      assert.equal(new Headers(options?.headers).get('Authorization'), 'Bearer private-subscription');
      return Response.json(mock);
    });
    assert.equal(result.model_called, false);
    assert.equal(JSON.stringify(result).includes('private-subscription'), false);
    const windows = quotaReaderResultSchema.parse(result).update.quota.windows;
    assert.deepEqual(windows.map(w => w.remaining), [92, 81]);
    assert.equal(windows[0]?.resets_at, new Date(general.end_time).toISOString());
  }
});

test('M Plan clamps no malformed figures, respects unlimited and exhausted states and orders M4 weekly first', () => {
  const windows = parseMiniMaxWindows(mock, now);
  assert.equal(windows[1]?.resets_at, new Date(now + general.weekly_remains_time).toISOString());
  assert.equal(minimaxWeeklyFirst('minimax', 'MiniMax-M4'), true);
  assert.equal(minimaxWeeklyFirst('minimax', 'MiniMax-M3'), false);
  assert.equal(quotaDisplayViews(windows, true)[0]?.id, 'weekly');
  const segments = quotaCompactSegments(windows, now, 'minimax', true);
  assert.match(segments[0]!.text, /81%/);
  assert.ok(segments[0]!.resetShort);
  const week = parseMiniMaxWindows({ model_remains: [{ ...general, current_interval_status: 3, current_weekly_status: 2 }] });
  assert.deepEqual(week.map(w => [w.id, w.remaining]), [['weekly', 0]]);
  assert.deepEqual(parseMiniMaxWindows({model_remains:[{current_interval_used_percent:'-1%', current_weekly_used_percent:'110%'}]}), []);
});

test('M Plan auth and transport errors stay in the quota reader, never disclose raw errors', async () => {
  for (const [status, reason] of [[1016,'auth_required'],[1003,'permission_required'],[9999,'read_failed']] as const) {
    const result = await readMiniMaxQuota(undefined,{site:'io',key:'fake'},async () =>
      Response.json({ ...mock, base_resp: { status_code:status, status_msg:'PRIVATE' } }));
    assert.equal(result.update.quota.reason, reason);
    assert.equal(JSON.stringify(result).includes('PRIVATE'), false);
  }
  const plan = {site:'io' as const,key:'fake'};
  const cancelled = await readMiniMaxQuota(AbortSignal.abort(), plan, async () => Response.json(mock));
  assert.equal(cancelled.update.quota.reason, 'read_failed');
  const oversized = await readMiniMaxQuota(undefined, plan, async () => Response.json({...mock, extra:'a'.repeat(33000)}));
  assert.equal(oversized.update.quota.reason, 'read_failed');
  const failure = await readMiniMaxQuota(undefined,{site:'io', key:'fake'},async () => { throw new Error('PRIVATE'); });
  assert.equal(failure.update.quota.reason, 'read_failed');
  assert.equal(JSON.stringify(failure).includes('PRIVATE'), false);
});

test('a bad M Plan key keeps recovery available, unconfigured mcode remains quiet', () => {
  for (const reason of ['auth_required', 'permission_required', 'unsupported_provider'] as const) {
    const shown = shouldShowQuotaSection({ provider:'minimax', viewCount:0, quota:{
      status:'unavailable', reason, observed_at:null, stale:false, shared:false, windows:[],
    }});
    assert.equal(shown, reason !== 'unsupported_provider');
  }
});

test('Command Code credits support exact inference routes and only project numeric rolling windows', () => {
  assert.equal(dshQuotaTarget('https://api.commandcode.ai/inference/v1/')?.url, 'https://api.commandcode.ai/alpha/billing/credits');
  assert.equal(dshQuotaTarget('https://api.commandcode.ai.example/inference/v1'), undefined);
  assert.equal(dshQuotaTarget('https://api.commandcode.ai/other'), undefined);
  const quota = parseCommandCodeQuota({windowLimits:{fiveHour:{used:2,cap:10,resetAt:now},weekly:{used:'3',cap:'12',resetAt:now/1000}}});
  assert.deepEqual(quota?.windows.map(w => w.used_percent), [20,25]);
  assert.equal(quota?.windows[1]?.resets_at, new Date(now).toISOString());
  assert.equal(parseCommandCodeQuota({windowLimits:{weekly:{used:2,cap:0}}}), undefined);
});
