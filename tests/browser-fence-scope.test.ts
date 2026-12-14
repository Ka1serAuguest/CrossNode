import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createFixture } from '../scripts/fixture.ts';
import { Host } from '../packages/p0-host/src/host.ts';
import { Store } from '../packages/p0-host/src/store.ts';
import { CrossnodeError } from '../packages/contracts/src/index.ts';
import type { ToolName } from '../packages/contracts/src/index.ts';
import { hash, tokenHash } from '../packages/p0-host/src/hash.ts';

async function setup(t: TestContext) {
  const parent=await fs.mkdtemp(path.join(os.tmpdir(),'crossnode-browser-fence-'));
  const f=await createFixture(path.join(parent,'fixture'));
  f.config.grants[0].permission_mode='full_access';
  const otherToken='other-fixture-token-'.repeat(3);
  f.config.grants.push({...f.config.grants[0],id:'other-grant',session_id:'other-session',token_hash:tokenHash(otherToken)});
  const host=await Host.open(f.config);
  t.after(async()=>{await host.close();assert.equal(path.dirname(await fs.realpath(parent)),await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(parent).startsWith('crossnode-browser-fence-'));await fs.rm(parent,{recursive:true});});
  const call=async(tool:ToolName,args:Record<string,unknown>)=>(await host.invoke(f.token,{protocol_version:'0.1',tool,arguments:args}) as {data:any}).data;
  const otherCall=async(tool:ToolName,args:Record<string,unknown>)=>(await host.invoke(otherToken,{protocol_version:'0.1',tool,arguments:args}) as {data:any}).data;
  return {...f,host,call,otherCall};
}

for (const tool of ['browser_action', 'browser_batch'] as const) {
  test(tool + ' returns live prompt text only on fresh success', async (t) => {
    const f = await setup(t);
    const value = '请生成一张图片 with flowers';
    const step = { action: 'fill', selector: 'textarea', value };
    const args = {
      browser_id: 'tab-test', idempotency_key: 'live-prompt',
      ...(tool === 'browser_action' ? step : { steps: [step] }),
    };
    f.host.scopedResourceTool = async () => ({ diff: value });
    const fresh = await f.call(tool, args);
    assert.equal(fresh.status, 'succeeded');
    assert.deepEqual(fresh.result, { diff: value });
    const masked = { diff: '[REDACTED]' };
    assert.deepEqual(f.host.store.localGet(fresh.id).result, masked);
    const row = f.host.store.db.prepare('SELECT result_json FROM operations WHERE id=?').get(fresh.id);
    assert.deepEqual(JSON.parse(String(row?.result_json)), masked);
    assert.deepEqual((await f.call(tool, args)).result, masked);
  });
}

test('unknown public page opening preserves evidence without blocking subsequent opens, local edits, or commands',async t=>{
  const f=await setup(t);let calls=0;
  f.host.scopedResourceTool=async(_grant,_tool,args,beforeNavigate)=>{
    await beforeNavigate?.();calls++;
    if(args.url==='https://example.com/failed')throw new CrossnodeError('BROWSER_EFFECT_UNKNOWN','Fixture navigation failed after it began.');
    return {ok:true};
  };
  const args={url:'https://example.com/failed',idempotency_key:'open-original'};
  const first=await f.call('browser_open',args);
  assert.equal(first.status,'unknown');assert.equal(first.result.error.code,'BROWSER_EFFECT_UNKNOWN');
  const info=await f.call('workspace_info',{});
  assert.equal(info.recovery.blocked,false);assert.deepEqual(info.recovery.blocking_operations,[]);
  const same=await f.call('browser_open',args);assert.equal(same.id,first.id);assert.equal(same.status,'unknown');assert.equal(calls,1);
  const retryWithNewKey=await f.call('browser_open',{...args,idempotency_key:'new-key'});
  assert.equal(retryWithNewKey.status,'unknown');assert.equal(retryWithNewKey.result.error.code,'BROWSER_EFFECT_UNKNOWN');assert.equal(calls,2);
  const crossGrant=await f.otherCall('browser_open',{...args,url:args.url+'#another-fragment',idempotency_key:'new-grant'});
  assert.equal(crossGrant.status,'succeeded');assert.equal(calls,3);
  const other=await f.call('browser_open',{url:'https://example.org/other',idempotency_key:'other-page'});
  assert.equal(other.status,'succeeded');assert.equal(calls,4);
  const differentQuery=await f.call('browser_open',{url:'https://example.com/failed?q=2',idempotency_key:'other-query'});
  assert.equal(differentQuery.status,'succeeded');assert.equal(calls,5);
  const edited=await f.call('changes_apply',{idempotency_key:'edit',files:[{path:'arithmetic.mjs',
    expected_hash:hash('export function sum(a, b) { return a - b; }\n'),content:'updated\n'}]});
  assert.equal(edited.status,'succeeded');assert.equal(await fs.readFile(path.join(f.root,'arithmetic.mjs'),'utf8'),'updated\n');
  const command=await f.call('commands_start',{profile_id:'probe',idempotency_key:'command'});
  assert.notEqual(command.status,'failed');
  for(let i=0;i<200&&['running','accepted'].includes(f.host.store.localGet(command.id).status);i++)await new Promise(r=>setTimeout(r,25));
  assert.equal(f.host.store.localGet(command.id).status,'succeeded');
  assert.equal(f.host.store.localGet(first.id).status,'unknown');assert.equal(f.host.store.reconciliation(first.id),null);
});

test('concurrent browser_open attempt is not fenced by another unknown navigation failure',async t=>{
  const f=await setup(t);let unblock!:()=>void,entered!:()=>void;const enteredPromise=new Promise<void>(r=>entered=r),barrier=new Promise<void>(r=>unblock=r);
  let calls=0;
  f.host.scopedResourceTool=async(_grant,_tool,args,before)=>{
    if(args.idempotency_key==='second'){entered();await barrier;}
    await before?.();calls++;
    throw new CrossnodeError('BROWSER_EFFECT_UNKNOWN','Fixture navigation failed.');
  };
  const second=f.call('browser_open',{url:'https://example.com/failed',idempotency_key:'second'});await enteredPromise;
  const first=await f.call('browser_open',{url:'https://example.com/failed',idempotency_key:'first'});
  assert.equal(first.status,'unknown');unblock();const result=await second;
  assert.equal(result.status,'unknown');assert.equal(result.result.error.code,'BROWSER_EFFECT_UNKNOWN');assert.equal(calls,2);
  assert.equal((await f.call('workspace_info',{})).recovery.blocked,false);
});

test('uncertain browser and local mutations preserve evidence and accept explicit reconciliation without blocking compact',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  for(const [tool,args,result,status] of [
    ['browser_open',{url:'http://127.0.0.1:3000/',idempotency_key:'local'},'BROWSER_EFFECT_UNKNOWN','unknown'],
    ['browser_open',{url:'http://192.168.1.9/',idempotency_key:'private'},'BROWSER_EFFECT_UNKNOWN','unknown'],
    ['browser_open',{url:'file:///tmp/x',idempotency_key:'file'},'BROWSER_EFFECT_UNKNOWN','unknown'],
    ['browser_open',{url:'https://example.com/',service_id:'registered',idempotency_key:'service'},'BROWSER_EFFECT_UNKNOWN','unknown'],
    ['browser_open',{idempotency_key:'missing'},'BROWSER_EFFECT_UNKNOWN','unknown'],
    ['browser_open',{url:'https://example.com/',idempotency_key:'transport'},'TRANSPORT_UNKNOWN','unknown'],
    ['browser_open',{url:'https://example.com/',idempotency_key:'partial'},'BROWSER_EFFECT_UNKNOWN','partial'],
    ['browser_action',{idempotency_key:'action'},'BROWSER_EFFECT_UNKNOWN','unknown'],
    ['browser_navigate',{idempotency_key:'navigate'},'BROWSER_EFFECT_UNKNOWN','unknown'],
    ['commands_exec',{idempotency_key:'command'},'TRANSPORT_UNKNOWN','unknown'],
    ['mcp_call',{idempotency_key:'mcp'},'MCP_EFFECT_UNKNOWN','unknown'],
  ] as const){
    const op=store.create('g',tool,args.idempotency_key,args).operation;
    store.finish(op.id,status,{error:{code:result,message:'Fixture error.'},files:[]});
    assert.equal(store.localGet(op.id).status,status,tool+' '+args.idempotency_key);
    assert.equal(store.reconciliation(op.id),null);
    assert.equal(store.hasBlockingOperationsForCompact('g'),false);
    store.reconcile(op.id,'fixture-hash','Fixture reconciliation',{});
    assert.equal(store.reconciliation(op.id)?.inspection_hash,'fixture-hash');
    assert.equal(store.localGet(op.id).status,status);
  }
  const op=store.create('g','browser_open','with-files',{url:'https://example.com/',idempotency_key:'with-files'}).operation;
  store.finish(op.id,'unknown',{error:{code:'BROWSER_EFFECT_UNKNOWN',message:'Fixture error.'},files:[{path:'x'}]});
  assert.equal(store.reconciliation(op.id),null);
  store.reconcile(op.id,'fixture-hash','Fixture reconciliation',{});
  assert.equal(store.reconciliation(op.id)?.inspection_hash,'fixture-hash');
  const recorded=store.create('g','browser_open','recorded-file',{url:'https://example.com/',idempotency_key:'recorded-file'}).operation;
  store.finish(recorded.id,'unknown',{error:{code:'BROWSER_EFFECT_UNKNOWN',message:'Fixture error.'},files:[]});
  store.db.prepare('INSERT INTO file_changes(operation_id,path,before_bytes,after_hash,status) VALUES(?,?,?,?,?)').run(recorded.id,'x',null,'hash','prepared');
  assert.equal(store.changes(recorded.id).length,1);
  assert.equal(store.hasBlockingOperationsForCompact('g'),false);
  store.reconcile(recorded.id,'fixture-hash','Fixture reconciliation',{});
  assert.equal(store.reconciliation(recorded.id)?.inspection_hash,'fixture-hash');
  const malformed=store.create('g','browser_open','malformed',{url:'https://example.com/',idempotency_key:'malformed'}).operation;
  store.finish(malformed.id,'unknown',{error:{code:'BROWSER_EFFECT_UNKNOWN',message:'Fixture error.'},files:[]});
  store.db.prepare('UPDATE operation_requests SET payload_json=? WHERE operation_id=?').run('{bad json',malformed.id);
  assert.equal(store.localGet(malformed.id).status,'unknown');
  assert.equal(store.reconciliation(malformed.id),null);
  assert.equal(store.hasBlockingOperationsForCompact('g'),false);
});

test('unknown public navigation with unconfirmed browser cleanup preserves evidence without blocking edits',async t=>{
  const f=await setup(t);
  f.host.scopedResourceTool=async(_grant,_tool,_args,before)=>{
    await before?.();
    throw new CrossnodeError('BROWSER_EFFECT_UNKNOWN',
      'The browser may have loaded the page before startup failed. Inspect the page before retrying. Browser cleanup could not be confirmed.');
  };
  const first=await f.call('browser_open',{url:'https://example.com/failed',idempotency_key:'cleanup-unconfirmed'});
  assert.equal(first.status,'unknown');
  assert.equal((await f.call('workspace_info',{})).recovery.blocked,false);
  const edit=await f.call('changes_apply',{idempotency_key:'allowed-edit',files:[{path:'arithmetic.mjs',
    expected_hash:hash('export function sum(a, b) { return a - b; }\n'),content:'allowed-write\n'}]});
  assert.equal(edit.status,'succeeded');
  assert.equal(await fs.readFile(path.join(f.root,'arithmetic.mjs'),'utf8'),'allowed-write\n');
  assert.equal(f.host.store.localGet(first.id).status,'unknown');assert.equal(f.host.store.reconciliation(first.id),null);
});

test('previously recorded public browser failures remain unreconciled without blocking compact',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const old=store.create('g','browser_open','old-public',{url:'https://example.org/',idempotency_key:'old-public'}).operation;
  store.finish(old.id,'unknown',{error:{code:'BROWSER_EFFECT_UNKNOWN',message:'The browser may have loaded the page before startup failed. Inspect the page before retrying.'},files:[]});
  assert.equal(store.localGet(old.id).status,'unknown');assert.equal(store.reconciliation(old.id),null);
  const incomplete=store.create('g','browser_open','missing-message',{url:'https://example.com/',idempotency_key:'missing-message'}).operation;
  store.finish(incomplete.id,'unknown',{error:{code:'BROWSER_EFFECT_UNKNOWN'},files:[]});
  assert.equal(store.localGet(incomplete.id).status,'unknown');assert.equal(store.reconciliation(incomplete.id),null);
  assert.equal(store.hasBlockingOperationsForCompact('g'),false);
});
