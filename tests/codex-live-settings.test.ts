import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createCodexRuntime,type CodexRuntime} from '../packages/agent-host/src/codex.ts';

const source=String.raw`
import{createInterface}from'node:readline';import fs from'node:fs';import path from'node:path';
const log=v=>fs.appendFileSync(process.env.FIXTURE_LOG,JSON.stringify(v)+'\n'),send=v=>process.stdout.write(JSON.stringify(v)+'\n');
if(process.argv.includes('generate-json-schema')){const dir=process.argv[process.argv.indexOf('--out')+1];fs.mkdirSync(path.join(dir,'v2'),{recursive:true});
 fs.writeFileSync(path.join(dir,'ClientRequest.json'),JSON.stringify(['thread/compact/start','collaborationMode/list']));
 fs.writeFileSync(path.join(dir,'v2/TurnStartParams.json'),JSON.stringify({properties:{collaborationMode:{}},definitions:{ModeKind:{enum:['default','plan']},Settings:{properties:{developer_instructions:{}}}}}));process.exit(0);}
let state={model:process.env.FIXTURE_MODE==='resume-default'?'other-model':'profile-default',effort:process.env.FIXTURE_MODE==='native-default'?null:'medium',sandboxPolicy:{type:'readOnly'},approvalPolicy:'never',collaborationMode:{mode:'default',settings:{model:'profile-default',reasoning_effort:'medium'}}},turns=0,catalogReads=0;
const config=()=>({config:{...(process.env.FIXTURE_MODE==='resume-default'?{}:{model:'profile-default'}),...(process.env.FIXTURE_MODE==='native-default'?{}:{model_reasoning_effort:'medium'})},layers:[],origins:{}});
log({boot:true});
createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);log(m);
 if(m.method==='initialize')send({id:m.id,result:{}});
 if(m.method==='config/read')send({id:m.id,result:process.env.FIXTURE_MODE==='legacy-config'?{config:config().config}:config()});
 if(m.method==='configRequirements/read')send({id:m.id,result:{requirements:null}});
 if(m.method==='model/list'){
  if(!m.params.cursor)catalogReads++;
  if(m.params.cursor&&process.env.FIXTURE_MODE==='catalog-failure'&&catalogReads>1){send({id:m.id,error:{code:-32600,message:'fixture changed'}});return;}
  setTimeout(()=>send({id:m.id,result:m.params.cursor?{data:[{model:'other-model',displayName:'Other model',description:'Official model description',isDefault:false,defaultReasoningEffort:'low',supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'high'}]}],nextCursor:null}:{data:[{model:'profile-default',displayName:'Profile default',isDefault:true,defaultReasoningEffort:'medium',supportedReasoningEfforts:[{reasoningEffort:'medium'},{reasoningEffort:'high'}]}],nextCursor:'page-2'}}),15);
 }
 if(m.method==='thread/start'||m.method==='thread/resume'){
  state={...state,model:m.params.model??state.model,effort:m.params.config?.model_reasoning_effort??state.effort,approvalPolicy:m.params.approvalPolicy??state.approvalPolicy,sandboxPolicy:{type:m.params.sandbox==='workspace-write'?'workspaceWrite':m.params.sandbox==='danger-full-access'?'dangerFullAccess':'readOnly'}};
  send({id:m.id,result:{thread:{id:'owned-thread'},model:state.model,reasoningEffort:state.effort,...state}});
 }
 if(m.method==='collaborationMode/list')send({id:m.id,result:{data:[{mode:'plan',model:'profile-default'},{mode:'default',model:'profile-default'}]}});
 if(m.method==='thread/settings/update'){
  if(process.env.FIXTURE_MODE==='unsupported'){send({id:m.id,error:{code:-32601,message:'unsupported'}});return;}
  state={...state,...(m.params.collaborationMode?{model:m.params.collaborationMode.settings.model,effort:m.params.collaborationMode.settings.reasoning_effort,collaborationMode:m.params.collaborationMode}:{}),
    ...(m.params.sandboxPolicy?{sandboxPolicy:m.params.sandboxPolicy}:{}),...(m.params.approvalPolicy?{approvalPolicy:m.params.approvalPolicy}:{})};
  const event=()=>{if(process.env.FIXTURE_MODE!=='no-notification')send({method:'thread/settings/updated',params:{threadId:'owned-thread',threadSettings:{...state,model:process.env.FIXTURE_MODE==='wrong-model'?'not-requested':state.model}}});};
  if(process.env.FIXTURE_MODE==='early-notification'){event();setTimeout(()=>send({id:m.id,result:{}}),30);}else{send({id:m.id,result:{}});setTimeout(event,30);}
 }
 if(m.method==='turn/start'){
  const id='t'+ ++turns;state={...state,model:m.params.collaborationMode?.settings?.model??state.model,effort:m.params.collaborationMode?.settings?.reasoning_effort,collaborationMode:m.params.collaborationMode};
  send({id:m.id,result:{turn:{id}}});send({method:'turn/started',params:{threadId:'owned-thread',turn:{id}}});
  if(process.env.FIXTURE_MODE!=='hold')send({method:'turn/completed',params:{threadId:'owned-thread',turn:{id,status:'completed'}}});
 }
});`;
async function fixture(t:TestContext,mode='',options:Record<string,any>={}){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'crossnode-codex-live-'));const script=path.join(root,'codex.mjs'),log=path.join(root,'calls.jsonl');await fs.writeFile(script,source);
 const runtime=await createCodexRuntime({executable:process.execPath,executableArgs:[script],cwd:root,env:{...process.env,FIXTURE_MODE:mode,FIXTURE_LOG:log},model:'first-model',reasoningEffort:'high',...options});
 t.after(async()=>{await runtime.close();assert.equal(path.dirname(await fs.realpath(root)),await fs.realpath(os.tmpdir()));await fs.rm(root,{recursive:true});});
 return {runtime,calls:async()=>(await fs.readFile(log,'utf8')).trim().split('\n').map(x=>JSON.parse(x))};
}
const prompt=(mode:'default'|'plan'='default')=>({prompt:'Fixture request',mode,signal:AbortSignal.timeout(3000),emit:()=>{}});
for(const mode of ['', 'early-notification'])test('idle model settings require native acknowledgement plus notification and preserve one thread: '+(mode||'late-notification'),{timeout:7000},async t=>{
 const f=await fixture(t,mode);await f.runtime.prompt(prompt());
 assert.equal(await f.runtime.configureTurn({model:'other-model',reasoningEffort:'high'},AbortSignal.timeout(1000)),true);
 await f.runtime.prompt(prompt());
 assert.equal(await f.runtime.configureTurn({},AbortSignal.timeout(1000)),true);await f.runtime.prompt(prompt());
 const calls=await f.calls(),turns=calls.filter(c=>c.method==='turn/start');assert.equal(calls.filter(c=>c.boot).length,1);assert.equal(calls.filter(c=>c.method==='thread/start').length,1);
 assert.deepEqual(turns.map(c=>[c.params.collaborationMode.settings.model,c.params.collaborationMode.settings.reasoning_effort]),[['first-model','high'],['other-model','high'],['profile-default','medium']]);
 assert.equal(f.runtime.sessionId,'owned-thread');assert.equal(calls.filter(c=>c.method==='thread/settings/update').length,2);
});
test('default effort uses explicit collaboration null rather than sticky top-level null',{timeout:6000},async t=>{
 const f=await fixture(t,'native-default');assert.equal(await f.runtime.configureTurn({model:'other-model'},AbortSignal.timeout(1000)),true);await f.runtime.prompt(prompt());
 const update=(await f.calls()).find(c=>c.method==='thread/settings/update');assert.equal(update.params.collaborationMode.settings.reasoning_effort,null);assert.equal(Object.hasOwn(update.params,'effort'),false);
 assert.equal((await f.calls()).find(c=>c.method==='turn/start').params.collaborationMode.settings.reasoning_effort,null);
});
for(const mode of ['unsupported','no-notification','wrong-model'])test('unconfirmed settings cannot report native success: '+mode,{timeout:5000},async t=>{
 const f=await fixture(t,mode);assert.equal(await f.runtime.configureTurn({model:'other-model',reasoningEffort:'low'},AbortSignal.timeout(100)),false);
 assert.equal((await f.calls()).filter(c=>c.method==='turn/start').length,0);
});
test('changing model after plan mode retains its confirmed permissions and mode',{timeout:7000},async t=>{
 const controls={provider:'codex',sandbox_mode:'workspace-write',approval_policy:'on-request'};
 const f=await fixture(t,'',{nativeControls:controls});await f.runtime.prompt(prompt('plan'));
 assert.equal(await f.runtime.configureTurn({model:'other-model',reasoningEffort:'low'},AbortSignal.timeout(1000)),true);
 await f.runtime.prompt(prompt('plan'));await f.runtime.prompt(prompt('default'));
 const updates=(await f.calls()).filter(c=>c.method==='thread/settings/update'),inference=updates.find(c=>c.params.collaborationMode);assert.equal(inference.params.collaborationMode.mode,'plan');assert.equal(Object.hasOwn(inference.params,'sandboxPolicy'),false);
 assert.deepEqual(updates.filter(c=>c.params.sandboxPolicy).map(c=>c.params.sandboxPolicy.type),['readOnly','workspaceWrite']);
 const turns=(await f.calls()).filter(c=>c.method==='turn/start');assert.equal(turns[1].params.collaborationMode.settings.model,'other-model');assert.equal(turns[1].params.sandboxPolicy.type,'readOnly');assert.equal(turns[2].params.sandboxPolicy.type,'workspaceWrite');assert.equal(f.runtime.alive,true);
});
test('resident catalog shares complete pages, is immutable and never adopts a conversation override',{timeout:6000},async t=>{
 const f=await fixture(t);const [a,b]=await Promise.all([f.runtime.readModelCatalog(),f.runtime.readModelCatalog()]);assert.equal(a?.models.length,2);assert.deepEqual(a,b);assert.equal((await f.calls()).filter(c=>c.method==='model/list').length,2);
 a!.models[0].name='changed';assert.notEqual(b!.models[0].name,'changed');assert.notEqual(f.runtime.modelCatalog!.models[0].name,'changed');assert.equal(await f.runtime.configureTurn({model:'other-model',reasoningEffort:'high'},AbortSignal.timeout(1000)),true);
 assert.equal(f.runtime.modelCatalog!.current_model,'profile-default');assert.equal(f.runtime.modelCatalog!.current_reasoning_effort,'medium');assert.equal(f.runtime.modelCatalog!.models[1].description,'Official model description');
 const evidence=await f.runtime.readConfigurationState();assert.ok(evidence?.stamp);assert.equal(JSON.stringify(evidence).includes('profile-default'),false);
});
test('a failed catalog page preserves the last complete cache without returning partial results',{timeout:6000},async t=>{
 const f=await fixture(t,'catalog-failure');const first=await f.runtime.readModelCatalog();assert.equal(first?.models.length,2);assert.equal(await f.runtime.readModelCatalog(),undefined);assert.deepEqual(f.runtime.modelCatalog,first);
});
test('one cancelled catalog reader does not cancel its coalesced sibling',{timeout:6000},async t=>{
 const f=await fixture(t),abort=new AbortController();const abandoned=f.runtime.readModelCatalog(abort.signal),kept=f.runtime.readModelCatalog();abort.abort();await assert.rejects(abandoned);assert.equal((await kept)?.models.length,2);assert.equal(f.runtime.alive,true);
});
test('configuration cannot mutate an already active turn',{timeout:6000},async t=>{
 const f=await fixture(t,'hold');const abort=new AbortController();let announce!:()=>void;const ready=new Promise<void>(r=>announce=r);const pending=f.runtime.prompt({...prompt(),signal:abort.signal,emit:e=>{if(e.method==='crossnode/promptAnchor')announce();}});void pending.catch(()=>{});await ready;
 assert.equal(await f.runtime.configureTurn({model:'other-model'},AbortSignal.timeout(1000)),false);assert.equal((await f.calls()).filter(c=>c.method==='thread/settings/update').length,0);abort.abort();await assert.rejects(pending);
});


test('follow-Agent after restoring a saved model uses native configuration default rather than the saved override',{timeout:6000},async t=>{
 const f=await fixture(t,'resume-default',{resume:'owned-thread',model:undefined,reasoningEffort:undefined});
 assert.equal(await f.runtime.configureTurn({},AbortSignal.timeout(1000)),true);await f.runtime.prompt(prompt());
 const calls=await f.calls();assert.equal(calls.filter(c=>c.method==='thread/resume').length,1);assert.equal(calls.find(c=>c.method==='thread/settings/update').params.collaborationMode.settings.model,'profile-default');assert.equal(calls.find(c=>c.method==='turn/start').params.collaborationMode.settings.model,'profile-default');
});


test('legacy configuration evidence falls back without waiting for another unsupported query',{timeout:5000},async t=>{
 const f=await fixture(t,'legacy-config');assert.equal(await f.runtime.readConfigurationState(AbortSignal.timeout(1000)),undefined);
 assert.equal((await f.calls()).filter(c=>c.method==='configRequirements/read').length,0);assert.equal(f.runtime.alive,true);
});

test('persistent effort survives boot, live settings and turn submission', async t => {
  const f = await fixture(t, '', { reasoningEffort: 'persistent' });
  assert.equal(await f.runtime.configureTurn({ model: 'other-model', reasoningEffort: 'persistent' }, AbortSignal.timeout(3000)), true);
  await f.runtime.prompt(prompt());
  const calls = await f.calls();
  assert.equal(calls.find(call => call.method === 'thread/start').params.config.model_reasoning_effort, 'persistent');
  for (const method of ['thread/settings/update', 'turn/start'])
    assert.equal(calls.find(call => call.method === method).params.collaborationMode.settings.reasoning_effort, 'persistent');
});
