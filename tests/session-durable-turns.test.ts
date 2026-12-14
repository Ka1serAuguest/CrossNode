import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {Sessions,type SessionDurableTurn} from '../packages/coordinator/src/sessions.ts';
import {Nodes,nodeRuntimeHash} from '../packages/coordinator/src/nodes.ts';
import {hash,canonical} from '../packages/p0-host/src/hash.ts';
import {ConversationBranches,originalConversationBranchId} from '../packages/coordinator/src/conversation-branches.ts';

function fixture(t:TestContext, priorTurn=false,provider:'claude'|'codex'|'antigravity'='claude',nativeGoal=false,cc=false){
  const db=new DatabaseSync(':memory:'),nodes=new Nodes(db);
  nodes.register({id:'remote',name:'Private fixture',host:'invalid.test',username:'root',execution_user:'dev',
    host_key_sha256:'SHA256:'+'a'.repeat(43),remote_root:'/owned'});
  const sessions=new Sessions(db,nodes),owned=[sessions];
  t.after(async()=>{for(const instance of owned){instance.live.clear();await instance.close();}nodes.close();db.close();});
  db.exec(`CREATE TABLE conversations(id TEXT PRIMARY KEY,project_id TEXT,agent_profile_id TEXT,deleted_at TEXT,archived_at TEXT);
    CREATE TABLE conversation_turns(sequence INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE,conversation_id TEXT,kind TEXT,grant_id TEXT,context_reset INTEGER,status TEXT,context_json TEXT);
    CREATE TABLE fixture_projection(seq INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT,payload_json TEXT);`);
  const at='2026-11-08T01:00:00.000Z',nodeHash=nodeRuntimeHash(nodes.config('remote'));
  db.prepare('INSERT INTO agent_sessions(id,project_id,node_id,grant_id,provider,key,request_hash,request_json,status,native_session_id,created_at,updated_at,runtime_directory,node_runtime_hash,agent_profile_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('turn','project','remote','original-grant',provider,'same-prompt-key','accepted-request-hash',JSON.stringify({prompt:'Never replay this accepted input',timeout_ms:null,
      ...(nativeGoal?{native_goal:'Finish the original task',native_goal_id:'goal-original'}:{})}),
      'running','native-original',at,at,'/owned/private-runtime',nodeHash,JSON.stringify({profile_id:'profile'}));
  db.prepare('INSERT INTO conversations VALUES(?,?,?,NULL,NULL)').run('chat','project','profile');
  if(priorTurn) db.prepare('INSERT INTO conversation_turns(id,conversation_id,status,context_json) VALUES(?,?,?,?)').run('prior','chat','succeeded','{}');
  db.prepare('INSERT INTO conversation_turns(id,conversation_id,kind,grant_id,context_reset,status,context_json) VALUES(?,?,?,?,?,?,?)')
    .run('turn','chat','message','original-grant',0,'running','{}');
  const record:SessionDurableTurn={session_id:'turn',conversation_id:'chat',project_id:'project',node_id:'remote',node_runtime_hash:nodeHash,
    runtime_directory:'/owned/private-runtime',lease_sha256:'f'.repeat(64),runner:'/owned/bundles/crossnode-persistent-session.mjs',
    mcpScript:'/owned/bundles/crossnode-mcp.mjs',created_at:at};
  if(cc) db.exec("ALTER TABLE conversation_turns ADD COLUMN compact_mode TEXT; UPDATE conversation_turns SET kind='compact',compact_mode='crossnode_cc' WHERE id='turn'");
  sessions.registerDurableTurn(record,{seq:7,offset:1500});
  const row=()=>db.prepare("SELECT * FROM agent_sessions WHERE id='turn'").get()!;
  const events=()=>db.prepare("SELECT kind,payload_json FROM session_events WHERE session_id='turn' ORDER BY seq").all();
  const frame=(event:Record<string,unknown>)=>({type:'crossnode.runtime.event',id:'turn',event});
  return {db,nodes,sessions,record,row,events,frame,restart:()=>{sessions.scheduler.close();const next=new Sessions(db,nodes);owned.push(next);return next;}};
}

const savedBinding = (db: DatabaseSync) => JSON.parse(String(db.prepare("SELECT binding_json FROM session_durable_turns WHERE session_id='turn'").get()!.binding_json));

test('restart replay preserves a correlated native API failure reason without changing context or granting tools',t=>{
  const f=fixture(t),next=f.restart();
  next.reconcileDurableFrame(f.record,f.frame({type:'assistant',session_id:'native-original',user_message_uuids:['input'],
    is_api_error_message:true,error:'authentication_failed'}),{seq:8,offset:1700});
  next.reconcileDurableFrame(f.record,f.frame({type:'result',subtype:'success',is_error:true,terminal_reason:'api_error',
    session_id:'native-original',user_message_uuids:['input'],result:'Failed to authenticate: OAuth session expired and could not be refreshed'}),{seq:9,offset:1900});
  next.reconcileDurableFrame(f.record,{type:'crossnode.runtime.done',id:'turn',status:'failed'},{seq:10,offset:2100});
  const result=JSON.parse(String(f.row().result_json));
  assert.equal(f.row().status,'failed');assert.equal(result.error.code,'CLAUDE_AUTHENTICATION_FAILED');
  assert.match(result.error.message,/OAuth.*刷新失败/);assert.deepEqual(result.error,result.final_event.error);
  assert.equal(f.row().native_session_id,'native-original');assert.equal(f.row().grant_id,'original-grant');
  assert.equal(result.durable_recovery.tool_authorization_restored,false);assert.equal(result.durable_recovery.replay_previous_prompt,false);
});

test('replayed success cannot inherit a previous native API error or its failure label',t=>{
  const f=fixture(t);
  f.sessions.reconcileDurableFrame(f.record,f.frame({type:'assistant',session_id:'native-original',user_message_uuids:['input'],
    is_api_error_message:true,error:'authentication_failed'}),{seq:8,offset:1700});
  f.sessions.reconcileDurableFrame(f.record,f.frame({type:'result',subtype:'success',is_error:false,
    session_id:'native-original',user_message_uuids:['input']}),{seq:9,offset:1900});
  f.sessions.reconcileDurableFrame(f.record,{type:'crossnode.runtime.done',id:'turn',status:'completed'},{seq:10,offset:2100});
  assert.equal(f.row().status,'succeeded');assert.equal(JSON.parse(String(f.row().result_json)).error,undefined);
});

test('aggregate failure after a successful queued input retains only the correlated retired-input cause',t=>{
  const f=fixture(t);
  f.sessions.reconcileDurableFrame(f.record,f.frame({type:'assistant',session_id:'native-original',user_message_uuids:['first-input'],
    error:'authentication_failed'}),{seq:8,offset:1700});
  f.sessions.reconcileDurableFrame(f.record,f.frame({method:'crossnode/nativeResult',params:{provider:'claude',status:'failed',
    user_message_uuids:['first-input'],remaining_inputs:1}}),{seq:9,offset:1900});
  f.sessions.reconcileDurableFrame(f.record,f.frame({type:'result',subtype:'success',is_error:false,
    session_id:'native-original',user_message_uuids:['second-input']}),{seq:10,offset:2100});
  f.sessions.reconcileDurableFrame(f.record,{type:'crossnode.runtime.done',id:'turn',status:'failed'},{seq:11,offset:2300});
  const result=JSON.parse(String(f.row().result_json));
  assert.equal(f.row().status,'failed');assert.equal(result.final_event.status,'completed');
  assert.equal(result.error.code,'CLAUDE_AUTHENTICATION_FAILED');assert.equal(f.row().native_session_id,'native-original');
});

test('materializing the exact legacy original branch preserves native output, cursor, context and grant',t=>{
  const f=fixture(t,true),before=savedBinding(f.db),branches=new ConversationBranches(f.db);
  assert.equal(before.owner.branch_id,null);
  const original=branches.ensure('chat');
  f.sessions.reconcileDurableFrame(f.record,f.frame({type:'assistant',message:{content:[{type:'text',text:'after native input'}]}}),{seq:8,offset:1700});
  assert.deepEqual(savedBinding(f.db),{...before,owner:{...before.owner,branch_id:original}});
  assert.deepEqual(f.sessions.durableCursor('turn'),{seq:8,offset:1700});
  assert.equal(f.row().status,'running');assert.equal(f.row().native_session_id,'native-original');assert.equal(f.row().grant_id,'original-grant');
  const restarted=f.restart();
  assert.deepEqual(restarted.registerDurableTurn(f.record,{seq:0,offset:0}),{seq:8,offset:1700});
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM agent_sessions').get()!.n,1);
});

test('reattaching a legacy implicit branch migrates its identity without moving the journal or replaying input',t=>{
  const f=fixture(t,true),before=savedBinding(f.db);
  const original=new ConversationBranches(f.db).ensure('chat');
  assert.deepEqual(f.sessions.registerDurableTurn(f.record,{seq:0,offset:0}),{seq:7,offset:1500});
  assert.deepEqual(savedBinding(f.db),{...before,owner:{...before.owner,branch_id:original}});
  assert.deepEqual(f.sessions.pendingDurableTurns(),[f.record]);assert.equal(f.events().length,0);
});

test('a failed projection rolls the legacy branch migration and cursor back together',t=>{
  const f=fixture(t),before=savedBinding(f.db);new ConversationBranches(f.db).ensure('chat');
  assert.throws(()=>f.sessions.commitDurableFrame('turn',{seq:8,offset:1700},()=>{throw Error('projection failed');}),/projection failed/);
  assert.deepEqual(savedBinding(f.db),before);assert.deepEqual(f.sessions.durableCursor('turn'),{seq:7,offset:1500});
});

test('duplicate legacy frames remain no-ops and the next real frame migrates exactly once',t=>{
  const f=fixture(t),before=savedBinding(f.db);new ConversationBranches(f.db).ensure('chat');let applied=0;
  assert.equal(f.sessions.commitDurableFrame('turn',{seq:7,offset:1500},()=>{applied++;}),false);
  assert.deepEqual(savedBinding(f.db),before);assert.equal(applied,0);assert.equal(f.events().length,0);
  assert.equal(f.sessions.commitDurableFrame('turn',{seq:8,offset:1700},()=>{applied++;}),true);
  assert.equal(f.sessions.commitDurableFrame('turn',{seq:8,offset:1700},()=>{applied++;}),false);
  assert.equal(savedBinding(f.db).owner.branch_id,originalConversationBranchId('chat'));assert.equal(applied,1);
});

for(const fault of ['different-id','parent','source','missing-prefix','duplicate-prefix','fork-exists','newer-turn','grant','request','profile','context'] as const)
  test(`legacy original-branch compatibility still rejects ${fault}`,t=>{
    const f=fixture(t,true),before=savedBinding(f.db),branches=new ConversationBranches(f.db),original=branches.ensure('chat');
    if(fault==='different-id'){
      f.db.prepare('UPDATE conversation_branches SET id=? WHERE id=?').run('other',original);
      f.db.prepare('UPDATE conversation_branch_heads SET branch_id=? WHERE conversation_id=?').run('other','chat');
    }
    if(fault==='parent')f.db.prepare('UPDATE conversation_branches SET parent_branch_id=? WHERE id=?').run('other',original);
    if(fault==='source')f.db.prepare('UPDATE conversation_branches SET source_turn_id=? WHERE id=?').run('prior',original);
    if(fault==='missing-prefix')f.db.prepare('UPDATE conversation_branches SET path_json=? WHERE id=?').run(JSON.stringify(['turn']),original);
    if(fault==='duplicate-prefix')f.db.prepare('UPDATE conversation_branches SET path_json=? WHERE id=?').run(JSON.stringify(['prior','prior','turn']),original);
    if(fault==='fork-exists'){
      branches.fork('chat','prior',['prior','turn'],'attempt','actual fork');branches.select('chat',original);
    }
    if(fault==='newer-turn')f.db.prepare('INSERT INTO conversation_turns(id,conversation_id,status) VALUES(?,?,?)').run('newer','chat','running');
    if(fault==='grant'){
      f.db.prepare('UPDATE agent_sessions SET grant_id=? WHERE id=?').run('different-grant','turn');
      f.db.prepare('UPDATE conversation_turns SET grant_id=? WHERE id=?').run('different-grant','turn');
    }
    if(fault==='request')f.db.prepare('UPDATE agent_sessions SET request_hash=? WHERE id=?').run('different-request','turn');
    if(fault==='profile')f.db.prepare('UPDATE agent_sessions SET agent_profile_json=? WHERE id=?').run(JSON.stringify({profile_id:'profile',profile_revision:2}),'turn');
    if(fault==='context')f.db.prepare('UPDATE conversation_turns SET context_json=? WHERE id=?').run(JSON.stringify({new_context:true}),'turn');
    assert.throws(()=>f.sessions.commitDurableFrame('turn',{seq:8,offset:1700},()=>{throw Error('must not apply');}),{code:'VERSION_CONFLICT'});
    assert.throws(()=>f.sessions.registerDurableTurn(f.record,{seq:0,offset:0}),{code:'VERSION_CONFLICT'});
    assert.deepEqual(savedBinding(f.db),before);assert.deepEqual(f.sessions.durableCursor('turn'),{seq:7,offset:1500});
  });

test('a concrete branch owner cannot switch to a real fork with the same last turn',t=>{
  const f=fixture(t),branches=new ConversationBranches(f.db);branches.ensure('chat');
  f.sessions.registerDurableTurn(f.record,{seq:0,offset:0});
  branches.fork('chat','turn',['turn'],'fork','new branch');
  assert.throws(()=>f.sessions.commitDurableFrame('turn',{seq:8,offset:1700},()=>{}),{code:'VERSION_CONFLICT'});
});

test('cancellation proofs cannot migrate a legacy binding onto a real fork',async t=>{
  const f=fixture(t),before=savedBinding(f.db),branches=new ConversationBranches(f.db);
  branches.ensure('chat');branches.fork('chat','turn',['turn'],'fork','other branch');
  await f.sessions.cancel('turn');
  assert.throws(()=>f.sessions.confirmDurableCancellation(f.record),{code:'VERSION_CONFLICT'});
  assert.equal(f.row().status,'cancelling');assert.equal(f.sessions.durableCancellationPending('turn'),true);
  assert.deepEqual(savedBinding(f.db),before);assert.deepEqual(f.sessions.durableCursor('turn'),{seq:7,offset:1500});
});

test('verified legacy branch materialization also permits owned cancellation and interruption recovery',async t=>{
  for(const method of ['cancel','interrupted'] as const){
    const f=fixture(t);new ConversationBranches(f.db).ensure('chat');
    if(method==='cancel'){
      await f.sessions.cancel('turn');f.sessions.confirmDurableCancellation(f.record);
      assert.equal(f.row().status,'cancelled');
    } else {
      f.sessions.markDurableRuntimeInterrupted(f.record,'OWNED_RUNTIME_STOPPED');assert.equal(f.row().status,'unknown');
    }
    assert.equal(savedBinding(f.db).owner.branch_id,originalConversationBranchId('chat'));
    assert.equal(f.row().grant_id,'original-grant');assert.equal(f.row().native_session_id,'native-original');
    assert.deepEqual(f.sessions.durableCursor('turn'),{seq:7,offset:1500});
    assert.equal(JSON.parse(String(f.row().result_json)).replay_previous_prompt,false);
  }
});

test('owned stopped-context receipts migrate a legacy branch without manufacturing a second native receipt',t=>{
  const f=fixture(t),record={...f.record,expected_prompt_sha256:hash('full actual prompt')};
  new ConversationBranches(f.db).ensure('chat');
  f.db.prepare("UPDATE session_durable_turns SET record_json=?,state='cancel_requested' WHERE session_id='turn'").run(canonical(record));
  const receipt={version:1,command_id:'turn',lease_sha256:record.lease_sha256,native_session_id:'native-original',
    message_id:'uuid',prompt_sha256:record.expected_prompt_sha256,anchor_seq:99};
  assert(f.sessions.retainStoppedDurableContext(record,receipt));
  assert.equal(savedBinding(f.db).owner.branch_id,originalConversationBranchId('chat'));
  assert.equal(f.events().length,0);assert.deepEqual(f.sessions.durableCursor('turn'),{seq:7,offset:1500});
});

test('exact prompt anchor retains a first cancelled context without claiming completion',t=>{
  const f=fixture(t);f.db.prepare("UPDATE agent_sessions SET native_session_id=NULL WHERE id='turn'").run();
  const native={method:'crossnode/promptAnchor',params:{provider:'claude',native_session_id:'new-native',
    message_id:'exact-input-uuid',prompt_sha256:hash('Never replay this accepted input')}};
  f.sessions.reconcileDurableFrame(f.record,f.frame(native),{seq:8,offset:1700});
  assert.equal(f.row().native_session_id,'new-native');assert.equal(f.row().status,'running');
  assert(!f.events().some(e=>e.kind==='turn.finished'||e.kind==='session.started'));
  f.sessions.reconcileDurableFrame(f.record,{type:'crossnode.runtime.done',id:'turn',status:'cancelled',model_started:true},{seq:9,offset:1900});
  assert.equal(f.row().status,'cancelled');assert.equal(f.row().native_session_id,'new-native');
});

test('a foreign anchor cannot overwrite a persisted native context',t=>{
  const f=fixture(t);
  assert.throws(()=>f.sessions.reconcileDurableFrame(f.record,f.frame({method:'crossnode/promptAnchor',params:{
    provider:'claude',native_session_id:'foreign',message_id:'uuid',prompt_sha256:hash('input')}}),{seq:8,offset:1700}),/another native context/);
  assert.equal(f.row().native_session_id,'native-original');assert.deepEqual(f.sessions.durableCursor('turn'),{seq:7,offset:1500});
});

test('restart stop receipt saves exact context without advancing output cursor or restoring grant',t=>{
  const f=fixture(t),record={...f.record,expected_prompt_sha256:hash('full actual prompt')};
  f.db.prepare("UPDATE session_durable_turns SET record_json=?,state='cancel_requested' WHERE session_id='turn'").run(canonical(record));
  f.db.prepare("UPDATE agent_sessions SET native_session_id=NULL WHERE id='turn'").run();
  const receipt={version:1,command_id:'turn',lease_sha256:record.lease_sha256,native_session_id:'new-native',
    message_id:'uuid',prompt_sha256:record.expected_prompt_sha256,anchor_seq:99};
  assert(f.sessions.retainStoppedDurableContext(record,receipt));
  assert.equal(f.row().native_session_id,'new-native');assert.equal(f.row().grant_id,'original-grant');
  assert.equal(f.row().status,'running');assert.deepEqual(f.sessions.durableCursor('turn'),{seq:7,offset:1500});
  assert(!f.events().some(e=>e.kind==='turn.finished'||e.kind==='session.started'));
  assert.throws(()=>f.sessions.retainStoppedDurableContext(record,{...receipt,native_session_id:'other'}),/conflicts/);
  assert.throws(()=>f.sessions.retainStoppedDurableContext(record,{...receipt,prompt_sha256:hash('wrong')}),/conflicts/);
  assert.equal(f.sessions.retainStoppedDurableContext(f.record,receipt),false,'legacy record never guesses expanded prompt hash');
});

test('durable journal cursor, source event and conversation projection commit together before readers wake',t=>{
  const f=fixture(t);let woken=0;
  f.sessions.onEvent=(_id,kind,payload)=>{
    assert.deepEqual(f.sessions.durableCursor('turn'),{seq:7,offset:1500},'projection runs inside the cursor transaction');
    f.db.prepare('INSERT INTO fixture_projection(kind,payload_json) VALUES(?,?)').run(kind,JSON.stringify(payload));
  };
  f.sessions.subscribe('turn',()=>{
    woken++;assert.deepEqual(f.sessions.durableCursor('turn'),{seq:8,offset:1700});
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM fixture_projection').get()!.n,f.events().length);
  });
  assert.equal(f.sessions.reconcileDurableFrame(f.record,f.frame({type:'assistant',message:{content:[{type:'text',text:'saved output'}]}}),{seq:8,offset:1700}),true);
  const committed=f.events().length;assert.ok(woken>0);
  const initialWakes=woken;
  assert.equal(f.sessions.reconcileDurableFrame(f.record,f.frame({type:'assistant',message:{content:[{type:'text',text:'saved output'}]}}),{seq:8,offset:1700}),false);
  assert.equal(woken,initialWakes);assert.equal(f.events().length,committed,'replayed cursor produces no duplicate source event or projection');
});

test('a failed projection rolls source output and cursor back without notifying readers',t=>{
  const f=fixture(t);let wakes=0;
  f.sessions.subscribe('turn',()=>wakes++);
  f.sessions.onEvent=()=>{f.db.prepare("INSERT INTO fixture_projection(kind,payload_json) VALUES('partial','{}')").run();throw Error('Fixture projection failed');};
  assert.throws(()=>f.sessions.reconcileDurableFrame(f.record,f.frame({type:'assistant',message:{content:[]}}),{seq:8,offset:1700}),/projection failed/);
  assert.deepEqual(f.sessions.durableCursor('turn'),{seq:7,offset:1500});assert.equal(f.events().length,0);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM fixture_projection').get()!.n,0);assert.equal(wakes,0);
});

for(const fault of ['gap','offset-change','node-change','new-branch','record-change','native-change'] as const)
test('durable replay rejects '+fault+' before output or cursor advances',t=>{
  const f=fixture(t);let record=f.record,cursor={seq:8,offset:1700};
  let native:Record<string,unknown>={type:'assistant',message:{content:[]}};
  if(fault==='gap')cursor.seq=9;
  if(fault==='offset-change')cursor={seq:7,offset:1700};
  if(fault==='node-change')f.db.prepare("UPDATE nodes SET config_json=? WHERE id='remote'").run(JSON.stringify({...f.nodes.config('remote'),host:'changed.invalid'}));
  if(fault==='new-branch')f.db.prepare("INSERT INTO conversation_turns(id,conversation_id,status) VALUES('new-turn','chat','running')").run();
  if(fault==='record-change')record={...record,lease_sha256:'e'.repeat(64)};
  if(fault==='native-change')native={type:'system',subtype:'init',session_id:'foreign-native'};
  assert.throws(()=>f.sessions.reconcileDurableFrame(record,f.frame(native),cursor));
  assert.deepEqual(f.sessions.durableCursor('turn'),{seq:7,offset:1500});assert.equal(f.events().length,0);
});

test('coordinator restart retains the original accepted task, cursor and context for read-only recovery',t=>{
  const f=fixture(t),next=f.restart();
  assert.equal(f.row().status,'running');assert.equal(f.row().native_session_id,'native-original');
  assert.equal(f.row().grant_id,'original-grant');
  assert.deepEqual(next.pendingDurableTurns('remote'),[f.record]);
  assert.deepEqual(next.durableCursor('turn'),{seq:7,offset:1500});
  assert.equal(f.db.prepare("SELECT detached_by_restart FROM session_durable_turns WHERE session_id='turn'").get()!.detached_by_restart,1);
  assert.equal(next.live.size,0);assert.ok(f.events().some(event=>event.kind==='session.runtime_disconnected'));
});

test('restart recovery needs both the native final result and worker terminal frame to confirm success',t=>{
  const f=fixture(t),next=f.restart();
  next.reconcileDurableFrame(f.record,f.frame({type:'result',subtype:'success',is_error:false,session_id:'native-original'}),{seq:8,offset:1700});
  assert.equal(f.row().status,'running');
  next.reconcileDurableFrame(f.record,{type:'crossnode.runtime.done',id:'turn',status:'completed',model_started:true},{seq:9,offset:1900});
  assert.equal(f.row().status,'succeeded');assert.equal(next.pendingDurableTurns().length,0);
  const result=JSON.parse(String(f.row().result_json));
  assert.equal(result.durable_recovery.replay_previous_prompt,false);assert.equal(result.durable_recovery.tool_authorization_restored,false);
});

test('worker completion without a matching model final remains unknown',t=>{
  const f=fixture(t);
  f.sessions.reconcileDurableFrame(f.record,{type:'crossnode.runtime.done',id:'turn',status:'completed',model_started:true},{seq:8,offset:1700});
  assert.equal(f.row().status,'unknown');assert.equal(f.sessions.pendingDurableTurns().length,0);
});

test('owner cancellation after restart stays pending until the exact owned runtime is confirmed stopped',async t=>{
  const f=fixture(t),next=f.restart();let requested=0;
  next.onDurableCancellationRequested=record=>{requested++;assert.deepEqual(record,f.record);};
  assert.equal((await next.cancel('turn')).status,'cancelling');
  assert.equal(next.durableCancellationPending('turn'),true);assert.equal(requested,1);
  assert.equal(f.row().native_session_id,'native-original');assert.equal(f.row().result_json,null);
  assert.ok(f.events().some(event=>event.kind==='session.runtime_stop_pending'));
  const again=f.restart();assert.equal(again.durableCancellationPending('turn'),true);assert.equal(f.row().status,'cancelling');
  again.confirmDurableCancellation(f.record);
  assert.equal(f.row().status,'cancelled');assert.equal(again.pendingDurableTurns().length,0);
  const result=JSON.parse(String(f.row().result_json));
  assert.equal(result.runtime_stop_confirmed,true);assert.equal(result.model_completion_confirmed,false);
  assert.equal(result.project_operation_outcomes_confirmed,false);
});

test('an unrequested stop proof cannot cancel or manufacture a terminal result',t=>{
  const f=fixture(t);assert.throws(()=>f.sessions.confirmDurableCancellation(f.record),{code:'SESSION_NOT_RECOVERABLE'});
  assert.equal(f.row().status,'running');assert.equal(f.row().result_json,null);
});

test('unconfirmed live cancellation cleanup stays cancelling for the saved owner-stop observer',async t=>{
  const f=fixture(t);await f.sessions.cancel('turn');
  (f.sessions as any).finish('turn','unknown',{error:{code:'RUNTIME_TERMINATION_UNCONFIRMED'}});
  assert.equal(f.row().status,'cancelling');assert.equal(f.sessions.durableCancellationPending('turn'),true);
  const result=JSON.parse(String(f.row().result_json));assert.equal(result.runtime_stop_confirmed,false);
  assert.equal(result.error.code,'RUNTIME_TERMINATION_UNCONFIRMED');
});

test('an independently proven stopped runtime records unknown and preserves the original context for safe continuation',t=>{
  const f=fixture(t),next=f.restart();
  assert.throws(()=>next.markDurableRuntimeInterrupted(f.record,'RUNTIME_STILL_RUNNING'),{code:'RUNTIME_RECOVERY_PENDING'});
  assert.equal(f.row().status,'running');
  next.markDurableRuntimeInterrupted(f.record,'OWNED_RUNTIME_STOPPED');
  assert.equal(f.row().status,'unknown');assert.equal(f.row().native_session_id,'native-original');
  assert.equal(next.pendingDurableTurns().length,0);
  const result=JSON.parse(String(f.row().result_json));
  assert.equal(result.error.code,'RUNTIME_TRANSPORT_LOST');assert.equal(result.runtime_stop_confirmed,true);
  assert.equal(result.model_completion_confirmed,false);assert.equal(result.interrupted_by_restart,true);
  assert.equal(f.db.prepare("SELECT state FROM session_durable_turns WHERE session_id='turn'").get()!.state,'interrupted');
});

test('an unexpected disconnect keeps the original live grant and observes rather than replaying or stopping',t=>{
  const f=fixture(t);let revoked=0,ended=0,stops=0;
  const runtime=f.sessions.conversationRuntimes;
  t.mock.method(runtime,'isDurableSession',()=>true);
  const close=t.mock.method(runtime,'closeNode',async()=>{});
  const state:any={node_id:'remote',grant_id:'original-grant',queueAbort:new AbortController(),cancelled:false,stop_reason:null,
    status:'running',responseEnded:false,nativeActivity:{phase:'waiting_model',source:'native',tool:null,command_profile:null},
    activity:{phase:'waiting_model',source:'native',tool:null,command_profile:null},
    host:{store:{revoke(){revoked++;}},endSessionLease(){ended++;}},stop(){stops++;}};
  f.sessions.live.set('turn',state);f.nodes.onDisconnect('remote');
  assert.equal(f.row().status,'running');assert.equal(state.queueAbort.signal.aborted,false);
  assert.equal(revoked,0);assert.equal(ended,0);assert.equal(stops,0);
  assert.deepEqual(close.mock.calls[0].arguments,['remote',{preserveDurableCompacts:true,preserveDurableRuntimes:true}]);
  assert.equal(state.activity.phase,'recovering_runtime');
  assert.equal(state.nativeActivity.phase,'waiting_model','reconnect state must preserve the last actual native activity');
});

const imageProgress=(received_bytes:number,phase='transferring_images')=>({method:'crossnode/imageTransferProgress',
  params:phase==='waiting_model'?{phase}:{phase,received_bytes,total_bytes:1000,transfer_state:'receiving'}});

test('image progress survives reconnect and restart without claiming a journal backlog or restoring authority',t=>{
  const f=fixture(t);
  f.sessions.reconcileDurableFrame(f.record,f.frame(imageProgress(100)),{seq:8,offset:1700});
  assert.equal(f.sessions.get('turn').runtime.activity.received_bytes,100);
  f.sessions.durableConnection('turn',false);
  assert.equal(f.sessions.get('turn').runtime.activity.phase,'recovering_runtime');
  f.sessions.durableConnection('turn',true);
  assert.equal(f.sessions.get('turn').runtime.activity.phase,'transferring_images');
  f.sessions.durableConnection('turn',true,true);
  assert.equal(f.events().filter(event=>event.kind==='session.activity'&&JSON.parse(String(event.payload_json)).phase==='syncing_runtime').length,0);
  const next=f.restart();next.durableConnection('turn',true);
  assert.equal(next.get('turn').runtime.activity.received_bytes,100);
  assert.equal(f.row().grant_id,'original-grant');assert.equal(f.row().native_session_id,'native-original');
  assert.deepEqual(next.durableCursor('turn'),{seq:8,offset:1700});
});

test('a proved replay window hides work temporarily and caught-up restores its newest aggregate bytes',t=>{
  const f=fixture(t);
  f.sessions.reconcileDurableFrame(f.record,f.frame(imageProgress(100)),{seq:8,offset:1700});
  f.sessions.durableConnection('turn',false);f.sessions.durableConnection('turn',true,false);
  assert.equal(f.sessions.get('turn').runtime.activity.phase,'syncing_runtime');
  f.sessions.reconcileDurableFrame(f.record,f.frame(imageProgress(200)),{seq:9,offset:1900});
  assert.equal(f.sessions.get('turn').runtime.activity.phase,'syncing_runtime');
  f.sessions.durableConnection('turn',true,true);
  assert.equal(f.sessions.get('turn').runtime.activity.received_bytes,200);
  f.sessions.reconcileDurableFrame(f.record,f.frame(imageProgress(300)),{seq:10,offset:2100});
  assert.equal(f.sessions.get('turn').runtime.activity.received_bytes,300,'same phase still publishes changed byte progress');
  const next=f.restart();next.durableConnection('turn',true,false);
  next.reconcileDurableFrame(f.record,f.frame(imageProgress(0,'waiting_model')),{seq:11,offset:2300});
  next.durableConnection('turn',true,true);
  assert.equal(next.get('turn').runtime.activity.phase,'waiting_model');
  assert.equal(next.get('turn').runtime.activity.received_bytes,undefined,'completed transfers cannot reappear from a stale reconnect snapshot');
});

test('image projection rollback retains the old bytes and durable cursor',t=>{
  const f=fixture(t);
  f.sessions.reconcileDurableFrame(f.record,f.frame(imageProgress(100)),{seq:8,offset:1700});
  f.sessions.onEvent=(_id,kind)=>{if(kind==='session.activity')throw Error('projection rejected');};
  assert.throws(()=>f.sessions.reconcileDurableFrame(f.record,f.frame(imageProgress(200)),{seq:9,offset:1900}),/projection rejected/);
  f.sessions.onEvent=undefined;f.sessions.durableConnection('turn',true,true);
  assert.equal(f.sessions.get('turn').runtime.activity.received_bytes,100);
  assert.deepEqual(f.sessions.durableCursor('turn'),{seq:8,offset:1700});
});

test('restart while replaying recovers the newest underlying transfer fact from committed source events',t=>{
  const f=fixture(t);
  f.sessions.reconcileDurableFrame(f.record,f.frame(imageProgress(100)),{seq:8,offset:1700});
  f.sessions.durableConnection('turn',true,false);
  f.sessions.reconcileDurableFrame(f.record,f.frame(imageProgress(400)),{seq:9,offset:1900});
  const next=f.restart();next.durableConnection('turn',true,true);
  assert.equal(next.get('turn').runtime.activity.received_bytes,400);
  next.reconcileDurableFrame(f.record,f.frame({type:'assistant',message:{content:[{type:'text',text:'Actual newer response'}]}}),{seq:10,offset:2100});
  next.reconcileDurableFrame(f.record,f.frame(imageProgress(0,'waiting_model')),{seq:11,offset:2300});
  assert.equal(next.get('turn').runtime.activity.phase,'responding','transfer completion cannot erase unrelated native work');
});

test('Codex restart replays the original native turn once and preserves its reported error',t=>{
 const f=fixture(t,false,'codex');const record={...f.record,expected_prompt_sha256:hash('expanded input')};
 f.db.prepare('UPDATE session_durable_turns SET record_json=? WHERE session_id=?').run(canonical(record),'turn');
 const sessions=f.restart();
 const anchor=f.frame({method:'crossnode/promptAnchor',params:{provider:'codex',native_session_id:'native-original',turn_id:'accepted-native-turn',prompt_sha256:record.expected_prompt_sha256}});
 assert.equal(sessions.reconcileDurableFrame(record,anchor,{seq:8,offset:1700}),true);
 assert.equal(sessions.reconcileDurableFrame(record,anchor,{seq:8,offset:1700}),false);
 assert.throws(()=>sessions.reconcileDurableFrame(record,f.frame({method:'turn/completed',params:{threadId:'native-original',turn:{id:'foreign-turn',status:'failed',error:{message:'wrong error'}}}}),{seq:9,offset:1900}),{code:'NATIVE_SESSION_MISMATCH'});
 assert.deepEqual(sessions.durableCursor('turn'),{seq:8,offset:1700});
 sessions.reconcileDurableFrame(record,f.frame({method:'turn/completed',params:{threadId:'native-original',turn:{id:'accepted-native-turn',status:'failed',error:{message:'Fixture native inference failed.'}}}}),{seq:9,offset:1900});
 sessions.reconcileDurableFrame(record,{type:'crossnode.runtime.done',id:'turn',status:'failed',model_started:true},{seq:10,offset:2200});
 assert.equal(f.row().status,'failed');assert.equal(f.row().native_session_id,'native-original');assert.equal(f.row().grant_id,'original-grant');
 const result=JSON.parse(String(f.row().result_json));assert.match(result.error.message,/Fixture native inference failed\./);
 assert.equal(result.durable_recovery.replay_previous_prompt,false);assert.equal(result.durable_recovery.tool_authorization_restored,false);
});

test('Codex stopped owner receipt retains its native turn identity without using a Claude message ID',t=>{
 const f=fixture(t,false,'codex'),record={...f.record,expected_prompt_sha256:hash('expanded input')};
 f.db.prepare("UPDATE session_durable_turns SET record_json=?,state='cancel_requested' WHERE session_id='turn'").run(canonical(record));
 f.db.prepare("UPDATE agent_sessions SET native_session_id=NULL WHERE id='turn'").run();
 const receipt={version:1,provider:'codex',command_id:'turn',lease_sha256:record.lease_sha256,native_session_id:'new-codex-thread',turn_id:'native-turn',prompt_sha256:record.expected_prompt_sha256,anchor_seq:21};
 const {provider,turn_id,...other}=receipt;
 assert.throws(()=>f.sessions.retainStoppedDurableContext(record,{...other,message_id:'pretended-claude'}),{code:'NATIVE_SESSION_MISMATCH'});
 assert.equal(f.sessions.retainStoppedDurableContext(record,receipt),true);
 assert.equal(f.row().native_session_id,'new-codex-thread');assert.deepEqual(f.sessions.durableCursor('turn'),{seq:7,offset:1500});assert.equal(f.row().status,'running');
 const event=JSON.parse(String(f.events().find(e=>e.kind==='session.context_confirmed')!.payload_json));
 assert.equal(event.native.params.provider,'codex');assert.equal(event.native.params.receipt.turn_id,'native-turn');assert.equal(event.native.params.receipt.message_id,undefined);
});

test('owned journal control receipts commit with the cursor and are not replayed for duplicate frames',t=>{
 const f=fixture(t,false,'codex');let calls=0;
 const frame={type:'crossnode.runtime.mcp_oauth',id:'login-request',session_id:'prior-turn'};
 const reconcile=()=>{calls++;f.db.prepare("INSERT INTO fixture_projection(kind,payload_json) VALUES('oauth','{}')").run();};
 assert.equal(f.sessions.reconcileDurableFrame(f.record,frame,{seq:8,offset:1700},reconcile),true);
 assert.equal(f.sessions.reconcileDurableFrame(f.record,frame,{seq:8,offset:1700},reconcile),false);assert.equal(calls,1);
 assert.throws(()=>f.sessions.reconcileDurableFrame(f.record,frame,{seq:9,offset:1900},()=>{reconcile();throw Error('Synthetic receipt persistence failed');}));
 assert.deepEqual(f.sessions.durableCursor('turn'),{seq:8,offset:1700});assert.equal(f.db.prepare('SELECT count(*) n FROM fixture_projection').get()!.n,1);
});

test('Codex goal restart spans native turns without treating an inner completion as the Host result',t=>{
  const f=fixture(t,false,'codex',true),sessions=f.restart();let seq=7;
  const apply=(native:Record<string,unknown>)=>sessions.reconcileDurableFrame(f.record,f.frame(native),{seq:++seq,offset:1500+(seq-7)*200});
  const state={provider:'codex',native_session_id:'native-original',goal_id:'goal-original',iterations:1,source:'set',
    goal:{threadId:'native-original',createdAt:10,updatedAt:11,objective:'Finish the original task',status:'active',tokensUsed:20,timeUsedSeconds:3}};
  apply({method:'crossnode/nativeGoalState',params:state});
  for(const turn_id of ['native-one','native-two']){
    apply({method:'crossnode/promptAnchor',params:{provider:'codex',native_session_id:'native-original',turn_id,prompt_sha256:hash('/goal Finish the original task')}});
    apply({method:'turn/started',params:{threadId:'native-original',turn:{id:turn_id,status:'inProgress'}}});
    apply({method:'turn/completed',params:{threadId:'native-original',turn:{id:turn_id,status:'completed'}}});
    assert.equal(f.row().status,'running');assert.equal(f.row().grant_id,'original-grant');
  }
  assert.equal(f.events().filter(row=>row.kind==='turn.finished').length,0);
  assert.equal(f.events().filter(row=>row.kind==='native.goal.turn.finished').length,2);
  const before=sessions.durableCursor('turn');
  assert.throws(()=>apply({method:'crossnode/nativeGoalResult',params:{provider:'codex',native_session_id:'native-original',goal_id:'foreign',status:'completed',goal_status:'complete',iterations:2}}),{code:'NATIVE_SESSION_MISMATCH'});
  assert.deepEqual(sessions.durableCursor('turn'),before);seq--;
  apply({method:'crossnode/nativeGoalState',params:{...state,source:'update',iterations:2,goal:{...state.goal,status:'complete'}}});
  apply({method:'crossnode/nativeGoalResult',params:{provider:'codex',native_session_id:'native-original',goal_id:'goal-original',status:'completed',goal_status:'complete',iterations:2}});
  assert.equal(f.row().status,'running');
  sessions.reconcileDurableFrame(f.record,{type:'crossnode.runtime.done',id:'turn',status:'completed'},{seq:++seq,offset:1500+(seq-7)*200});
  assert.equal(f.row().status,'succeeded');assert.equal(f.row().native_session_id,'native-original');
  const result=JSON.parse(String(f.row().result_json));assert.equal(result.durable_recovery.replay_previous_prompt,false);assert.equal(result.durable_recovery.tool_authorization_restored,false);
});

test('durable turn recovery forwards crossnode.runtime.dashboard frames once per cursor step',t=>{
  const f=fixture(t,false,'antigravity'),sessions=f.restart();
  const observed:Array<{id:string;update:unknown}>=[];
  sessions.onDashboard=(id,update)=>observed.push({id,update});
  const payload={version:1,provider:'antigravity',observed_at:new Date().toISOString(),model:'gemini-4-neon',
    speed:{tokens_per_second:120,output_tokens:1200,duration_ms:10000,quality:'estimated',phase:'complete',basis:'generation'}};
  assert.equal(sessions.reconcileDurableFrame(f.record,{type:'crossnode.runtime.dashboard',id:'turn',update:payload},{seq:8,offset:1700}),true);
  assert.equal(sessions.reconcileDurableFrame(f.record,{type:'crossnode.runtime.dashboard',id:'turn',update:payload},{seq:8,offset:1700}),false);
  assert.equal(sessions.reconcileDurableFrame(f.record,{type:'crossnode.runtime.dashboard',id:'other-turn',update:payload},{seq:9,offset:1900}),true);
  assert.equal(observed.length,1);
  assert.equal(observed[0]!.id,'turn');
  assert.deepEqual(observed[0]!.update,payload);
});

test('restart-detached durable turn reports pending and detached flags accurately',t=>{
  const f=fixture(t);
  assert.equal(f.sessions.hasPendingDurableTurn('turn'),true);
  assert.equal(f.sessions.durableTurnDetachedByRestart('turn'),false);
  const next=f.restart();
  assert.equal(next.hasPendingDurableTurn('turn'),true);
  assert.equal(next.durableTurnDetachedByRestart('turn'),true);
  next.reconcileDurableFrame(f.record,{type:'crossnode.runtime.done',id:'turn',status:'failed'},{seq:8,offset:1700});
  assert.equal(next.hasPendingDurableTurn('turn'),false);
  assert.equal(next.durableTurnDetachedByRestart('turn'),false);
});


test('remote Antigravity durable CC compaction accepts ordinary prompt, rejects mismatched native control', t => {
  const f = fixture(t, true, 'antigravity', false, true);
  assert.equal(f.sessions.durableCursor('turn')?.seq, 7);
  f.db.exec("UPDATE agent_sessions SET request_json=json_set(request_json,'$.control','compact') WHERE id='turn'");
  assert.throws(() => f.sessions.registerDurableTurn(f.record, {seq:7, offset:1500}), {code:'SCOPE_DENIED'});
});

test('an unavailable runner interrupts only its pending turn and preserves unconfirmed worker evidence', t => {
  const f = fixture(t), next = f.restart();
  assert.throws(() => next.markDurableObservationLost(f.record, 'DISCONNECTED'), { code: 'RUNTIME_RECOVERY_PENDING' });
  assert.throws(() => next.markDurableObservationLost({ ...f.record, runner: '/other' }, 'RUNNER_MISSING'),
    { code: 'SESSION_NOT_RECOVERABLE' });
  assert.equal(next.pendingDurableTurns().length, 1);
  next.markDurableObservationLost(f.record, 'RUNNER_MISSING');
  assert.equal(f.row().status, 'unknown');
  assert.equal(f.row().native_session_id, 'native-original');
  const result = JSON.parse(String(f.row().result_json));
  assert.equal(result.runtime_stop_confirmed, false);
  assert.equal(result.durable_recovery.worker_stop_confirmed, false);
  assert.equal(result.replay_previous_prompt, false);
  assert.equal(result.observation_failure, 'RUNNER_MISSING');
  assert.deepEqual(next.durableCursor('turn'), { seq: 7, offset: 1500 });
  assert.equal(f.restart().pendingDurableTurns().length, 0);
});

test('startup retires orphan pending durable turn rows whose agent session already settled as unknown', t => {
  const f = fixture(t);
  f.db.prepare("UPDATE agent_sessions SET status='unknown', result_json=? WHERE id=?")
    .run(JSON.stringify({ error: { code: 'VERSION_CONFLICT', message: 'Stale owner' } }), f.record.session_id);
  const reopened = f.restart();
  assert.equal(reopened.pendingDurableTurns().length, 0);
  const row = f.db.prepare('SELECT state FROM session_durable_turns WHERE session_id=?').get(f.record.session_id);
  assert.equal(row?.state, 'interrupted');
});
