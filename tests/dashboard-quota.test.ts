import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DashboardQuotas } from '../packages/coordinator/src/dashboard-quota.ts';
import { catalogProfileSchema } from '../packages/agent-host/src/model-catalog.ts';
import { quotaExecutable } from '../packages/agent-host/src/quota-executable.ts';
import type { QuotaReaderResult } from '../packages/agent-host/src/quota-reader-contract.ts';
import type { DashboardSnapshot } from '../packages/contracts/src/dashboard.ts';
import { Nodes } from '../packages/coordinator/src/nodes.ts';
import { canonical, hash } from '../packages/p0-host/src/hash.ts';

const profile=catalogProfileSchema.parse({id:'quota-profile',name:'Quota',provider:'dsh',node_id:'local',executable:process.execPath});
const base=():DashboardSnapshot=>({schema_version:1,project_id:'p',conversation_id:'c',team_conversation_id:null,session_id:null,agent_profile_id:profile.id!,provider:'dsh',model:null,revision:0,members:[],
  context:{used_tokens:null,window_tokens:null,used_percent:null,quality:'unavailable',observed_at:null,stale:false},
  speed:{tokens_per_second:null,output_tokens:null,duration_ms:null,quality:'unavailable',phase:'idle',basis:'generation',observed_at:null,stale:false},
  quota:{status:'unavailable',windows:[],reason:'not_reported',observed_at:null,stale:false,shared:false}});
const result=(now:number,percent=12):QuotaReaderResult=>({update:{version:1,provider:'dsh',observed_at:new Date(now).toISOString(),quota:{status:'available',provider_label:'Fixture',windows:[{id:'5h',unit:'percent',used_percent:percent,window_minutes:300}]}},source:'fixture',model_called:false});

test('M Plan refresh retains failures but clears obsolete windows and removed plan credentials', async t => {
  const db = new DatabaseSync(':memory:');
  let now = Date.now();
  const agent = catalogProfileSchema.parse({ id:'mini', name:'Mini', provider:'minimax', node_id:'local' });
  const view = { ...base(), provider: 'minimax' as const, agent_profile_id: 'mini' };
  let quota: QuotaReaderResult['update']['quota'] = {
    status:'available', account_key: 'a', windows: [
      {id:'five_hour', unit:'percent', used_percent:25, window_minutes:300},
      {id:'weekly', unit:'percent', used_percent:80, window_minutes:10080},
    ],
  };
  const service = new DashboardQuotas(db, {} as Nodes, async () => ({
    source:'minimax_plan', model_called:false,
    update:{version:1, provider:'minimax', observed_at:new Date(now).toISOString(), quota},
  }), () => now);
  t.after(async () => { await service.close(); db.close(); });
  const read = () => { now += 6000; return service.get(agent,view,true); };
  assert.equal((await read()).quota.windows.length, 2);
  quota = {status:'error',account_key:'a',reason:'read_failed',windows:[]};
  const retained = await read();
  assert.equal(retained.quota.stale, true);
  assert.equal(retained.quota.windows.length, 2);
  quota = {status:'available',account_key:'a',windows:[{id:'weekly',unit:'percent',used_percent:81,window_minutes:10080}]};
  assert.deepEqual((await read()).quota.windows.map(w=>w.id), ['weekly']);
  quota = {status:'error',account_key:'b',reason:'read_failed',windows:[]};
  assert.equal((await read()).quota.windows.length, 0);
  quota = {status:'available',account_key:'b',windows:[{id:'weekly',unit:'percent',used_percent:8,window_minutes:10080}]};
  assert.equal((await read()).quota.windows.length, 1);
  quota = {status:'unavailable',reason:'unsupported_provider',windows:[]};
  assert.equal((await read()).quota.windows.length, 0);
});

function nativeBase(db: DatabaseSync, source = profile, now = Date.now()) {
  db.exec('CREATE TABLE IF NOT EXISTS agent_sessions(id TEXT PRIMARY KEY,provider TEXT,node_id TEXT,agent_profile_json TEXT)');
  const { provider, node_id, executable, executable_args, native_config, model_provider, environment_keys, dsh } = source;
  db.prepare('INSERT OR REPLACE INTO agent_sessions VALUES(?,?,?,?)').run('native-session', provider, node_id,
    JSON.stringify({ profile_id: source.id, provider, node_id, executable, executable_args, node_runtime_hash: null,
      runtime: { native_config, model_provider, environment_keys, dsh } }));
  const native = base();
  native.session_id = 'native-session';
  native.agent_profile_id = source.id ?? null;
  native.provider = source.provider;
  native.quota = { ...native.quota, ...result(now).update.quota, observed_at: new Date(now).toISOString() };
  return native;
}

test('opening a conversation starts a non-blocking quota read without needing a session; visible polls share it',async t=>{
  const db=new DatabaseSync(':memory:');let now=Date.now(),calls=0,complete!:(r:QuotaReaderResult)=>void;
  const service=new DashboardQuotas(db,{} as Nodes,async()=>{calls++;return new Promise(r=>complete=r)},()=>now);
  t.after(async()=>{await service.close();db.close()});
  const initial=await service.get(profile,base()); assert.equal(initial.quota.refreshing,true);assert.equal(initial.session_id,null);
  await service.get({...profile,id:'second-profile'},base()); assert.equal(calls,1);
  complete(result(now));await new Promise(r=>setImmediate(r));
  assert.equal((await service.get(profile,base())).quota.windows[0].used_percent,12);assert.equal(calls,1);
  now+=59999;await service.get(profile,base());assert.equal(calls,1);
  now+=1;await service.get(profile,base());assert.equal(calls,2);complete(result(now,20));await new Promise(r=>setImmediate(r));
  assert.equal((await service.get(profile,base())).quota.windows[0].used_percent,20);
});

test('manual quota refresh has a short shared cooldown and can retry before the automatic 429 deadline',async t=>{
  const db=new DatabaseSync(':memory:');let now=Date.now(),calls=0;let next=result(now);
  const service=new DashboardQuotas(db,{} as Nodes,async()=>{calls++;return next},()=>now);
  t.after(async()=>{await service.close();db.close()});
  await service.get(profile,base(),true); assert.equal(calls,1);
  await service.get({...profile,id:'other-view'},base(),true);assert.equal(calls,1);
  now+=5000;await service.get(profile,base(),true);assert.equal(calls,2);
  next={...result(now),retry_after_ms:120000,update:{...result(now).update,quota:{status:'error',reason:'rate_limited',windows:[]}}};
  now+=5000;
  const limited=await service.get(profile,base(),true);assert.equal(calls,3);assert.equal(limited.quota.windows[0].used_percent,12);assert.equal(limited.quota.stale,true);
  const oldObserved=limited.quota.observed_at;
  now+=5000;assert.equal((await service.get(profile,base())).quota.observed_at,oldObserved);
  assert.equal(calls,3,'automatic polling still waits for a server Retry-After');
  await service.get(profile,base(),true);assert.equal(calls,4,'manual refresh sends a new request despite Retry-After');
  next=result(now,0);
  assert.equal((await service.get(profile,base(),true)).quota.windows[0].used_percent,12);
  assert.equal(calls,4,'rapid repeated clicks do not hit the endpoint again');
  now+=5000;assert.equal((await service.get(profile,base(),true)).quota.windows[0].used_percent,0);
  assert.equal(calls,5);
});

test('manual refresh joins an in-flight source and returns its result instead of duplicating it', async t => {
  const db = new DatabaseSync(':memory:'); const now = Date.now(); let calls = 0;
  let complete!: (value: QuotaReaderResult) => void;
  const service = new DashboardQuotas(db, {} as Nodes, async () => {
    calls++; return new Promise(resolve => { complete = resolve; });
  }, () => now);
  t.after(async () => { await service.close(); db.close(); });
  await service.get(profile, base());
  const first = service.get(profile, base(), true);
  const second = service.get(profile, base(), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  complete(result(now, 25));
  for (const reading of await Promise.all([first, second])) {
    assert.equal(reading.quota.windows[0].used_percent, 25);
    assert.equal(reading.quota.refreshing, false);
  }
});

test('manual refresh is not silently dropped when other sources occupy background slots', async t => {
  const db = new DatabaseSync(':memory:'); const now = Date.now(); let calls = 0;
  const completions: Array<(value: QuotaReaderResult) => void> = [];
  const service = new DashboardQuotas(db, {} as Nodes, async () => {
    calls++; return new Promise(resolve => completions.push(resolve));
  }, () => now);
  t.after(async () => { await service.close(); db.close(); });
  for (let index = 0; index < 4; index++)
    await service.get({ ...profile, model_provider: 'route-' + index }, base());
  const selected = { ...profile, model_provider: 'manual-route' };
  await service.get(selected, base());
  assert.equal(calls, 4);
  const manual = service.get(selected, base(), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 5);
  completions.forEach(complete => complete(result(now)));
  assert.equal((await manual).quota.windows[0].used_percent, 12);
});

test('saved old five-second deadlines adopt the sixty-second cadence after restart', async t => {
  const db = new DatabaseSync(':memory:'); let now = Date.now(), calls = 0;
  const reader = async () => { calls++; return result(now); };
  const service = new DashboardQuotas(db, {} as Nodes, reader, () => now);
  await service.get(profile, base(), true);
  await service.close();
  db.prepare('UPDATE dashboard_quota_sources SET next_at=?').run(now + 5000);
  const reopened = new DashboardQuotas(db, {} as Nodes, reader, () => now);
  t.after(async () => { await reopened.close(); db.close(); });
  now += 59999; await reopened.get(profile, base()); assert.equal(calls, 1);
  now += 1; await reopened.get(profile, base()); assert.equal(calls, 2);
});

test('generation options reuse the same quota source and its last reading', async t => {
  const db = new DatabaseSync(':memory:'); const now = Date.now(); let calls = 0;
  const service = new DashboardQuotas(db, {} as Nodes, async () => { calls++; return result(now); }, () => now);
  t.after(async () => { await service.close(); db.close(); });
  const first = await service.get(profile, base(), true);
  const changed = await service.get({ ...profile, model: 'another-model', reasoning_effort: 'high', web_search: 'live', max_turns: 25 }, base());
  assert.equal(changed.quota.source_identity, first.quota.source_identity);
  assert.equal(changed.quota.windows[0].used_percent, 12);
  assert.equal(calls, 1);
});

test('remote node defaults and a running session resolved executable share the same quota source', async t => {
  const db = new DatabaseSync(':memory:'); const now = Date.now(); let calls = 0;
  const node = { id: 'remote', remote_codex: '/fixture/codex', remote_claude: '/fixture/claude', remote_dsh: '/fixture/dsh' };
  const service = new DashboardQuotas(db, { config: () => node } as unknown as Nodes,
    async selected => { calls++; return { ...result(now), update: { ...result(now).update, provider: selected.provider } }; }, () => now);
  t.after(async () => { await service.close(); db.close(); });
  for (const provider of ['codex', 'claude', 'dsh'] as const) {
    const selected = { ...profile, node_id: 'remote', provider, executable: undefined };
    const snapshot = { ...base(), provider };
    const idle = await service.get(selected, snapshot, true);
    const running = await service.get({ ...selected, executable: node[`remote_${provider}`] }, snapshot);
    assert.equal(running.quota.source_identity, idle.quota.source_identity, provider);
    assert.equal(running.quota.windows[0].used_percent, 12);
  }
  assert.equal(calls, 3);
});

test('all providers retain the last reading when a refresh cannot report an account, then accept fresh zero usage', async t => {
  for (const provider of ['codex', 'claude', 'dsh'] as const) {
    const db = new DatabaseSync(':memory:'); let now = Date.now();
    const selected = { ...profile, provider };
    const snapshot = { ...base(), provider };
    let next: QuotaReaderResult = { ...result(now), update: { ...result(now).update, provider,
      quota: { ...result(now).update.quota, account_key: 'account-a' } } };
    const service = new DashboardQuotas(db, {} as Nodes, async () => next, () => now);
    t.after(async () => { await service.close(); db.close(); });
    const initial = await service.get(selected, snapshot, true);
    for (const reason of ['read_failed', 'auth_required', 'reader_unavailable'] as const) {
      now += 11000;
      next = { ...next, update: { version: 1, provider, observed_at: new Date(now).toISOString(),
        quota: { status: reason === 'auth_required' ? 'unavailable' : 'error', reason, windows: [] } } };
      const failed = await service.get(selected, snapshot, true);
      assert.equal(failed.quota.windows[0].used_percent, 12, `${provider}/${reason}`);
      assert.equal(failed.quota.provider_label, 'Fixture');
      assert.equal(failed.quota.account_identity, initial.quota.account_identity);
      assert.equal(failed.quota.observed_at, initial.quota.observed_at);
      assert.equal(failed.quota.stale, true);
      assert.equal(failed.quota.reason, reason);
    }
    // A new instance uses the persisted last observation before refreshing.
    await service.close();
    const reopened = new DashboardQuotas(db, {} as Nodes, async () => next, () => now);
    t.after(() => reopened.close());
    assert.equal((await reopened.get(selected, snapshot)).quota.windows[0].used_percent, 12);
    now += 11000;
    next = { ...result(now, 0), update: { ...result(now, 0).update, provider,
      quota: { ...result(now, 0).update.quota, account_key: 'account-a' } } };
    const fresh = await reopened.get(selected, snapshot, true);
    assert.equal(fresh.quota.windows[0].used_percent, 0);
    assert.equal(fresh.quota.stale, false);
    assert.equal(fresh.quota.reason, undefined);
  }
});

test('a confirmed different account never inherits the previous account reading', async t => {
  const db = new DatabaseSync(':memory:'); let now = Date.now();
  let next = result(now); next.update.quota.account_key = 'account-a';
  const service = new DashboardQuotas(db, {} as Nodes, async () => next, () => now);
  t.after(async () => { await service.close(); db.close(); });
  const initial = await service.get(profile, base(), true);
  now += 11000;
  next = { ...result(now), update: { ...result(now).update,
    quota: { status: 'error', reason: 'read_failed', account_key: 'account-b', windows: [] } } };
  const changed = await service.get(profile, base(), true);
  assert.equal(changed.quota.windows.length, 0);
  assert.notEqual(changed.quota.account_identity, initial.quota.account_identity);
});

test('only confirmed unsupported Codex quota clears both cached and native subscription readings', async t => {
  for (const provider of ['codex', 'claude', 'dsh'] as const) {
    for (const reason of ['unsupported_auth', 'unsupported_provider'] as const) {
      const db = new DatabaseSync(':memory:'); let now = Date.now();
      const selected = { ...profile, provider };
      const native = nativeBase(db, selected, now);
      let next: QuotaReaderResult = { ...result(now), update: { ...result(now).update, provider } };
      const service = new DashboardQuotas(db, {} as Nodes, async () => next, () => now);
      t.after(async () => { await service.close(); db.close(); });
      const first = await service.get(selected, native, true);
      assert.equal(first.quota.windows[0].used_percent, 12);

      now += 11000;
      next = { source: provider === 'codex' ? 'codex_app_server' : 'unavailable', model_called: false, update: {
        version: 1, provider, observed_at: new Date(now).toISOString(),
        quota: { status: 'unavailable', reason, windows: [] },
      } };
      const unavailable = await service.get(selected, native, true);
      assert.equal(unavailable.quota.windows.length, provider === 'codex' ? 0 : 1, `${provider}/${reason}`);
      assert.equal(unavailable.quota.unsupported_confirmed, provider === 'codex');
      if (provider === 'codex') {
        assert.equal(unavailable.quota.reason, reason);
        assert.equal(unavailable.context, native.context);
        assert.equal(unavailable.speed, native.speed);
      }
      const cached = await service.get(selected, { ...base(), provider });
      assert.equal(cached.quota.windows.length, provider === 'codex' ? 0 : 1, `${provider}/${reason} cached`);

      now += 11000;
      next = { ...result(now, 0), update: { ...result(now, 0).update, provider } };
      assert.equal((await service.get(selected, native, true)).quota.windows[0].used_percent, 0,
        'new supported quota resumes normally');
    }
  }
});

test('an unsupported standalone Codex reader cannot invalidate cached or native quota evidence', async t => {
  for (const reason of ['unsupported_auth', 'unsupported_provider'] as const) {
    const db = new DatabaseSync(':memory:'); let now = Date.now();
    const selected = { ...profile, provider: 'codex' as const };
    const native = nativeBase(db, selected, now);
    let next: QuotaReaderResult = { ...result(now), update: { ...result(now).update, provider: 'codex' } };
    const service = new DashboardQuotas(db, {} as Nodes, async () => next, () => now);
    t.after(async () => { await service.close(); db.close(); });
    await service.get(selected, native, true);
    now += 11000;
    next = { source: 'unavailable', model_called: false, update: {
      version: 1, provider: 'codex', observed_at: new Date(now).toISOString(),
      quota: { status: 'unavailable', reason, windows: [] },
    } };
    assert.equal((await service.get(selected, native, true)).quota.windows[0].used_percent, 12);
    assert.equal((await service.get(selected, native)).quota.unsupported_confirmed, false);
    const cached = await service.get(selected, { ...base(), provider: 'codex' });
    assert.equal(cached.quota.windows[0].used_percent, 12);
    assert.equal(cached.quota.stale, true);
  }
});

test('a newer native Codex quota observation takes precedence over an older unsupported account check', async t => {
  const db = new DatabaseSync(':memory:'); let now = Date.now();
  const selected = { ...profile, provider: 'codex' as const };
  const native = nativeBase(db, selected, now - 1000);
  const service = new DashboardQuotas(db, {} as Nodes, async () => ({
    source: 'codex_app_server', model_called: false, update: {
      version: 1, provider: 'codex', observed_at: new Date(now).toISOString(),
      quota: { status: 'unavailable', reason: 'unsupported_auth', windows: [] },
    },
  }), () => now);
  t.after(async () => { await service.close(); db.close(); });
  assert.equal((await service.get(selected, native, true)).quota.windows.length, 0,
    'confirmed account mode replaces an older native observation');
  now += 1000;
  const fresh = { ...native, quota: { ...native.quota, observed_at: new Date(now).toISOString(),
    windows: [{ id: '5h', unit: 'percent' as const, used_percent: 0, window_minutes: 300 }] } };
  const updated = await service.get(selected, fresh);
  assert.equal(updated.quota.windows[0].used_percent, 0);
  assert.equal(updated.quota.observed_at, fresh.quota.observed_at);
  assert.equal(updated.quota.status, 'available');
});

test('Codex quota failures do not suppress or delay DSH and Claude readings', async t => {
  const db = new DatabaseSync(':memory:'); const now = Date.now();
  let finishCodex!: (value: QuotaReaderResult) => void;
  const service = new DashboardQuotas(db, {} as Nodes, async selected => {
    if (selected.provider === 'codex') return new Promise(resolve => { finishCodex = resolve; });
    return { ...result(now, selected.provider === 'claude' ? 24 : 36),
      update: { ...result(now, selected.provider === 'claude' ? 24 : 36).update, provider: selected.provider } };
  }, () => now);
  t.after(async () => { await service.close(); db.close(); });
  await service.get({ ...profile, provider: 'codex' }, { ...base(), provider: 'codex' });
  const claude = await service.get({ ...profile, provider: 'claude' }, { ...base(), provider: 'claude' }, true);
  const dsh = await service.get(profile, base(), true);
  assert.equal(claude.quota.windows[0].used_percent, 24);
  assert.equal(dsh.quota.windows[0].used_percent, 36);
  assert.notEqual(claude.quota.source_identity, dsh.quota.source_identity);
  finishCodex({ source: 'unavailable', model_called: false, update: { version: 1, provider: 'codex',
    observed_at: new Date(now).toISOString(), quota: { status: 'unavailable', reason: 'unsupported_auth', windows: [] } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await service.get({ ...profile, provider: 'claude' }, { ...base(), provider: 'claude' })).quota.windows[0].used_percent, 24);
  assert.equal((await service.get(profile, base())).quota.windows[0].used_percent, 36);
});

test('provider route edits create a new cache binding, old callbacks cannot overwrite it',async t=>{
  const db=new DatabaseSync(':memory:');const now=Date.now();const complete=new Map<string,(r:QuotaReaderResult)=>void>();
  const service=new DashboardQuotas(db,{} as Nodes,async p=>new Promise(r=>complete.set(p.model_provider??'original',r)),()=>now);
  t.after(async()=>{await service.close();db.close()});
  await service.get(profile,base()); const changed={...profile,model_provider:'changed'};
  await service.get(changed,base());complete.get('changed')!(result(now,40));await new Promise(r=>setImmediate(r));
  complete.get('original')!(result(now,80));await new Promise(r=>setImmediate(r));
  assert.equal((await service.get(changed,base())).quota.windows[0].used_percent,40);
});

test('shutdown aborts the owned quota read and does not persist a late result',async()=>{
  const db=new DatabaseSync(':memory:');let aborted=false;
  const service=new DashboardQuotas(db,{} as Nodes,async(_p,signal)=>new Promise(r=>signal.addEventListener('abort',()=>{aborted=true;r(result(Date.now()))},{once:true})));
  await service.get(profile,base());await service.close();assert.equal(aborted,true);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM dashboard_quota_sources').get()!.n,0);db.close();
});

test('existing native quota survives an unsupported reader and the next turn without telemetry',async t=>{
  const db=new DatabaseSync(':memory:'); const now=Date.now();
  const service=new DashboardQuotas(db,{} as Nodes,async()=>({...result(now),update:{...result(now).update,quota:{status:'unavailable',reason:'unsupported_provider',windows:[]}}}),()=>now);
  t.after(async()=>{await service.close();db.close()});
  const native=nativeBase(db,profile,now);
  assert.equal((await service.get(profile,native,true)).quota.windows[0].used_percent,12);
  assert.equal((await service.get(profile,base())).quota.windows[0].used_percent,12);
});

test('a first independent reader failure retains each provider native quota observation', async t => {
  for (const provider of ['codex', 'claude', 'dsh'] as const) {
    const db = new DatabaseSync(':memory:'); const now = Date.now(); const selected = { ...profile, provider };
    const native = nativeBase(db, selected, now - 1000);
    const service = new DashboardQuotas(db, {} as Nodes, async () => ({ source: 'unavailable', model_called: false,
      update: { version: 1, provider, observed_at: new Date(now).toISOString(),
        quota: { status: 'error', reason: 'read_failed', windows: [] } } }), () => now);
    t.after(async () => { await service.close(); db.close(); });
    const failed = await service.get(selected, native, true);
    assert.equal(failed.quota.windows[0].used_percent, 12, provider);
    assert.equal(failed.quota.observed_at, native.quota.observed_at);
    assert.equal(failed.quota.stale, true);
    assert.equal(failed.quota.reason, 'read_failed');
    assert.equal((await service.get(selected, { ...base(), provider })).quota.windows[0].used_percent, 12,
      'a new turn without native telemetry keeps the saved account observation');
    await service.close();
    const reopened = new DashboardQuotas(db, {} as Nodes, async () => result(now), () => now);
    t.after(() => reopened.close());
    assert.equal((await reopened.get(selected, { ...base(), provider })).quota.windows[0].used_percent, 12);
  }
});

test('partial account and native readings retain omitted windows, accept zero and preserve a 429 deadline', async t => {
  const db = new DatabaseSync(':memory:'); let now = Date.now(), calls = 0;
  let next = result(now);
  next.update.quota.windows.push({ id: 'week', unit: 'percent', used_percent: 42, window_minutes: 10080 });
  const service = new DashboardQuotas(db, {} as Nodes, async () => { calls++; return next; }, () => now);
  t.after(async () => { await service.close(); db.close(); });
  await service.get(profile, base(), true);
  now += 11000;
  next = result(now, 0);
  const partial = await service.get(profile, base(), true);
  assert.deepEqual(partial.quota.windows.map(window => window.used_percent), [0, 42]);
  now += 11000;
  next = { ...result(now), retry_after_ms: 120000, update: { ...result(now).update,
    quota: { status: 'error', reason: 'rate_limited', windows: [] } } };
  await service.get(profile, base(), true);
  const native = nativeBase(db, profile, now + 1000);
  native.quota.windows[0].used_percent = 8;
  const updated = await service.get(profile, native);
  assert.deepEqual(updated.quota.windows.map(window => window.used_percent), [8, 42]);
  now += 11000;
  const held = await service.get(profile, base());
  assert.deepEqual(held.quota.windows.map(window => window.used_percent), [8, 42]);
  assert.equal(calls, 3, 'native updates must not defeat the upstream Retry-After');
});

test('an available response with no numeric quota cannot erase the last reading', async t => {
  const db = new DatabaseSync(':memory:'); let now = Date.now(), next = result(now);
  const service = new DashboardQuotas(db, {} as Nodes, async () => next, () => now);
  t.after(async () => { await service.close(); db.close(); });
  await service.get(profile, base(), true);
  now += 11000;
  next = { ...result(now), update: { ...result(now).update,
    quota: { status: 'available', windows: [{ id: '5h', unit: 'percent', used_percent: null }] } } };
  assert.equal((await service.get(profile, base(), true)).quota.windows[0].used_percent, 12);
  now += 11000;
  next.update.quota.windows = [];
  assert.equal((await service.get(profile, base(), true)).quota.windows[0].used_percent, 12);
});

test('a changed quota representation replaces the previous reading, including real zero', async t => {
  const db = new DatabaseSync(':memory:'); let now = Date.now(), next = result(now, 12);
  next.update.quota.windows[0].limit = 100;
  const service = new DashboardQuotas(db, {} as Nodes, async () => next, () => now);
  t.after(async () => { await service.close(); db.close(); });
  await service.get(profile, base(), true);
  now += 11000;
  next = { ...result(now), update: { ...result(now).update,
    quota: { status: 'available', windows: [{ id: '5h', unit: 'percent', remaining: 0 }] } } };
  const remaining = (await service.get(profile, base(), true)).quota.windows[0];
  assert.equal(remaining.remaining, 0);
  assert.equal(remaining.used_percent, undefined);
  assert.equal(remaining.limit, 100);
  now += 11000;
  next = result(now, 0);
  const used = (await service.get(profile, base(), true)).quota.windows[0];
  assert.equal(used.used_percent, 0);
  assert.equal(used.remaining, undefined);
  assert.equal(used.limit, 100);
});

test('capacity-only windows do not invent usage or reuse readings from a different scope', async t => {
  const db = new DatabaseSync(':memory:'); let now = Date.now();
  let next: QuotaReaderResult = { ...result(now), update: { ...result(now).update,
    quota: { status: 'available', windows: [{ id: 'capacity', unit: 'tokens', limit: 1000 }] } } };
  const service = new DashboardQuotas(db, {} as Nodes, async () => next, () => now);
  t.after(async () => { await service.close(); db.close(); });
  const empty = await service.get(profile, base(), true);
  assert.equal(empty.quota.status, 'unavailable');
  assert.deepEqual(empty.quota.windows, []);
  now += 11000;
  next = result(now, 12);
  next.update.quota.windows[0].scope = 'model-a';
  await service.get(profile, base(), true);
  now += 11000;
  next = { ...result(now), update: { ...result(now).update,
    quota: { status: 'available', windows: [{ id: '5h', unit: 'percent', scope: 'model-b', limit: 100 }] } } };
  assert.deepEqual((await service.get(profile, base(), true)).quota.windows, []);
});

test('a recoverable unavailable reading waits sixty seconds before automatic retry', async t => {
  const db = new DatabaseSync(':memory:'); let now = Date.now(), calls = 0;
  const service = new DashboardQuotas(db, {} as Nodes, async () => { calls++;
    return { ...result(now), update: { ...result(now).update,
      quota: { status: 'unavailable', reason: 'auth_required', windows: [] } } };
  }, () => now);
  t.after(async () => { await service.close(); db.close(); });
  await service.get(profile, base(), true);
  now += 59999; await service.get(profile, base()); assert.equal(calls, 1);
  now += 1; await service.get(profile, base()); assert.equal(calls, 2);
});

test('switching an API route hides the last execution quota while pending and after unsupported reads', async t => {
  const db = new DatabaseSync(':memory:'); const now = Date.now();
  const previous = { ...profile, model_provider: 'subscription' };
  const selected = { ...profile, model_provider: 'official-api' };
  const native = nativeBase(db, previous, now);
  native.context = { ...native.context, used_tokens: 100, window_tokens: 1000, used_percent: 10, quality: 'reported' };
  let complete!: (value: QuotaReaderResult) => void;
  const service = new DashboardQuotas(db, {} as Nodes, async () => new Promise(resolve => { complete = resolve; }), () => now);
  t.after(async () => { await service.close(); db.close(); });
  const pending = await service.get(selected, native);
  assert.equal(pending.quota.windows.length, 0, 'old subscription windows cannot flash while an API balance is loading');
  assert.equal(pending.quota.observed_at, null);
  assert.equal(pending.quota.refreshing, true);
  assert.equal(pending.context, native.context);
  assert.equal(pending.speed, native.speed);
  complete({ ...result(now), update: { ...result(now).update, quota: { status: 'unavailable', reason: 'unsupported_provider', windows: [] } } });
  await new Promise(resolve => setImmediate(resolve));
  const unavailable = await service.get(selected, native);
  assert.equal(unavailable.quota.windows.length, 0, 'unsupported new route cannot reveal a previous route as fallback');
  assert.equal(unavailable.quota.reason, 'unsupported_provider');
});

test('a changed route never uses a newer native quota instead of its own current balance', async t => {
  const db = new DatabaseSync(':memory:'); const now = Date.now();
  const native = nativeBase(db, { ...profile, model_provider: 'subscription' }, now + 1000);
  const selected = { ...profile, model_provider: 'official-api' };
  const service = new DashboardQuotas(db, {} as Nodes, async () => ({ ...result(now), update: { ...result(now).update,
    quota: { status: 'available', provider_label: 'API balance', windows: [{ id: 'CNY', unit: 'CNY', remaining: 5 }] } } }), () => now);
  t.after(async () => { await service.close(); db.close(); });
  const current = await service.get(selected, native, true);
  assert.equal(current.quota.provider_label, 'API balance');
  assert.equal(current.quota.windows[0].unit, 'CNY');
  assert.equal(current.quota.windows[0].remaining, 5);
});

test('only an identifiable same-source execution can provide quota fallback', async t => {
  const db = new DatabaseSync(':memory:'); const now = Date.now();
  const native = nativeBase(db, profile, now);
  const completes: Array<(value: QuotaReaderResult) => void> = [];
  const service = new DashboardQuotas(db, {} as Nodes, async () => new Promise(resolve => { completes.push(resolve); }), () => now);
  t.after(async () => { await service.close(); db.close(); });
  assert.equal((await service.get(profile, native)).quota.windows[0].used_percent, 12, 'confirmed same route retains a native reading during refresh');
  const unknown = { ...native, session_id: 'missing-session' };
  assert.equal((await service.get(profile, unknown)).quota.windows[0].used_percent, 12,
    'an unidentifiable turn cannot contribute data but does not erase this source\'s verified cache');
  assert.equal((await service.get(null, native)).quota.windows.length, 0);
  for (const changed of [
    { ...profile, executable: process.execPath + '.different' },
    { ...profile, environment_keys: ['DIFFERENT_API_KEY'] },
    { ...profile, native_config: { kind: 'dsh' as const, provider_file: path.join(os.tmpdir(), 'other-provider.json'), provider: 'other' } },
  ]) assert.equal((await service.get(changed, native)).quota.windows.length, 0);
  // Resolve all started reads before closing this fixture.
  for (const complete of completes) complete(result(now));
});

test('reader projection version ignores old cache keys without deleting their historical row', async t => {
  const db = new DatabaseSync(':memory:'); const now = Date.now(); let calls = 0;
  const service = new DashboardQuotas(db, {} as Nodes, async () => { calls++; return result(now, 34); }, () => now);
  t.after(async () => { await service.close(); db.close(); });
  const { id: _id, name: _name, model: _model, reasoning_effort: _effort, ...binding } = profile;
  const oldKey = hash(canonical({ binding, node: null, stamps: [] }));
  db.prepare('INSERT INTO dashboard_quota_sources VALUES(?,?,?,?)').run(oldKey, JSON.stringify(result(now, 99)), now, now + 60000);
  const current = await service.get(profile, base(), true);
  assert.equal(calls, 1);
  assert.equal(current.quota.windows[0].used_percent, 34);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM dashboard_quota_sources').get()!.n, 2);
  assert.ok(db.prepare('SELECT 1 FROM dashboard_quota_sources WHERE binding=?').get(oldKey));
});

test('Codex version recovery stays within its managed installation and rejects ambiguous alternatives',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'crossnode-quota-path-'));
  t.after(async()=>{const real=await fs.realpath(dir);assert.equal(path.dirname(real),await fs.realpath(os.tmpdir()));assert.ok(path.basename(real).startsWith('crossnode-quota-path-'));await fs.rm(real,{recursive:true,force:true})});
  const bin=path.join(dir,'OpenAI','Codex','bin'),old=path.join(bin,'11111111','codex.exe'),current=path.join(bin,'22222222','codex.exe');
  await fs.mkdir(path.dirname(current),{recursive:true});await fs.writeFile(current,Buffer.alloc(2048));
  const p=catalogProfileSchema.parse({provider:'codex',node_id:'local',executable:old});
  assert.equal(await quotaExecutable(p,{platform:'win32',localAppData:dir}),current);
  const other=path.join(bin,'33333333','codex.exe');await fs.mkdir(path.dirname(other),{recursive:true});await fs.writeFile(other,Buffer.alloc(2048));
  assert.equal(await quotaExecutable(p,{platform:'win32',localAppData:dir}),old);
  const arbitrary={...p,executable:path.join(dir,'custom','codex.exe')};
  assert.equal(await quotaExecutable(arbitrary,{platform:'win32',localAppData:dir}),arbitrary.executable);
});

test('fresh native quotas are shared across profiles and turns without an independent account query', async t => {
  const db = new DatabaseSync(':memory:'); let now = Date.now(), calls = 0;
  const service = new DashboardQuotas(db, {} as Nodes, async () => { calls++; return result(now, 20); }, () => now);
  t.after(async () => { await service.close(); db.close(); });
  const native = nativeBase(db, profile, now);
  const initial = await service.get(profile, native);
  assert.equal(initial.quota.windows[0].used_percent, 12);
  assert.equal(initial.quota.refreshing, false);
  assert.equal(calls, 0);
  const other = await service.get({ ...profile, id: 'other', name: 'Other', model: 'different' }, base());
  assert.equal(other.quota.source_identity, initial.quota.source_identity);
  assert.equal(other.quota.source_label, 'Other');
  assert.equal(other.quota.windows[0].used_percent, 12);
  assert.equal(calls, 0);
  now += 59999; await service.get(profile, native); assert.equal(calls, 0);
  now += 1; await service.get(profile, native); assert.equal(calls, 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await service.get(profile, native)).quota.windows[0].used_percent, 20);
});

test('manual refresh can query fresh native data and stale or reset native data needs a new reading', async t => {
  for (const kind of ['manual', 'old', 'reset'] as const) {
    const db = new DatabaseSync(':memory:'); const now = Date.now(); let calls = 0;
    const service = new DashboardQuotas(db, {} as Nodes, async () => { calls++; return result(now, 24); }, () => now);
    t.after(async () => { await service.close(); db.close(); });
    const native = nativeBase(db, profile, kind === 'old' ? now - 60000 : now);
    if (kind === 'reset') native.quota.windows[0].resets_at = new Date(now - 1).toISOString();
    await service.get(profile, native, kind === 'manual');
    assert.equal(calls, 1, kind);
  }
});

test('429 without Retry-After uses two minutes and keeps the original successful observation', async t => {
  const db = new DatabaseSync(':memory:'); let now = Date.now(), calls = 0, next = result(now, 60);
  const service = new DashboardQuotas(db, {} as Nodes, async () => { calls++; return next; }, () => now);
  t.after(async () => { await service.close(); db.close(); });
  const initial = await service.get(profile, base(), true);
  now += 5000;
  next = { ...result(now), update: { ...result(now).update, quota: { status: 'error', reason: 'rate_limited', windows: [] } } };
  const failed = await service.get(profile, base(), true);
  assert.equal(failed.quota.retry_after, new Date(now + 120000).toISOString());
  assert.equal(failed.quota.observed_at, initial.quota.observed_at);
  assert.equal(failed.quota.windows[0].limited, undefined, 'query limiting is not subscription exhaustion');
  now += 119999; await service.get(profile, base()); assert.equal(calls, 2);
  now += 1; await service.get(profile, base()); assert.equal(calls, 3);
});

test('Claude uses dual-state idle caching without blind background polling, supports manual force refresh, and clears 429 on native rate_limit_event', async t => {
  const db = new DatabaseSync(':memory:'); let now = Date.now(), calls = 0;
  const claudeProfile = catalogProfileSchema.parse({ id: 'claude-profile', name: 'Claude', provider: 'claude', node_id: 'local', executable: process.execPath });
  const claudeBase = (): DashboardSnapshot => ({ ...base(), provider: 'claude', agent_profile_id: claudeProfile.id! });
  let fiveHourReset = new Date(now + 3600000).toISOString();
  const sevenDayReset = new Date(now + 7 * 86400000).toISOString();
  let nextResult = (): QuotaReaderResult => ({
    source: 'claude_cli_usage',
    model_called: false,
    update: {
      version: 1,
      provider: 'claude',
      observed_at: new Date(now).toISOString(),
      quota: {
        status: 'available',
        provider_label: 'Claude',
        windows: [
          { id: 'five_hour', unit: 'percent', used_percent: 25, window_minutes: 300, resets_at: fiveHourReset },
          { id: 'seven_day', unit: 'percent', used_percent: 40, window_minutes: 10080, resets_at: sevenDayReset },
        ],
      },
    },
  });
  const service = new DashboardQuotas(db, {} as Nodes, async () => {
    calls++;
    return nextResult();
  }, () => now);
  t.after(async () => { await service.close(); db.close(); });

  // Empty cache triggers a single background read.
  const pending = await service.get(claudeProfile, claudeBase());
  assert.equal(pending.quota.refreshing, true);
  assert.equal(calls, 1);
  await new Promise((r) => setImmediate(r));

  const initial = await service.get(claudeProfile, claudeBase());
  assert.equal(calls, 1);
  assert.equal(initial.quota.status, 'available');
  assert.equal(initial.quota.stale, false);
  assert.equal(initial.quota.windows.find((w) => w.id === 'five_hour')?.used_percent, 25);
  assert.equal(initial.quota.windows.find((w) => w.id === 'seven_day')?.used_percent, 40);

  // Idle views past 10 minutes or past resets_at do not blindly background-poll and stay non-stale.
  now += 10 * 60000 + 1;
  const afterTenMinutes = await service.get(claudeProfile, claudeBase());
  assert.equal(calls, 1);
  assert.equal(afterTenMinutes.quota.stale, false);

  now = Date.parse(fiveHourReset) + 60000;
  const afterReset = await service.get(claudeProfile, claudeBase());
  assert.equal(calls, 1);
  assert.equal(afterReset.quota.stale, false);

  // Explicit manual refresh refreshes immediately once the 5-second shared cooldown has elapsed.
  fiveHourReset = new Date(now + 3600000).toISOString();
  nextResult = () => ({
    source: 'claude_cli_usage',
    model_called: false,
    update: {
      version: 1,
      provider: 'claude',
      observed_at: new Date(now).toISOString(),
      quota: {
        status: 'available',
        provider_label: 'Claude',
        windows: [
          { id: 'five_hour', unit: 'percent', used_percent: 30, window_minutes: 300, resets_at: fiveHourReset },
          { id: 'seven_day', unit: 'percent', used_percent: 40, window_minutes: 10080, resets_at: sevenDayReset },
        ],
      },
    },
  });
  const forced = await service.get(claudeProfile, claudeBase(), true);
  assert.equal(calls, 2);
  assert.equal(forced.quota.stale, false);
  assert.equal(forced.quota.windows.find((w) => w.id === 'five_hour')?.used_percent, 30);

  now += 4999;
  await service.get(claudeProfile, claudeBase(), true);
  assert.equal(calls, 2, 'manual refresh respects the 5-second shared cooldown');

  // A 429 manual refresh sets error/rate_limited while retaining prior windows.
  now += 1;
  const rateLimitedAt = now;
  nextResult = () => ({
    source: 'claude_cli_usage',
    model_called: false,
    update: {
      version: 1,
      provider: 'claude',
      observed_at: new Date(now).toISOString(),
      quota: { status: 'error', reason: 'rate_limited', windows: [] },
    },
  });
  const limited = await service.get(claudeProfile, claudeBase(), true);
  assert.equal(calls, 3);
  assert.equal(limited.quota.status, 'error');
  assert.equal(limited.quota.reason, 'rate_limited');
  assert.equal(limited.quota.stale, true);
  assert.equal(limited.quota.windows.find((w) => w.id === 'seven_day')?.used_percent, 40);

  // Background native rate_limit_event immediately clears the old 429 error status and preserves seven_day.
  nativeBase(db, claudeProfile, now);
  now += 1000;
  const eventAt = new Date(now).toISOString();
  const changed = await service.observeNative(
    'native-session',
    {
      version: 1,
      provider: 'claude',
      observed_at: eventAt,
      quota: {
        status: 'available',
        provider_label: 'Claude',
        windows: [
          {
            id: 'five_hour',
            unit: 'percent',
            used_percent: 38,
            window_minutes: 300,
            resets_at: new Date(now + 4 * 3600000).toISOString(),
          },
        ],
      },
    },
    eventAt,
  );
  assert.equal(changed, true);

  const recovered = await service.get(claudeProfile, claudeBase());
  assert.equal(calls, 3, 'complete merged windows stay idle without triggering another background read');
  assert.equal(recovered.quota.status, 'available');
  assert.equal(recovered.quota.reason, undefined);
  assert.equal(recovered.quota.stale, false);
  assert.equal(recovered.quota.observed_at, eventAt);
  assert.equal(recovered.quota.windows.find((w) => w.id === 'five_hour')?.used_percent, 38);
  assert.equal(recovered.quota.windows.find((w) => w.id === 'seven_day')?.used_percent, 40);
  assert.equal(recovered.quota.retry_after, new Date(rateLimitedAt + 120000).toISOString());
});

test('pre-error native snapshots cannot hide authentication failure, but newer native evidence can recover', async t => {
  const db = new DatabaseSync(':memory:'); let now = Date.now();
  const native = nativeBase(db, profile, now);
  const service = new DashboardQuotas(db, {} as Nodes, async () => ({ ...result(now), update: {
    ...result(now).update, quota: { status: 'unavailable', reason: 'auth_required', windows: [] },
  } }), () => now);
  t.after(async () => { await service.close(); db.close(); });
  await service.get(profile, native);
  now += 1000;
  const failed = await service.get(profile, native, true);
  assert.equal(failed.quota.status, 'unavailable');
  assert.equal(failed.quota.reason, 'auth_required');
  assert.equal(failed.quota.observed_at, native.quota.observed_at);
  assert.equal((await service.get(profile, native)).quota.status, 'unavailable');
  now += 1000;
  const fresh = { ...native, quota: { ...native.quota, observed_at: new Date(now).toISOString() } };
  assert.equal((await service.get(profile, fresh)).quota.status, 'available');
});

test('fresh numbers clear old exhaustion while partial same-window unknowns retain their observation', async t => {
  for (const unit of ['percent', 'CNY', 'tokens', 'requests'] as const) {
    const db = new DatabaseSync(':memory:'); let now = Date.now();
    const original = new Date(now).toISOString();
    let window: QuotaReaderResult['update']['quota']['windows'][number] = {
      id: 'quota', unit, ...(unit === 'percent' ? { used_percent: 100 } : { remaining: 0 }), limited: true,
      resets_at: new Date(now + 300000).toISOString(),
    };
    const service = new DashboardQuotas(db, {} as Nodes, async () => ({ ...result(now), update: {
      ...result(now).update, quota: { status: 'available', windows: [window] },
    } }), () => now);
    t.after(async () => { await service.close(); db.close(); });
    await service.get(profile, base(), true);
    now += 5000;
    window = { id: 'quota', unit };
    const partial = await service.get(profile, base(), true);
    assert.equal(partial.quota.windows[0].limited, true);
    assert.equal(partial.quota.observed_at, original);
    now += 5000;
    window = { id: 'quota', unit, ...(unit === 'percent' ? { used_percent: 0 } : { remaining: 7 }) };
    const fresh = await service.get(profile, base(), true);
    assert.equal(fresh.quota.windows[0].limited, undefined, unit);
    assert.equal(fresh.quota.observed_at, new Date(now).toISOString(), 'retained reset metadata is not an old measurement');
    assert.equal(unit === 'percent' ? fresh.quota.windows[0].used_percent : fresh.quota.windows[0].remaining,
      unit === 'percent' ? 0 : 7);
  }
});

test('an explicitly new reset cannot inherit the old exhausted period without a new measurement', async t => {
  const db = new DatabaseSync(':memory:'); let now = Date.now();
  let window: QuotaReaderResult['update']['quota']['windows'][number] = {
    id: 'month', unit: 'requests', remaining: 0, limited: true, resets_at: new Date(now + 60000).toISOString(),
  };
  const service = new DashboardQuotas(db, {} as Nodes, async () => ({ ...result(now), update: {
    ...result(now).update, quota: { status: 'available', windows: [window] },
  } }), () => now);
  t.after(async () => { await service.close(); db.close(); });
  await service.get(profile, base(), true);
  now += 5000;
  window = { id: 'month', unit: 'requests', resets_at: new Date(now + 3600000).toISOString() };
  assert.deepEqual((await service.get(profile, base(), true)).quota.windows, []);
});

test('native updates preserve the explicit query Retry-After across restart', async t => {
  const db = new DatabaseSync(':memory:'); let now = Date.now(), calls = 0;
  const failed: QuotaReaderResult = { ...result(now), retry_after_ms: 120000, update: {
    ...result(now).update, quota: { status: 'error', reason: 'rate_limited', windows: [] },
  } };
  const reader = async () => { calls++; return failed; };
  const service = new DashboardQuotas(db, {} as Nodes, reader, () => now);
  await service.get(profile, base(), true);
  const next = new Date(now + 120000).toISOString();
  now += 1000;
  const native = nativeBase(db, profile, now);
  assert.equal((await service.get(profile, native)).quota.retry_after, next);
  now += 1000;
  native.quota.observed_at = new Date(now).toISOString();
  assert.equal((await service.get(profile, native)).quota.retry_after, next, 'new telemetry does not extend failed-query backoff');
  await service.close();
  const reopened = new DashboardQuotas(db, {} as Nodes, reader, () => now);
  t.after(async () => { await reopened.close(); db.close(); });
  assert.equal((await reopened.get(profile, base())).quota.retry_after, next);
  assert.equal(calls, 1);
});

test('fresh post-reset Claude reading drops expired omitted windows, preserves null resets_at, and is not clobbered by older sessions', async t => {
  const db = new DatabaseSync(':memory:');
  let now = Date.parse('2026-11-17T08:00:00.000Z');
  const claudeProfile = catalogProfileSchema.parse({
    id: 'claude-reset-profile',
    name: 'Claude Code',
    provider: 'claude',
    node_id: 'local',
    executable: process.execPath,
  });
  let next: QuotaReaderResult = {
    source: 'claude_oauth_usage',
    model_called: false,
    update: {
      version: 1,
      provider: 'claude',
      observed_at: new Date(now).toISOString(),
      quota: {
        status: 'available',
        provider_label: 'Claude',
        windows: [
          { id: 'five_hour', unit: 'percent', used_percent: 46, resets_at: '2026-11-17T13:00:00.000Z', window_minutes: 300 },
          { id: 'seven_day', unit: 'percent', used_percent: 51, resets_at: '2026-11-19T02:00:00.000Z', window_minutes: 10080 },
          { id: 'seven_day_fable', scope: 'Fable', unit: 'percent', used_percent: 0, resets_at: '2026-11-19T02:00:00.000Z', window_minutes: 10080 },
          { id: 'extra_usage', unit: 'percent', enabled: false },
        ],
      },
    },
  };
  const service = new DashboardQuotas(db, {} as Nodes, async () => next, () => now);
  t.after(async () => { await service.close(); db.close(); });
  await service.get(claudeProfile, { ...base(), provider: 'claude' }, true);

  // One day later, a native session reports 91% / 55% (without extra_usage / seven_day_fable).
  now = Date.parse('2026-11-18T12:08:26.000Z');
  const oldSession = nativeBase(db, claudeProfile, now);
  oldSession.quota = {
    ...oldSession.quota,
    status: 'available',
    provider_label: 'Claude',
    observed_at: new Date(now).toISOString(),
    windows: [
      { id: 'five_hour', unit: 'percent', used_percent: 91, resets_at: '2026-11-18T14:50:00.000Z', window_minutes: 300 },
      { id: 'seven_day', unit: 'percent', used_percent: 55, resets_at: '2026-11-19T02:00:00.000Z', window_minutes: 10080 },
    ],
  };
  const afterSession = await service.get(claudeProfile, oldSession);
  assert.equal(afterSession.quota.observed_at, '2026-11-18T12:08:26.000Z', 'native telemetry advances observed_at even when retaining extra_usage');

  // After all windows reset, the live account query returns fresh 0% with resets_at: null and omits expired seven_day_fable.
  now = Date.parse('2026-11-19T10:41:01.000Z');
  next = {
    source: 'claude_oauth_usage',
    model_called: false,
    update: {
      version: 1,
      provider: 'claude',
      observed_at: new Date(now).toISOString(),
      quota: {
        status: 'available',
        provider_label: 'Claude',
        windows: [
          { id: 'five_hour', unit: 'percent', used_percent: 0, resets_at: null, window_minutes: 300 },
          { id: 'seven_day', unit: 'percent', used_percent: 0, resets_at: null, window_minutes: 10080 },
          { id: 'extra_usage', unit: 'percent', enabled: false },
        ],
      },
    },
  };
  const refreshed = await service.get(claudeProfile, oldSession, true);
  assert.equal(refreshed.quota.observed_at, '2026-11-19T10:41:01.000Z');
  assert.deepEqual(
    refreshed.quota.windows.map((w) => ({ id: w.id, used_percent: w.used_percent, resets_at: w.resets_at, enabled: w.enabled })),
    [
      { id: 'five_hour', used_percent: 0, resets_at: null, enabled: undefined },
      { id: 'seven_day', used_percent: 0, resets_at: null, enabled: undefined },
      { id: 'extra_usage', used_percent: undefined, resets_at: undefined, enabled: false },
    ],
  );
});

test('remote Antigravity uses a 5-minute idle cadence while local Antigravity uses 10 minutes and manual refresh stays immediate', async t => {
  const db = new DatabaseSync(':memory:');
  const nodes = new Nodes(db);
  nodes.register({
    id: 'win-ag',
    name: 'School Windows',
    host: '192.0.2.10',
    username: 'atk',
    host_key_sha256: 'SHA256:' + 'A'.repeat(43),
    remote_platform: 'windows',
    remote_root: 'C:/Users/atk/.crossnode',
    remote_node: 'C:/Program Files/nodejs/node.exe',
  });
  let now = Date.parse('2026-11-22T02:00:00.000Z');
  let remoteCalls = 0, localCalls = 0;
  const agResult = (): QuotaReaderResult => ({
    source: 'antigravity_cli',
    model_called: false,
    update: {
      version: 1,
      provider: 'antigravity',
      observed_at: new Date(now).toISOString(),
      quota: {
        status: 'available',
        provider_label: 'Antigravity',
        windows: [{ id: 'five_hour', scope: 'Gemini', unit: 'percent', used_percent: 15, window_minutes: 300 }],
      },
    },
  });
  const remoteAg = catalogProfileSchema.parse({
    id: 'ag-remote',
    name: 'School AG',
    provider: 'antigravity',
    node_id: 'win-ag',
    executable: 'C:/Users/atk/AppData/Local/Programs/Antigravity/bin/agy.cmd',
  });
  const localAg = catalogProfileSchema.parse({
    id: 'ag-local',
    name: 'Local AG',
    provider: 'antigravity',
    node_id: 'local',
    executable: process.execPath,
  });
  const reader = async (p: typeof remoteAg) => {
    if (p.node_id === 'local') localCalls++; else remoteCalls++;
    return agResult();
  };
  const service = new DashboardQuotas(db, nodes, reader, () => now);
  t.after(async () => { await service.close(); nodes.close(); db.close(); });
  const agBase = () => ({ ...base(), provider: 'antigravity' as const });

  const firstRemote = await service.get(remoteAg, agBase(), true);
  assert.equal(remoteCalls, 1);
  assert.equal(firstRemote.quota.stale, false);
  assert.equal(firstRemote.quota.retry_after, new Date(now + 5 * 60000).toISOString());

  // 4m59s later: no automatic remote re-poll yet, and reading stays fresh.
  now += 5 * 60000 - 1000;
  const beforeDue = await service.get(remoteAg, agBase());
  assert.equal(remoteCalls, 1);
  assert.equal(beforeDue.quota.stale, false);

  // Explicit manual refresh still succeeds immediately past the 5s click cooldown.
  await service.get(remoteAg, agBase(), true);
  assert.equal(remoteCalls, 2);

  // After a full 5-minute interval, automatic background refresh triggers.
  now += 5 * 60000;
  await service.get(remoteAg, agBase());
  assert.equal(remoteCalls, 3);
  await new Promise(resolve => setImmediate(resolve));

  // Local Antigravity uses a gentler 10-minute idle cadence (matching Claude) so background
  // polls do not spawn agy.exe acp every ~75s, while manual refresh remains immediate.
  const firstLocal = await service.get(localAg, agBase(), true);
  assert.equal(localCalls, 1);
  assert.equal(firstLocal.quota.retry_after, new Date(now + 10 * 60000).toISOString());
  now += 60000;
  await service.get(localAg, agBase());
  assert.equal(localCalls, 1);
  now += 9 * 60000;
  await service.get(localAg, agBase());
  assert.equal(localCalls, 2);
});

test('native quota observations from Swarm sessions match despite runtime.swarm metadata', async t => {
  const db = new DatabaseSync(':memory:');
  const now = Date.now();
  const selected = { ...profile, provider: 'codex' as const };
  const native = nativeBase(db, selected, now);
  const existing = JSON.parse(
    String(db.prepare('SELECT agent_profile_json FROM agent_sessions WHERE id=?').get('native-session')!.agent_profile_json),
  );
  existing.runtime = { ...existing.runtime, swarm: { role: 'coordinator', disable_native_subagents: true } };
  db.prepare('UPDATE agent_sessions SET agent_profile_json=? WHERE id=?').run(
    JSON.stringify(existing),
    'native-session',
  );
  const service = new DashboardQuotas(
    db,
    {} as Nodes,
    async () => ({
      source: 'unavailable',
      model_called: false,
      update: {
        version: 1,
        provider: 'codex',
        observed_at: new Date(now - 5000).toISOString(),
        quota: { status: 'unavailable', reason: 'not_reported', windows: [] },
      },
    }),
    () => now,
  );
  t.after(async () => {
    await service.close();
    db.close();
  });
  const snapshot = await service.get(selected, native, true);
  assert.equal(snapshot.quota.windows.length, 1);
  assert.equal(snapshot.quota.windows[0].used_percent, 12);
});
