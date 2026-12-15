import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {ConversationInterjections, captureInterjectionDisplayAnchor} from '../packages/coordinator/src/conversation-interjections.ts';
import {conversationSettingsSchema} from '../packages/coordinator/src/conversation-contracts.ts';
import type {Conversation,ConversationTurn} from '../packages/coordinator/src/conversations.ts';
import type {Host} from '../packages/p0-host/src/host.ts';
import type {NativeInterjectionResult} from '../packages/agent-host/src/native-interjection.ts';

const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));

test('submission display anchors use stable message identities and UTF-16 offsets without claiming a read receipt',()=>{
  const output = {version:1 as const,messages:[{id:'dsh:8:3',text:'表格🌟',channel:'progress' as const,status:'streaming' as const,basis:'protocol' as const}],
    final_message_id:null,status:'streaming' as const,truncated:false};
  assert.deepEqual(captureInterjectionDisplayAnchor('turn',output,42),{session_id:'turn',message_id:'dsh:8:3',offset:4,event_sequence:42,previous:[]});
  assert.equal(captureInterjectionDisplayAnchor('turn',{...output,truncated:true},42)?.offset,4);
  assert.equal(captureInterjectionDisplayAnchor('turn',{...output,messages:[],truncated:true},42),undefined);
  assert.deepEqual(captureInterjectionDisplayAnchor('turn',{...output,messages:[...output.messages,{...output.messages[0],id:'next',text:'new draft'}]},43)?.previous,
    [{message_id:'dsh:8:3',offset:4}]);
});

test('a durable submission anchor survives later output, receipt delivery and reloading without being recaptured',async()=>{
  const f=fixture();let calls=0;
  (f.ports as any).displayAnchor=()=>{calls++;return {session_id:'turn',message_id:'dsh:8:3',offset:128,event_sequence:42};};
  try {
    const queued=f.store.submit(f.args());
    assert.equal(queued.status,'dispatching');assert.equal(queued.display_anchor?.offset,128);
    await tick();
    (f.ports as any).displayAnchor=()=>{throw Error('must not recapture after stream advances');};
    assert.deepEqual(f.store.submit(f.args()).display_anchor,queued.display_anchor);
    const reloaded=new ConversationInterjections(f.db,f.ports);
    assert.deepEqual(reloaded.get({conversation_id:'chat',id:'input'}).display_anchor,queued.display_anchor);
    assert.equal(calls,1);assert.equal(f.sends.length,0);
    await reloaded.close();
  } finally {await f.close();}
});
function fixture() {
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE conversation_turns(id TEXT,status TEXT,settings_json TEXT); CREATE TABLE agent_sessions(id TEXT,request_json TEXT,status TEXT,agent_profile_json TEXT,inference_options_json TEXT)');
  db.prepare('INSERT INTO agent_sessions VALUES(?,?,?,?,?)').run('turn','{}','running',JSON.stringify({profile_id:'profile',profile_revision:1}),'{}');
  const c={id:'chat',project_id:'project',branch_id:'original',deleted:false,revision:1,agent_profile_id:'profile',expected_profile_revision:1,
    agent_profile:{id:'profile',revision:1,archived_at:null},status:'running',active_session_id:'turn',last_session_id:'turn',cleanup_pending:false,
    settings:conversationSettingsSchema.parse({}),runtime_options:{}} as unknown as Conversation;
  db.prepare('INSERT INTO conversation_turns VALUES(?,?,?)').run('turn','running',JSON.stringify(c.settings));
  let capable=true,unresolved=false,allowed=true;
  let deliver:(...args:any[])=>Promise<NativeInterjectionResult>=async()=>({status:'accepted',delivery:'current_turn',native_message_id:'native'});
  const sends:any[]=[];
  const interrupts:Array<{conversationId:string;sessionId:string}>=[];
  const ports={get:(id:string)=>{assert.equal(id,'chat');return c;},
    host:()=>({closed:false,maintenance:false,store:{hasUnresolvedMutations:()=>unresolved}} as unknown as Host),
    capability:()=>({supported:capable}),allowed:()=>allowed,ensureBranch:()=>c.branch_id='original',pathIds:()=>['turn'],
    profileRevisionCompatible:(profileId:string,revision:number)=>profileId===c.agent_profile_id&&revision===c.agent_profile?.revision&&!c.agent_profile.archived_at,
    interrupt:(conversationId:string,sessionId:string)=>{interrupts.push({conversationId,sessionId});},
    deliver:(...args:any[])=>deliver(...args),send:async(input:any)=>{sends.push(input);c.active_session_id=input.id;c.status='running';
      db.prepare('INSERT INTO conversation_turns(id,status) VALUES(?,?)').run(input.id,'accepted');return {turn:{id:input.id} as ConversationTurn};}};
  const store=new ConversationInterjections(db,ports);
  const args=(id='input')=>({id,conversation_id:'chat',idempotency_key:id,expected_revision:1,text:'Please also check the tests.'});
  return {db,c,ports,store,args,sends,interrupts,setCapability:(v:boolean)=>capable=v,setUnresolved:(v:boolean)=>unresolved=v,setAllowed:(v:boolean)=>allowed=v,
    delivery:(fn:typeof deliver)=>deliver=fn,async close(){await store.close();db.close();}};
}

test('Native interjections persist once, return actual receipt, and reject reused IDs with changed text',async()=>{
  const f=fixture();let calls=0;f.delivery(async()=>{calls++;return {status:'accepted',delivery:'current_turn',native_message_id:'native'};});
  try {assert.equal(f.store.submit(f.args()).status,'dispatching');await tick();
    assert.equal(f.store.submit(f.args()).status,'accepted');assert.equal(calls,1);assert.equal(f.sends.length,0);
    assert.throws(()=>f.store.submit({...f.args(),text:'Changed'}),{code:'IDEMPOTENCY_CONFLICT'});
    assert.throws(()=>f.store.get({conversation_id:'other',id:'input'}));
  } finally {await f.close();}
});
test('Delivery uncertainty is never retried or silently converted into a queued second model call',async()=>{
  const f=fixture();f.delivery(async()=>({status:'unknown',delivery:'current_turn',reason:'CONTROL_TIMEOUT'}));
  try {f.store.submit(f.args());await tick();f.c.active_session_id=null;f.c.status='idle';await f.store.reconcile();
    assert.equal(f.store.list({conversation_id:'chat'})[0].status,'unknown');assert.equal(f.sends.length,0);
    assert.equal(f.store.hasUncertain('chat',['turn']),true);assert.equal(f.store.hasUncertain('chat',['new-context']),false);
    assert.throws(()=>f.store.cancel({conversation_id:'chat',id:'input'}),{code:'BUSY'});
  } finally {await f.close();}
});
test('Unsupported providers queue durably, wait for cleanup, and dispatch messages in order without overlap',async()=>{
  const f=fixture();f.setCapability(false);
  try {f.store.submit(f.args('one'));f.store.submit(f.args('two'));await tick();assert.equal(f.sends.length,0);
    f.c.active_session_id=null;f.c.status='idle';f.c.cleanup_pending=true;await f.store.reconcile();assert.equal(f.sends.length,0);
    f.c.cleanup_pending=false;await f.store.reconcile();assert.equal(f.sends.length,1);assert.equal(f.sends[0].text,f.args().text);
    await f.store.reconcile();assert.equal(f.sends.length,1);
    f.c.active_session_id=null;f.c.status='idle';await f.store.reconcile();assert.equal(f.sends.length,2);
    assert.equal(f.store.get({conversation_id:'chat',id:'one'}).delivery,'next_turn');
  } finally {await f.close();}
});
test('Stop pauses pending inputs; a late native rejection cannot restart them; explicit resume is required',async()=>{
  const f=fixture();let finish!:(r:NativeInterjectionResult)=>void;
  f.delivery(()=>new Promise(r=>{finish=r;}));
  try {f.store.submit(f.args());f.store.pause('chat','OWNER_STOPPED');
    finish({status:'rejected',delivery:'current_turn',reason:'NO_ACTIVE_TURN'});await tick();
    assert.equal(f.store.get({conversation_id:'chat',id:'input'}).status,'paused');
    f.c.active_session_id=null;f.c.status='cancelled';await f.store.reconcile();assert.equal(f.sends.length,0);
    f.store.resume({conversation_id:'chat',id:'input'});await tick();assert.equal(f.sends.length,1);
  } finally {await f.close();}
});
test('New attachments and changed runtime options wait for a separately authorized turn',async()=>{
  const f=fixture();let deliveries=0;f.delivery(async()=>{deliveries++;return {status:'accepted',delivery:'current_turn'};});
  try {f.store.submit({...f.args(),runtime_options:{model:'another'}});await tick();assert.equal(deliveries,0);
    f.c.active_session_id=null;f.c.status='idle';await f.store.reconcile();assert.equal(f.sends[0].runtime_options.model,'another');
    assert.throws(()=>f.store.submit({...f.args('invalid-artifact'),attachments:[{artifact_id:'artifact_missing'}]}));
    assert.equal(f.store.list({conversation_id:'chat'}).length,1);
  } finally {await f.close();}
});
test('Changed permissions pause the queued snapshot rather than restoring old privileges',async()=>{
  const f=fixture();f.setCapability(false);
  try {f.store.submit(f.args());await tick();f.c.active_session_id=null;f.c.status='idle';f.c.settings.authorization.command_profiles=['new-command'];
    await f.store.reconcile();assert.equal(f.sends.length,0);assert.equal(f.store.get({conversation_id:'chat',id:'input'}).status,'paused');
    f.store.resume({conversation_id:'chat',id:'input'});await tick();assert.equal(f.sends.length,1);
    assert.deepEqual(f.sends[0].settings.authorization.command_profiles,['new-command']);
  } finally {await f.close();}
});
test('Changed next-turn settings cannot inject a message into the earlier running configuration',async()=>{
  const f=fixture();let deliveries=0;f.delivery(async()=>{deliveries++;return {status:'accepted',delivery:'current_turn'};});
  try {f.c.settings.disabled_extension_ids=['next-turn-extension'];f.store.submit(f.args());await tick();
    assert.equal(deliveries,0);assert.equal(f.store.get({conversation_id:'chat',id:'input'}).status,'queued');
    f.c.active_session_id=null;f.c.status='idle';await f.store.reconcile();
    assert.deepEqual(f.sends[0].settings.disabled_extension_ids,['next-turn-extension']);
  } finally {await f.close();}
});
test('Restart keeps unsent inputs paused and uncertain native sends unknown without replay',async()=>{
  const f=fixture();f.setCapability(false);
  try {f.store.submit(f.args());await tick();await f.store.close();
    f.db.prepare("UPDATE conversation_interjections SET status='dispatching' WHERE id='input'").run();
    const restored=new ConversationInterjections(f.db,f.ports);assert.equal(restored.get({conversation_id:'chat',id:'input'}).status,'unknown');
    assert.equal(f.sends.length,0);await restored.close();
  } finally {await f.close();}
});
test('History stays on its branch while admitted input on a retained native turn remains visible',async()=>{
  const f=fixture();try {f.store.submit(f.args('native'));await tick();f.setCapability(false);f.store.submit(f.args('queued'));await tick();
    f.store.cancel({conversation_id:'chat',id:'queued'});f.c.branch_id='other';
    const listed=f.store.list({conversation_id:'chat'});assert.deepEqual(listed.map(i=>i.id),['native']);
    assert.equal(f.store.get({conversation_id:'chat',id:'queued'}).status,'cancelled');
  }finally{await f.close();}
});

test('Queued inputs can be paused for editing, edited in place including attachment removal, and reject edits when dispatching or accepted',async()=>{
  const f=fixture();f.setCapability(false);
  f.db.exec('CREATE TABLE IF NOT EXISTS artifacts(id TEXT PRIMARY KEY,project_id TEXT NOT NULL,path TEXT NOT NULL,hash TEXT NOT NULL,bytes INTEGER NOT NULL,created_at TEXT NOT NULL,metadata_json TEXT)');
  const now=new Date().toISOString();
  f.db.prepare('INSERT INTO artifacts VALUES(?,?,?,?,?,?,?)').run('art-1','project','a.txt','sha256:0001',10,now,null);
  f.db.prepare('INSERT INTO artifacts VALUES(?,?,?,?,?,?,?)').run('art-2','project','b.txt','sha256:0002',12,now,null);
  try {
    f.store.submit({...f.args('q1'),mode:'queue',text:'Original draft',attachments:[{artifact_id:'art-1'},{artifact_id:'art-2'}]});
    const paused=f.store.pauseItem({conversation_id:'chat',id:'q1'});
    assert.equal(paused.status,'paused');
    assert.equal(paused.error?.code,'EDITING');
    // Idempotent pause on already-paused item
    assert.equal(f.store.pauseItem({conversation_id:'chat',id:'q1'}).status,'paused');
    // Cannot drain while locked in paused state
    f.c.active_session_id=null;f.c.status='idle';await f.store.reconcile();
    assert.equal(f.sends.length,0);
    // Removing one attachment while clearing text is valid because one attachment remains
    const removedOne=f.store.edit({conversation_id:'chat',id:'q1',text:'',remove_attachment_ids:['art-1']});
    assert.equal(removedOne.text,'');
    assert.deepEqual(removedOne.attachments.map(a=>a.artifact_id),['art-2']);
    assert.equal(removedOne.status,'paused');
    // Removing the last remaining attachment with empty text is rejected
    assert.throws(()=>f.store.edit({conversation_id:'chat',id:'q1',text:'   ',remove_attachment_ids:['art-2']}),{code:'INVALID_INPUT'});
    // Edit text and resume immediately drains updated text and remaining attachment
    const edited=f.store.edit({conversation_id:'chat',id:'q1',text:'Refined draft',resume:true});
    assert.equal(edited.text,'Refined draft');
    assert.equal(edited.status,'queued');
    await tick();
    assert.equal(f.sends.length,1);
    assert.equal(f.sends[0].text,'Refined draft');
    assert.deepEqual(f.sends[0].attachments,[{artifact_id:'art-2'}]);
    // Already accepted cannot be edited, paused, or sent now
    assert.throws(()=>f.store.edit({conversation_id:'chat',id:'q1',text:'Too late'}),{code:'BUSY'});
    assert.throws(()=>f.store.pauseItem({conversation_id:'chat',id:'q1'}),{code:'BUSY'});
    assert.throws(()=>f.store.sendNow({conversation_id:'chat',id:'q1'}),{code:'BUSY'});
    // Dispatching native item also rejects edit / pause / sendNow with BUSY
    f.c.active_session_id='turn';f.c.status='running';f.setCapability(true);
    let resolveDelivery!:(r:NativeInterjectionResult)=>void;
    f.delivery(()=>new Promise(r=>{resolveDelivery=r;}));
    const inflight=f.store.submit({...f.args('d1'),mode:'auto',text:'In flight'});
    assert.equal(inflight.status,'dispatching');
    assert.throws(()=>f.store.edit({conversation_id:'chat',id:'d1',text:'Nope'}),{code:'BUSY'});
    assert.throws(()=>f.store.pauseItem({conversation_id:'chat',id:'d1'}),{code:'BUSY'});
    assert.throws(()=>f.store.sendNow({conversation_id:'chat',id:'d1'}),{code:'BUSY'});
    resolveDelivery({status:'accepted',delivery:'current_turn',native_message_id:'n-d1'});
    await tick();
  } finally {await f.close();}
});

test('sendNow promotes priority ahead of earlier queued items without ever interrupting the running turn',async()=>{
  const f=fixture();f.setCapability(false);
  try {
    f.store.submit({...f.args('q1'),mode:'queue',text:'First queued'});
    f.store.submit({...f.args('q2'),mode:'queue',text:'Second queued'});
    f.store.submit({...f.args('q3'),mode:'queue',text:'Third queued'});
    assert.equal(f.interrupts.length,0);
    const noInterrupt=f.store.sendNow({conversation_id:'chat',id:'q3',interrupt_if_unsteerable:false});
    assert.equal(noInterrupt.status,'queued');
    assert.deepEqual(f.interrupts,[]);
    // Even if a legacy caller passes interrupt_if_unsteerable: true, sendNow never interrupts the active turn
    const promoted=f.store.sendNow({conversation_id:'chat',id:'q2',interrupt_if_unsteerable:true});
    assert.equal(promoted.status,'queued');
    assert.deepEqual(f.interrupts,[]);
    f.c.active_session_id=null;f.c.status='idle';
    await f.store.reconcile();
    assert.equal(f.sends.length,1);
    assert.equal(f.sends[0].text,'Second queued');
    f.c.active_session_id=null;f.c.status='idle';
    await f.store.reconcile();
    assert.equal(f.sends.length,2);
    assert.equal(f.sends[1].text,'Third queued');
    f.c.active_session_id=null;f.c.status='idle';
    await f.store.reconcile();
    assert.equal(f.sends.length,3);
    assert.equal(f.sends[2].text,'First queued');
  } finally {await f.close();}
});

test('Steer mode alone never interrupts the running reply when native delivery is rejected or runtime is unsteerable',async()=>{
  const f=fixture();
  f.delivery(async()=>({status:'rejected',delivery:'current_turn',reason:'TURN_NOT_READY'}));
  try {
    f.store.submit({...f.args('q-normal'),mode:'queue',text:'Normal queued'});
    f.store.submit({...f.args('steer-plain'),mode:'steer',text:'Small correction'});
    await tick();
    assert.deepEqual(f.interrupts,[]);
    assert.equal(f.store.get({conversation_id:'chat',id:'steer-plain'}).status,'queued');
    // A runtime that cannot steer at all queues the steer ahead of normal items instead of killing the reply.
    f.setCapability(false);
    f.store.submit({...f.args('steer-unsteerable'),mode:'steer',text:'Another correction'});
    await tick();
    assert.deepEqual(f.interrupts,[]);
    assert.equal(f.store.get({conversation_id:'chat',id:'steer-unsteerable'}).status,'queued');
    // When the running turn finishes naturally, the steered items drain ahead of normal queued items.
    f.c.active_session_id=null;f.c.status='idle';
    await f.store.reconcile();
    assert.equal(f.sends[0].text,'Another correction');
  } finally {await f.close();}
});

test('Steer mode never auto-interrupts even if interrupt_if_unsteerable is true, and explicit Stop pauses queued items',async()=>{
  const f=fixture();
  f.delivery(async()=>({status:'rejected',delivery:'current_turn',reason:'TURN_NOT_READY'}));
  try {
    f.store.submit({...f.args('steer-1'),mode:'steer',interrupt_if_unsteerable:true,text:'Urgent correction'});
    await tick();
    assert.deepEqual(f.interrupts,[]);
    assert.equal(f.store.get({conversation_id:'chat',id:'steer-1'}).status,'queued');
    // Explicit user Stop pauses the queued item
    f.store.pause('chat','OWNER_STOPPED');
    assert.equal(f.store.get({conversation_id:'chat',id:'steer-1'}).status,'paused');
    f.c.active_session_id=null;f.c.status='cancelled';
    await f.store.reconcile();
    assert.equal(f.sends.length,0);
  } finally {await f.close();}
});
