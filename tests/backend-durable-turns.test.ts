import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {Backend} from '../packages/coordinator/src/backend.ts';
import {CrossnodeError} from '../packages/contracts/src/index.ts';

function fixture(t:TestContext){
  const record={session_id:'original-turn',conversation_id:'chat',node_id:'remote',project_id:'project'};
  const backend=Object.create(Backend.prototype) as any;
  backend.closing=false;backend.shutdownAbort=new AbortController();backend.durableReconciliations=new Map();backend.durableObservers=new Map();
  backend.hosts=new Map();
  backend.config=()=>({workspace:{id:'project'},state_dir:'unused-fixture-state'});
  let pending=true,cancelling=false,manual=false,reads=0,stops=0,confirmed=0,revocations=0,interruptions=0;
  let observe:(input:any)=>Promise<void>=async()=>{pending=false;};
  let cancel:()=>Promise<void>=async()=>{};
  backend.nodes={poolStatus:()=>({manually_stopped:manual})};
  backend.sessions={live:new Map(),pendingDurableTurns:(node?:string)=>pending&&(!node||node===record.node_id)?[record]:[],
    prepareDurableImages:()=>{},finishDurableImages:async()=>{},
    durableCancellationPending:()=>cancelling,durableCursor:()=>({seq:20,offset:12345}),get:()=>({provider:'claude'}),
    durableConnection:()=>{},reconcileDurableFrame:()=>{},
    confirmDurableCancellation:(saved:unknown)=>{assert.equal(saved,record);assert.ok(stops>0);confirmed++;pending=false;},
    markDurableRuntimeInterrupted:(saved:unknown,reason:string)=>{assert.equal(saved,record);assert.equal(reason,'OWNED_RUNTIME_STOPPED');interruptions++;pending=false;},
    conversationRuntimes:{
      observeDurableTurn:async(saved:unknown,options:any)=>{
        reads++;assert.equal(saved,record);assert.deepEqual(options.cursor,{seq:20,offset:12345});
        assert.equal(options.hostPort,undefined);assert.equal(options.bootstrap,undefined);await observe(options);
      },
      cancelDurableTurn:async(saved:unknown,provider:string,signal:AbortSignal)=>{
        stops++;assert.equal(saved,record);assert.equal(provider,'claude');assert.equal(signal,backend.shutdownAbort.signal);await cancel();
      },
      verifyDurableTurnStopped:async()=>({stopped:false,reason:'REMOTE_RUNTIME_UNCONFIRMED'}),
      run:async()=>{throw Error('Restart observation must not replay a prompt or launch a CLI');},
    },
  };
  const drain=async()=>{await Promise.all([...backend.durableReconciliations.values()]);await nextTurn();};
  t.after(async()=>{backend.closing=true;backend.shutdownAbort.abort();await drain();});
  return {backend,record,drain,start:(node='remote')=>backend.reconcilePendingDurableTurns(node),
    observe:(fn:typeof observe)=>observe=fn,cancel:(fn:typeof cancel)=>cancel=fn,
    cancelling:()=>{cancelling=true;},pending:(v:boolean)=>pending=v,manual:()=>manual=true,
    counts:()=>({reads,stops,confirmed,revocations}),interruptions:()=>interruptions};
}

test('restart observation is single-flight and receives only the saved identity and cursor',async t=>{
  const f=fixture(t);let finish!:()=>void;
  f.observe(async()=>{await new Promise<void>(resolve=>finish=resolve);f.pending(false);});
  f.start();f.start();f.start();assert.equal(f.counts().reads,1);assert.equal(f.backend.durableReconciliations.size,1);
  finish();await f.drain();assert.deepEqual(f.counts(),{reads:1,stops:0,confirmed:0,revocations:0});
  f.start();await f.drain();assert.equal(f.counts().reads,1);
});

test('a live session keeps its existing observer instead of duplicating restart recovery',async t=>{
  const f=fixture(t);f.backend.sessions.live.set(f.record.session_id,{});f.start();await f.drain();assert.equal(f.counts().reads,0);
});

for(const code of ['NODE_CONFIG_CHANGED','VERSION_CONFLICT','RUNTIME_JOURNAL_GAP','NATIVE_SESSION_MISMATCH'])
test('restart recovery stops on '+code+' without replay, cancellation or granting tools',async t=>{
  const f=fixture(t);f.observe(async()=>{throw new CrossnodeError(code,'Fixture ownership refusal');});
  f.start();await f.drain();assert.deepEqual(f.counts(),{reads:1,stops:0,confirmed:0,revocations:0});
});

test('an undelivered owner stop stays pending and cannot manufacture cancellation confirmation',async t=>{
  const f=fixture(t);f.cancelling();
  f.cancel(async()=>{f.backend.shutdownAbort.abort();throw new CrossnodeError('RUNTIME_TERMINATION_UNCONFIRMED','Fixture server unreachable');});
  f.start();await f.drain();assert.deepEqual(f.counts(),{reads:0,stops:1,confirmed:0,revocations:0});
  assert.equal(f.backend.sessions.durableCancellationPending(),true);
});

test('saved explicit stop is delivered before draining output and confirming an already stopped worker',async t=>{
  const f=fixture(t);f.cancelling();let cancelled=false;
  f.cancel(async()=>{cancelled=true;});
  f.observe(async()=>{assert.equal(cancelled,true);throw new CrossnodeError('RUNTIME_TRANSPORT_LOST','Owned stopped worker journal is drained');});
  f.start();await f.drain();assert.deepEqual(f.counts(),{reads:1,stops:1,confirmed:1,revocations:0});
});

test('a cancellation request interrupts only its read-only observer and immediately sends the owned stop',async t=>{
  const f=fixture(t);
  f.observe(async options=>{
    if(f.counts().reads===1)await new Promise<void>((_resolve,reject)=>options.signal.addEventListener('abort',()=>reject(new CrossnodeError('CANCELLED','Observer detached')),{once:true}));
    else {assert.equal(f.counts().stops,1);f.pending(false);}
  });
  f.start();assert.equal(f.counts().reads,1);f.cancelling();
  f.backend.durableObservers.get(f.record.session_id).abort();
  f.start();await f.drain();assert.equal(f.counts().stops,1);assert.equal(f.counts().reads,2);assert.equal(f.counts().confirmed,0);
});

test('a stopped observer needs independent process proof before recording an interrupted task',async t=>{
  const f=fixture(t);f.observe(async()=>{throw new CrossnodeError('RUNTIME_TRANSPORT_LOST','Fixture worker exited without result');});
  f.backend.sessions.conversationRuntimes.verifyDurableTurnStopped=async(saved:unknown,provider:string)=>{
    assert.equal(saved,f.record);assert.equal(provider,'claude');return {stopped:true,reason:'OWNED_RUNTIME_STOPPED'};
  };
  f.start();await f.drain();assert.equal(f.interruptions(),1);assert.equal(f.counts().stops,0);assert.equal(f.counts().confirmed,0);
});

test('unconfirmed process absence retains the original pending turn without fabricating a terminal result',async t=>{
  const f=fixture(t);f.observe(async()=>{throw new CrossnodeError('RUNTIME_TRANSPORT_LOST','Fixture observer stopped');});
  f.backend.sessions.conversationRuntimes.verifyDurableTurnStopped=async()=>{
    f.backend.shutdownAbort.abort();return {stopped:false,reason:'REMOTE_RUNTIME_UNCONFIRMED'};
  };
  f.start();await f.drain();assert.equal(f.interruptions(),0);assert.equal(f.counts().confirmed,0);assert.equal(f.backend.sessions.pendingDurableTurns().length,1);
});

test('manual node disconnect and unrelated node triggers do not observe or send a saved stop',async t=>{
  const f=fixture(t);f.start('local');f.start('other');f.manual();f.cancelling();f.start();await f.drain();
  assert.deepEqual(f.counts(),{reads:0,stops:0,confirmed:0,revocations:0});
});

test('reopening a project host revokes restart-detached authority while leaving an active same-Host grant intact',()=>{
  const backend=Object.create(Backend.prototype) as any,seen:string[]=[];
  backend.db={prepare:(sql:string)=>({all:()=>sql.includes('detached_by_restart')?[{grant_id:'old-detached-grant'}]:[]})};
  const host = {
    config: { workspace: { id: 'project' }, grants: [{ id: 'old-detached-grant' }, { id: 'live-grant' }] },
    store: { transaction: (run: () => void) => run(), revoke: (grant: string) => seen.push(grant) },
  };
  backend.revokeUncertainSessions(host);assert.deepEqual(seen,['old-detached-grant']);
});

test('restart defers the worker terminal until recovered output images have drained',async t=>{
 const f=fixture(t),order:string[]=[];let release!:()=>void,started!:()=>void;
 const entered=new Promise<void>(resolve=>{started=resolve;});
 f.backend.sessions.prepareDurableImages=(_record:any,host:any)=>{assert.equal(host.config.workspace.id,'project');order.push('prepare-with-saved-config');};
 f.backend.sessions.finishDurableImages=async()=>{order.push('flush');started();await new Promise<void>(resolve=>{release=resolve;});};
 f.backend.sessions.reconcileDurableFrame=(_record:any,frame:any)=>{order.push(frame.type);if(frame.type==='crossnode.runtime.done')f.pending(false);};
 f.observe(async options=>{options.onFrame({type:'crossnode.runtime.event',id:f.record.session_id,event:{method:'crossnode/imageOutput'}},{seq:21,offset:14000});options.onFrame({type:'crossnode.runtime.done',id:f.record.session_id,status:'completed'},{seq:22,offset:15000});});
 f.start();await entered;assert.deepEqual(order,['prepare-with-saved-config','crossnode.runtime.event','flush']);
 release();await f.drain();assert.equal(order.at(-1),'crossnode.runtime.done');
});

test('restart observation revokes the detached remote tool endpoint when detached_by_restart is set',async t=>{
 const f=fixture(t);let sawRevoke:boolean|undefined;
 f.backend.sessions.durableTurnDetachedByRestart=()=>true;
 f.observe(async options=>{sawRevoke=options.revokeEndpoint;f.pending(false);});
 f.start();await f.drain();assert.equal(sawRevoke,true);
});

for (const code of ['ENOENT', 'NOT_FOUND', 'RUNTIME_TERMINATED']) {
  test('terminal observer failure ' + code + ' ends reconnect without a false stop receipt', { timeout: 3000 }, async t => {
    const f = fixture(t);
    const lost: string[] = [];
    f.backend.sessions.markDurableObservationLost = (record: unknown, reason: string) => {
      assert.equal(record, f.record);
      lost.push(reason);
      f.pending(false);
    };
    f.observe(async () => {
      if (code === 'ENOENT') throw Object.assign(new Error('Missing runner'), { code });
      throw new CrossnodeError(code, 'Saved target gone');
    });
    f.start();
    await f.drain();
    f.start();
    await f.drain();
    assert.deepEqual(lost, [code]);
    assert.equal(f.counts().reads, 1);
    assert.equal(f.interruptions(), 0);
    assert.equal(f.counts().confirmed, 0);
  });
}

test('missing runner stops a disconnected observer even when the transport is retrying internally', { timeout: 3000 }, async t => {
  const f = fixture(t);
  Object.assign(f.record, { runner: '/owned/runtime-bundles/old/runner.mjs' });
  f.backend.sessions.conversationRuntimes.durableRunnerMissing = async () => true;
  f.backend.sessions.conversationRuntimes.verifyDurableTurnStopped = async () => ({ stopped: true, reason: 'OWNED_RUNTIME_STOPPED' });
  f.observe(async options => {
    options.onConnection(false);
    await new Promise<void>((_, reject) => options.signal.addEventListener('abort', () =>
      reject(new CrossnodeError('CANCELLED', 'Detached'))));
  });
  f.start();
  await f.drain();
  assert.equal(f.interruptions(), 1);
  assert.equal(f.counts().stops, 0);
});

test('a local missing file during preparation cannot interrupt a remote turn', async t => {
  const f = fixture(t);
  f.backend.sessions.prepareDurableImages = () => {
    f.backend.shutdownAbort.abort();
    throw Object.assign(new Error('missing local image'), { code: 'ENOENT' });
  };
  f.start();
  await f.drain();
  assert.equal(f.backend.sessions.pendingDurableTurns().length, 1);
  assert.equal(f.counts().reads, 0);
});
