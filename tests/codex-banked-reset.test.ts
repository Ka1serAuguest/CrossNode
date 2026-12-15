import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { consumeCodexBankedReset, readNativeQuota } from '../packages/agent-host/src/quota-native.ts';
import { DashboardQuotas } from '../packages/coordinator/src/dashboard-quota.ts';
import { catalogProfileSchema } from '../packages/agent-host/src/model-catalog.ts';
import type { Nodes } from '../packages/coordinator/src/nodes.ts';
import { resetCreditResponseSchema, type DashboardSnapshot } from '../packages/contracts/src/dashboard.ts';
import { dashboardProcedures } from '../packages/coordinator/src/dashboard-contracts.ts';
import { isIdempotentReadMethod } from '../packages/client/src/index.ts';

const script = `
const {createInterface} = require('node:readline');
let ready = false;
createInterface({input: process.stdin}).on('line', line => {
  const {id, method, params} = JSON.parse(line);
  const send = result => console.log(JSON.stringify({id, result}));
  if (method === 'initialize') send({});
  if (method === 'initialized') ready = true;
  if (!ready) return;
  if (method === 'account/read') send({account:{type:'chatgpt'}});
  if (method === 'account/rateLimits/read') send({
    rateLimits:{primary:{usedPercent:88, windowDurationMins:300}},
    rateLimitResetCredits:{availableCount:2, credits:[
      {id:'first',status:'available',title:'Full reset',resetType:'full',grantedAt:1,expiresAt:2},
      {id:'old',status:'redeemed'}]}
  });
  if (method === 'account/rateLimitResetCredit/consume') {
    if (params.idempotencyKey !== 'attempt' || params.creditId !== 'first') process.exit(1);
    send({outcome:process.argv[1]});
  }
});`;
const args = (outcome: string) => ['-e', script, '--', outcome];
test('Codex counts capped credit lists, filters redeemed cards and converts Unix seconds', async () => {
  const result = await readNativeQuota({provider:'codex', executable:process.execPath, executable_args:args('reset')});
  const summary = result.update.quota?.reset_credits;
  assert.equal(summary?.available_count, 2);
  assert.deepEqual(summary?.credits?.map(card => card.id), ['first']);
  assert.equal(summary?.credits?.[0].expires_at, new Date(2000).toISOString());
  assert.equal(summary?.credits?.[0].reset_type, 'full');
});
for (const [native, expected] of Object.entries({
  reset: 'reset', nothingToReset: 'nothing_to_reset', noCredit: 'no_credit', alreadyRedeemed: 'already_redeemed', unexpected: 'failed',
})) test('consume maps ' + native, async () => {
  const result = await consumeCodexBankedReset({ executable: process.execPath, executableArgs: args(native),
    creditId: 'first', idempotencyKey: 'attempt' });
  assert.equal(result.outcome, expected);
});
test('redemption validates the target and never replays as a dashboard read', () => {
  const method = 'dashboard.quota.consume_reset_credit';
  const schema = dashboardProcedures[method];
  const target = { project_id: 'project', conversation_id: 'chat', idempotency_key: 'attempt' };
  assert.ok(schema.safeParse(target).success);
  assert.equal(schema.safeParse({ ...target, session_id: 'extra' }).success, false);
  assert.equal(schema.safeParse({ ...target, idempotency_key: '' }).success, false);
  assert.equal(isIdempotentReadMethod(method), false);
  assert.equal(isIdempotentReadMethod('dashboard.get'), true);
});
test('successful redemption bypasses cache cooldown and unsupported targets never launch', async t => {
  const db = new DatabaseSync(':memory:');
  const directory = await mkdtemp(path.join(tmpdir(), 'reset-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executable = path.join(directory, 'mock.cjs');
  await writeFile(executable, script.replace('process.argv[1]', "'reset'"));
  const profile = catalogProfileSchema.parse({ id:'profile', name:'Test', provider:'codex', node_id:'local',
    executable:process.execPath, executable_args:[executable] });
  const base: DashboardSnapshot = {
    schema_version: 1, project_id: 'project', conversation_id: 'chat', team_conversation_id: null,
    session_id: null, agent_profile_id: 'profile', provider: 'codex', model: null, revision: 0, members: [],
    context: { used_tokens: null, window_tokens: null, used_percent: null, quality: 'unavailable', observed_at: null, stale: false },
    speed: { tokens_per_second: null, output_tokens: null, duration_ms: null, quality: 'unavailable',
      phase: 'idle', basis: 'generation', observed_at: null, stale: false },
    quota: { status: 'unavailable', windows: [], observed_at: null, stale: false, shared: false },
  };
  let reads = 0;
  const service = new DashboardQuotas(db, {} as Nodes, async () => ({
    source:'codex_app_server', model_called:false, update:{version:1, provider:'codex', observed_at:new Date().toISOString(),
      quota:{status:'available',windows:[{id:'5h', unit:'percent', used_percent: ++reads === 1 ? 88 : 0}]}},
  }));
  t.after(async () => { await service.close(); db.close(); });
  assert.equal((await service.get(profile, base, true)).quota.windows[0].used_percent, 88);
  const consume = (target: typeof profile) => service.consumeResetCredit(target, base, 'attempt', 'first');
  assert.equal((await consume({...profile, provider:'claude'})).outcome, 'unsupported');
  assert.equal((await consume({...profile, node_id:'remote'})).outcome, 'unsupported');
  const result = await consume(profile);
  assert.equal(result.outcome, 'reset');
  assert.ok(resetCreditResponseSchema.safeParse(result).success);
  assert.equal(result.quota?.windows[0].used_percent, 0);
  assert.equal((await service.get(profile, base)).quota.windows[0].used_percent, 0);
  assert.equal(reads, 2);
});
