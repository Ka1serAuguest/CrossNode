import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {Sessions} from '../packages/coordinator/src/sessions.ts';
import {Nodes,nodeRuntimeHash} from '../packages/coordinator/src/nodes.ts';
import {agentProfileSchema} from '../packages/agent-host/src/profile.ts';
import {previewAgentProfile} from '../packages/coordinator/src/agent-runtime.ts';
import {CompactReceiptCollector} from '../packages/agent-host/src/compact-receipt.ts';

function fixture(t:TestContext,status='unknown'){
  const db=new DatabaseSync(':memory:'),nodes=new Nodes(db);
  nodes.register({id:'remote',name:'Fixture only',host:'invalid.test',username:'root',execution_user:'dev',
    host_key_sha256:'SHA256:'+'a'.repeat(43),remote_root:'/owned'});
  const sessions=new Sessions(db,nodes);
  t.after(async()=>{sessions.live.clear();await sessions.close();nodes.close();db.close();});
  db.exec("CREATE TABLE conversations(id TEXT PRIMARY KEY,project_id TEXT,agent_profile_id TEXT,revision INTEGER,runtime_options_json TEXT,settings_json TEXT,deleted_at TEXT,archived_at TEXT,updated_at TEXT)");
  db.exec("CREATE TABLE conversation_turns(sequence INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE,conversation_id TEXT,kind TEXT,grant_id TEXT,context_reset INTEGER,status TEXT,error_json TEXT,context_json TEXT,created_at TEXT,updated_at TEXT)");
  db.exec("CREATE TABLE conversation_turn_timing(session_id TEXT PRIMARY KEY,started_at TEXT,first_response_at TEXT,response_completed_at TEXT,response_status TEXT,finished_at TEXT,queued_at TEXT)");
  const at=new Date(Date.now()-60000).toISOString(),now=new Date().toISOString();
  const parsed=agentProfileSchema.parse({id:'agent',name:'Fake owned Claude',provider:'claude',node_id:'remote',executable:'/usr/bin/fixture-claude',
    native_config:{kind:'claude',config_dir:'/home/dev/.claude'}});
  const profile=previewAgentProfile({...parsed,revision:1,created_at:at,updated_at:at,archived_at:null},nodes);
  const nodeHash=nodeRuntimeHash(nodes.config('remote'));
  const original={error:{code:'RUNTIME_TRANSPORT_LOST',message:'Fixture lost transport'},cleanup_unconfirmed:true};
  for(const [id,control]of [['parent',false],['compact',true]] as const)
    db.prepare('INSERT INTO agent_sessions(id,project_id,node_id,grant_id,provider,key,request_hash,request_json,status,native_session_id,result_json,created_at,updated_at,runtime_directory,agent_profile_json,node_runtime_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id,'project','remote','grant-'+id,'claude',id,'hash-'+id,JSON.stringify(control?{control:'compact',resume_from:'parent',prompt:'DO NOT REPLAY'}:{prompt:'PREVIOUS'}),
        control?status:'succeeded',control?null:'native-retained',control?JSON.stringify(original):null,at,at,'/owned/original',JSON.stringify(profile),nodeHash);
  db.prepare('INSERT INTO conversations VALUES(?,?,?,?,?,?,NULL,NULL,?)').run('chat','project','agent',7,'{}','{}',at);
  for(const [id,control]of [['parent',false],['compact',true]] as const)
    db.prepare('INSERT INTO conversation_turns(id,conversation_id,kind,grant_id,context_reset,status,context_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(id,'chat',control?'compact':'message','grant-'+id,0,control?status:'succeeded',JSON.stringify(control?{resume_from:'parent'}:{}),at,at);
  const lease='f'.repeat(48),leaseHash=createHash('sha256').update(lease).digest('hex');
  const record={session_id:'compact',node_id:'remote',node_runtime_hash:nodeHash,runtime_directory:'/owned/compact-job',
    native_session_id:'native-retained',lease_sha256:leaseHash,created_at:at};
  const collector=new CompactReceiptCollector();
  collector.observe({type:'system',subtype:'compact_boundary',session_id:'native-retained',uuid:'real-boundary',compact_metadata:{trigger:'manual',pre_tokens:300,post_tokens:30}});
  collector.observe({type:'result',subtype:'success',is_error:false,session_id:'native-retained',uuid:'real-result'});
  const receipt=collector.build({lease,sessionId:'compact',nativeSessionId:'native-retained',status:'completed',submitted:true})!;
  receipt.completed_at=now;
  const row=()=>db.prepare('SELECT * FROM agent_sessions WHERE id=?').get('compact')!;
  const events=()=>db.prepare('SELECT kind,payload_json FROM session_events WHERE session_id=? ORDER BY seq').all('compact');
  return {db,nodes,sessions,record,receipt,leaseHash,row,events,original};
}

test('registered compact receipt reconciles exact native events and preserves original failure without replay',t=>{
  const f=fixture(t),notifications:string[]=[];
  f.sessions.onEvent=(_id,kind)=>{notifications.push(kind);assert.equal(f.row().status,'succeeded','listeners see committed success');};
  f.sessions.registerCompactJob(f.record);
  assert.equal(f.sessions.pendingCompactJobs('remote').length,1);
  assert.deepEqual(f.sessions.reconcileCompactJobReceipt('compact',f.receipt,f.leaseHash),{state:'reconciled'});
  const result=JSON.parse(String(f.row().result_json));
  assert.equal(f.row().native_session_id,'native-retained');assert.equal(f.row().status,'succeeded');
  assert.deepEqual(result.compact_recovery.original_result,f.original);
  assert.equal(result.replay_previous_prompt,false);assert.equal(result.tool_authorization_restored,false);
  assert.equal(f.db.prepare('SELECT status,error_json FROM conversation_turns WHERE id=?').get('compact')!.status,'succeeded');
  assert.equal(f.db.prepare('SELECT revision FROM conversations WHERE id=?').get('chat')!.revision,8);
  assert.equal(f.db.prepare('SELECT response_status FROM conversation_turn_timing WHERE session_id=?').get('compact')!.response_status,'completed');
  assert.deepEqual(notifications,['native.event','turn.finished','session.compact_reconciled','session.succeeded']);
  assert.equal(f.sessions.pendingCompactJobs().length,0);
  assert.deepEqual(f.sessions.registerCompactJob(f.record),f.record,'identical registration stays idempotent after completion');
  const before=f.events().length;
  assert.deepEqual(f.sessions.reconcileCompactJobReceipt('compact',f.receipt,f.leaseHash),{state:'already_reconciled'});
  assert.equal(f.events().length,before);
  (f.sessions as any).finish('compact','unknown',{error:{code:'LATE_CLOSE'}});
  assert.deepEqual(JSON.parse(String(f.row().result_json)),result,'late cleanup cannot erase recovered provenance');
});

test('compact recovery projects its post-compact usage only after the owned completion is committed',t=>{
  const f=fixture(t),updates:any[]=[];
  f.receipt.context_usage={used_tokens:24700,window_tokens:1000000,used_percent:2.47,
    quality:'estimated',observed_at:f.receipt.completed_at,model:'claude-opus-5-5'};
  f.sessions.onDashboard=(id,value)=>{assert.equal(f.row().status,'succeeded');updates.push({id,value});};
  f.sessions.registerCompactJob(f.record);
  assert.equal(f.sessions.reconcileCompactJobReceipt('compact',f.receipt,f.leaseHash).state,'reconciled');
  assert.equal(updates.length,1);
  assert.equal(updates[0].id,'compact');
  assert.equal(updates[0].value.native_session_id,'native-retained');
  assert.equal(updates[0].value.context.used_tokens,24700);
  assert.equal(updates[0].value.context.used_percent,2.47);
  assert.equal(updates[0].value.speed,undefined);
  assert.equal(updates[0].value.quota,undefined);
  assert.equal(f.sessions.reconcileCompactJobReceipt('compact',f.receipt,f.leaseHash).state,'already_reconciled');
  assert.equal(updates.length,1,'recovered receipts do not replay telemetry');
});

test('old compact receipts explicitly invalidate the prior reading without inventing zero usage',t=>{
  const f=fixture(t),updates:any[]=[];
  delete f.receipt.context_usage;
  f.sessions.onDashboard=(_id,value)=>updates.push(value);
  f.sessions.registerCompactJob(f.record);
  assert.equal(f.sessions.reconcileCompactJobReceipt('compact',f.receipt,f.leaseHash).state,'reconciled');
  assert.equal(updates[0].context.reason,'compacted');
  assert.equal(updates[0].context.used_tokens,null);
  assert.equal(updates[0].context.used_percent,null);
});

for(const fault of ['wrong-lease','wrong-native','bad-result','cancelled','new-turn','owner-changed','profile-changed','node-changed'] as const)
test('compact reconciliation refuses '+fault+' without state or event mutation',t=>{
  const f=fixture(t);f.sessions.registerCompactJob(f.record);let receipt:any=f.receipt,expected=f.leaseHash;
  if(fault==='wrong-lease')expected='a'.repeat(64);
  if(fault==='wrong-native')receipt={...receipt,native_session_id:'foreign-native'};
  if(fault==='bad-result')receipt={...receipt,events:[{...receipt.events.at(-1),is_error:true}]};
  if(fault==='cancelled')f.db.prepare("UPDATE agent_sessions SET status='cancelled',result_json=? WHERE id='compact'").run(JSON.stringify({cancelled:true}));
  if(fault==='new-turn')f.db.prepare("INSERT INTO conversation_turns(id,conversation_id,kind,status,created_at,updated_at) VALUES('newer','chat','message','running',?,?)").run(f.record.created_at,f.record.created_at);
  if(fault==='owner-changed')f.db.prepare("UPDATE conversations SET agent_profile_id='foreign',revision=revision+1 WHERE id='chat'").run();
  if(fault==='profile-changed')f.db.prepare("UPDATE agent_sessions SET agent_profile_json=? WHERE id='compact'").run(JSON.stringify({...JSON.parse(String(f.row().agent_profile_json)),runtime_hash:'sha256:'+'a'.repeat(64)}));
  if(fault==='node-changed')f.db.prepare("UPDATE agent_sessions SET node_runtime_hash=? WHERE id='compact'").run('sha256:'+'b'.repeat(64));
  const before=JSON.stringify(f.row()),eventCount=f.events().length;
  assert.equal(f.sessions.reconcileCompactJobReceipt('compact',receipt,expected).state,'blocked');
  assert.equal(JSON.stringify(f.row()),before);assert.equal(f.events().length,eventCount);
});

test('compact registration is immutable and pending records survive coordinator restart',async t=>{
  const f=fixture(t,'running');f.sessions.registerCompactJob(f.record);
  assert.throws(()=>f.sessions.registerCompactJob({...f.record,lease_sha256:'a'.repeat(64)}),{code:'VERSION_CONFLICT'});
  await f.sessions.close();
  const restarted=new Sessions(f.db,f.nodes);
  t.after(()=>restarted.close());
  assert.equal(f.row().status,'unknown');assert.equal(restarted.pendingCompactJobs().length,1);
  assert.equal(restarted.reconcileCompactJobReceipt('compact',f.receipt,f.leaseHash).state,'reconciled');
});

test('post-commit projection failures do not misreport a reconciled compact as blocked',t=>{
  const f=fixture(t);f.sessions.registerCompactJob(f.record);
  let woken=0;f.sessions.subscribe('compact',()=>{woken++;});
  f.sessions.onEvent=()=>{throw Error('Synthetic unavailable optional projection');};
  f.sessions.onDashboard=()=>{throw Error('Synthetic unavailable dashboard');};
  assert.equal(f.sessions.reconcileCompactJobReceipt('compact',f.receipt,f.leaseHash).state,'reconciled');
  assert.equal(f.row().status,'succeeded');assert.ok(woken>0);assert.equal(f.events().length,4);
});

test('unexpected node disconnect revokes tools while retaining owned durable compact observation',t=>{
  const f=fixture(t,'running');f.sessions.registerCompactJob(f.record);
  let stopped=0,revoked=0,ended=0;const calls:any[]=[];
  (f.sessions.conversationRuntimes as any).isDurableCompact=()=>true;
  t.mock.method(f.sessions.conversationRuntimes,'closeNode',async(...args:any[])=>{calls.push(args);});
  const state:any={node_id:'remote',grant_id:'grant-compact',queueAbort:new AbortController(),cancelled:false,stop_reason:null,
    host:{store:{revoke(){revoked++;}},endSessionAuthority(){ended++;}},stop(){stopped++;}};
  f.sessions.live.set('compact',state);f.nodes.onDisconnect('remote');
  assert.equal(revoked,1);assert.equal(ended,1);assert.equal(stopped,0);assert.equal(state.queueAbort.signal.aborted,false);
  assert.equal(state.durableCompactDisconnected,true);assert.equal(f.row().status,'running');
  assert.deepEqual(calls,[['remote',{preserveDurableCompacts:true,preserveDurableRuntimes:true}]]);
  assert.equal(f.sessions.reconcileCompactJobReceipt('compact',f.receipt,f.leaseHash).state,'reconciled');
  assert.equal(stopped,0);assert.equal(state.queueAbort.signal.aborted,false);
});
