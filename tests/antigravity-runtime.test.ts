import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { classifyAntigravityAcpVersion, isAntigravitySteeringVersion, createAntigravityRuntime, formatAntigravityAnswers, prepareAntigravityCrossnodePolicy, prepareAntigravityChildEnvironment } from '../packages/agent-host/src/antigravity-runtime.ts';
import type { AntigravityRuntimeOptions } from '../packages/agent-host/src/antigravity-runtime.ts';
import { createAntigravityToolObserver, prepareAntigravityCrossnodeHook } from '../packages/agent-host/src/antigravity-subagents.ts';
import { normalizeNativeQuestions } from '../packages/agent-host/src/native-user-input.ts';
import { buildSteps } from '../packages/workbench/src/lib-steps.ts';
import { isAntigravityGeneratedImageName, isAntigravityImageGeneration } from '../packages/agent-host/src/antigravity-output-images.ts';
import { outputImageEventSchema } from '../packages/contracts/src/output-image.ts';
import { runtimeFailure } from '../packages/agent-host/src/runtime-failure.ts';
import { projectAssistantOutput } from '../packages/coordinator/src/assistant-output.ts';
import { providerCapabilities } from '../packages/coordinator/src/provider-capabilities.ts';
import { testPng } from './fixtures/png.ts';

const fake = `import fs from 'node:fs';import{createInterface}from'node:readline';
const sessionId='isolated-native',scenario=process.env.ACP_SCENARIO;let promptId,turn=0;
const send=f=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...f})+'\\n');
const update=u=>send({method:'session/update',params:{sessionId:scenario==='foreign'?'foreign-context':sessionId,update:u}});
const grouped=scenario.startsWith('select-');
const option=(id,category,values)=>{
  const choices=values.map(value=>({value,name:value}));
  return {id,category,type:'select',currentValue:values[0],options:grouped?[{group:'family',name:'Family',options:choices}]:choices};
};
const configOptions=[option('model','model',['model-a','model-b']),option('thought_level','thought_level',['low','high'])];
if(grouped && scenario!=='select-missing')
  configOptions.push(option('agent-mode','mode',scenario==='select-default'?['default']:['default','plan']));
const rl=createInterface({input:process.stdin});
rl.on('close',()=>{if(scenario==='degraded-network-buffered'){const logDir=process.env.ACP_LOG_DIR;if(logDir){fs.mkdirSync(logDir,{recursive:true});fs.writeFileSync(logDir+'/acp-server-test-'+process.pid+'.log','E1122 23:57:23.535 264 errorreport.go:282] Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF\\n');}}});
rl.on('line',line=>{let f=JSON.parse(line);fs.appendFileSync(process.env.ACP_LOG,JSON.stringify(f)+'\\n');
if(f.method==='initialize'){send({id:f.id,result:{protocolVersion:scenario==='bad-version'?2:1,agentInfo:{name:scenario==='other-agent'?'Different ACP Agent':'Antigravity ACP Server',version:process.env.ACP_VERSION??(scenario==='unverified-version'?'1.3.2':scenario==='legacy-version'?'1.4.12':scenario==='future-version'?'1.6.0':'1.5.4')},agentCapabilities:{loadSession:scenario!=='no-load',sessionCapabilities:scenario.startsWith('fast-resume')?{resume:{}}:{},promptCapabilities:{image:scenario!=='no-image',...(scenario==='media'?{audio:true,embeddedContext:true}:{})}}}});return;}
if(f.method==='session/resume'&&scenario==='fast-resume-unavailable'){send({id:f.id,error:{code:-32601,message:'method not found'}});return;}
if(f.method==='session/resume'&&scenario==='fast-resume-rejected'){send({id:f.id,error:{code:-32602,message:'invalid'}});return;}
if(f.method==='session/new'||f.method==='session/load'||f.method==='session/resume'){
if(scenario==='auth'){send({id:f.id,error:{code:-32000,message:'Authentication required token must never leak'}});return;}
if(scenario==='degraded-network'||scenario==='degraded-network-buffered'||scenario==='degraded-unknown'){if(scenario==='degraded-network'){const logDir=process.env.ACP_LOG_DIR;if(logDir){fs.mkdirSync(logDir,{recursive:true});fs.writeFileSync(logDir+'/acp-server-test-'+process.pid+'.log','E1122 18:57:05.398 66 errorreport.go:282] Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF\\n');}}
send({id:f.id,result:{sessionId,modes:{currentModeId:'default',availableModes:[{id:'default'},{id:'plan'}]},configOptions:[option('mode','mode',['default','plan'])]}});return;}
if(f.method==='session/load')update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'historical reply'}});
const modes=grouped && scenario!=='select-both'?undefined:{currentModeId:'default',availableModes:[{id:'default'},{id:'plan'}]};
send({id:f.id,result:{sessionId:scenario==='wrong-load'?'wrong-context':sessionId,modes,configOptions}});return;}
if(f.method==='session/set_config_option'){
if(scenario!=='select-ignored'||f.params.configId!=='agent-mode')configOptions.find(o=>o.id===f.params.configId).currentValue=f.params.value;
if(f.params.configId==='model')configOptions[1]=option('thought_level','thought_level',f.params.value==='model-b'?['low','high','xhigh']:['low','high']);send({id:f.id,result:{configOptions}});return;}
if(f.method==='session/set_mode'){send({id:f.id,result:{}});return;}
if(f.method==='session/prompt'){const prevId=promptId;turn++;
if(scenario==='steer'||scenario==='steer-chain'||scenario==='steer-cancel'||scenario==='steer-rpc-unsupported'||scenario==='steer-rpc-rejected'||scenario==='steer-no-yield'){
  if(turn===1){
    promptId=f.id;
    update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'working...'}});
    return;
  }
  if(scenario==='steer-rpc-unsupported'){send({id:f.id,error:{code:-32601,message:'steering unsupported'}});setTimeout(()=>send({id:prevId,result:{stopReason:'end_turn'}}),40);return;}
  if(scenario==='steer-rpc-rejected'){send({id:f.id,error:{code:-32602,message:'invalid steer'}});setTimeout(()=>send({id:prevId,result:{stopReason:'end_turn'}}),40);return;}
  if(scenario==='steer-no-yield'){return;}
  promptId=f.id;
  send({id:prevId,result:{stopReason:'end_turn'}});
  if(scenario==='steer-cancel')return;
  if(scenario==='steer-chain'&&turn===2){update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:' steered-1:' + f.params.prompt[0].text}});return;}
  setTimeout(()=>{
    update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:' steered:' + f.params.prompt[0].text}});
    send({id:f.id,result:{stopReason:'end_turn',usage:{inputTokens:200,outputTokens:50,totalTokens:250}}});
  },25);
  return;
}
promptId=f.id;
if(process.env.ACP_UPDATES){for(const u of JSON.parse(process.env.ACP_UPDATES))update(u);if(scenario==='wait-for-policy')return;}
if(scenario==='malformed'){process.stdout.write('not-json\\n');return;}
if(scenario==='overflow'){process.stdout.write('x'.repeat(1000));return;}
if(scenario==='exit'){process.exit(4);}
if(['permission','permission-wait','permission-no-reject','permission-update','permission-custom','unsupported'].includes(scenario)){
if(scenario==='permission-custom'){if(process.env.ACP_ANNOUNCE)update(JSON.parse(process.env.ACP_ANNOUNCE));send({id:'permission-1',method:'session/request_permission',params:{sessionId,toolCall:JSON.parse(process.env.ACP_TOOLCALL),options:[{optionId:'allow-always',kind:'allow_always'},{optionId:'allow-once',kind:'allow_once'},{optionId:'deny-once',kind:'reject_once'}]}});}
else if(scenario==='unsupported')send({id:'client-1',method:'fs/write_text_file',params:{sessionId,path:'outside',content:'blocked'}});
else send({id:'permission-1',method:'session/request_permission',params:{sessionId,toolCall:{toolCallId:'tool-1',title:'Native fixture',kind:'edit',rawInput:{path:'fixture'}},options:[{optionId:'allow-always',kind:'allow_always'},{optionId:'allow-once',kind:'allow_once'},...(scenario==='permission-no-reject'?[]:[{optionId:'deny-once',kind:'reject_once'}])]}});return;}
if(scenario==='image-async'||scenario==='image-never'){update({sessionUpdate:'tool_call',toolCallId:'call-async',name:'invoke_subagent',rawInput:{TypeName:'image-generator'},status:'in_progress',kind:'other'});
update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Generating the image now...'}});send({id:f.id,result:{stopReason:'end_turn'}});
if(scenario==='image-async')setTimeout(()=>{fs.mkdirSync(process.env.ACP_BRAIN,{recursive:true});fs.writeFileSync(process.env.ACP_BRAIN+'/late_'+Date.now()+'.png',Buffer.from(process.env.ACP_PNG,'base64'));},300);return;}
if(scenario==='image-gen'||scenario==='image-quiet'){const dir=process.env.ACP_BRAIN,png=Buffer.from(process.env.ACP_PNG,'base64');fs.mkdirSync(dir+'/.user_uploaded',{recursive:true});
if(scenario==='image-gen'&&turn===1)update({sessionUpdate:'tool_call',toolCallId:'call-1',name:'invoke_subagent',args:{TypeName:'image-generator'},status:'in_progress',kind:'other'});
fs.writeFileSync(dir+'/generated_'+turn+'_'+Date.now()+'.png',png);fs.writeFileSync(dir+'/agent_preview_'+turn+'.png',png);fs.writeFileSync(dir+'/stale_'+turn+'_1000000000000.png',png);fs.writeFileSync(dir+'/.user_uploaded/upload_'+turn+'.png',png);fs.writeFileSync(dir+'/notes_'+turn+'.md','not an image');}
if(scenario==='ask-question'||scenario==='ask-question-multi'){
  const questions=scenario==='ask-question-multi'
    ?[{question:'Which tracks?',options:['(Recommended) A. Tests','B. Syshelper'],is_multi_select:true},{question:'Ship today?',options:['Yes','No'],is_multi_select:false}]
    :[{question:'Next direction?',options:['(Recommended) A. Quality','B. Native helper'],is_multi_select:false}];
  if(turn===1){
    update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Please pick a direction:'}});
    update({sessionUpdate:'tool_call',toolCallId:'call-ask-1',name:'ask_question',args:{questions},rawInput:{questions},status:'in_progress',kind:'other',title:'Run ask_question'});
    update({sessionUpdate:'tool_call_update',toolCallId:'call-ask-1',name:'ask_question',args:{questions},rawInput:{questions},status:'pending',kind:'other',title:'Run ask_question'});
    update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'\\n'+questions.map(q=>q.question+'\\n'+q.options.map((o,i)=>'- ['+(i+1)+'] '+o).join('\\n')).join('\\n')+'\\n'}});
    send({id:f.id,result:{stopReason:'end_turn',usage:{inputTokens:100,outputTokens:40,totalTokens:140}}});
    return;
  }
  update({sessionUpdate:'tool_call_update',toolCallId:'call-ask-1',name:'ask_question',args:{questions},rawInput:{questions},status:'in_progress',kind:'other',title:'Run ask_question'});
  update({sessionUpdate:'tool_call_update',toolCallId:'call-ask-1',name:'ask_question',args:{questions},rawInput:{questions},status:'completed',kind:'other',title:'Run ask_question'});
  update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Proceeding with: '+f.params.prompt[0].text}});
  send({id:f.id,result:{stopReason:'end_turn',usage:{inputTokens:150,outputTokens:60,totalTokens:210}}});
  return;
}
update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'hello'}});
if(scenario==='late-title'&&turn===1){send({id:f.id,result:{stopReason:'end_turn'}});setTimeout(()=>update({sessionUpdate:'session_info_update',title:'Late \\u001b[31mTitle'}),20);return;}
if(scenario==='usage'){setTimeout(()=>{update({sessionUpdate:'usage_update',used:12703,size:1048576});send({id:f.id,result:{stopReason:'end_turn',usage:{inputTokens:12427,outputTokens:276,thoughtTokens:102,totalTokens:12703}}});},40);return;}
if(scenario==='cancel-usage'){update({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'thinking '.repeat(30)}});setTimeout(()=>{send({id:f.id,result:{stopReason:'cancelled',usage:{inputTokens:800,outputTokens:120,thoughtTokens:120,totalTokens:920}}});},40);return;}
if(['waiting','no-cancel-ack'].includes(scenario)&&turn===1)return;
send({id:f.id,result:{stopReason:scenario==='other-stop'?'max_tokens':'end_turn'}});return;}
if(f.method==='session/cancel'){if(scenario!=='no-cancel-ack')send({id:promptId,result:{stopReason:'cancelled'}});return;}
if(f.id==='permission-1'||f.id==='client-1'){if(scenario!=='permission-wait')send({id:promptId,result:{stopReason:'end_turn'}});return;}
});`;

async function fixture(t: TestContext, scenario = 'normal', extra: Partial<AntigravityRuntimeOptions> = {}, env: Record<string, string> = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-agy-runtime-'));
  const script = path.join(directory, 'cli.mjs'), log = path.join(directory, 'wire.jsonl');
  await fs.writeFile(script, fake);
  const options: AntigravityRuntimeOptions = { executable: process.execPath, executableArgs: [script], cwd: directory,
    env: { ...process.env, ...env, ACP_SCENARIO: scenario, ACP_LOG: log }, nativeConfig: { kind: 'antigravity', gemini_dir: path.join(directory, '.gemini') },
    stderr: chunk => t.diagnostic(chunk.toString()),
    requestTimeoutMs: 1000, interruptTimeoutMs: 120, ...extra };
  let runtime: Awaited<ReturnType<typeof createAntigravityRuntime>> | undefined;
  t.after(async () => {
    await runtime?.close();
    const resolved = await fs.realpath(directory);
    assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('crossnode-agy-runtime-'));
    await fs.rm(resolved, { recursive: true });
  });
  return { directory, options, create: async () => runtime = await createAntigravityRuntime(options),
    wire: async (): Promise<Record<string, any>[]> => (await fs.readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(row => JSON.parse(row)) };
}
const input = (emit: (frame: Record<string, unknown>) => void = () => {}) => ({ prompt: 'synthetic fixture only', signal: new AbortController().signal, emit });
const code = (wanted: string) => (cause: unknown) => (cause as { code?: string }).code === wanted;
async function until(check: () => Promise<boolean>) { for (let i = 0; i < 100; i++) { if (await check()) return; await delay(10); } throw Error('Fixture condition timed out'); }

test('ACP normal prompt has independent provider lifecycle and one submission', async t => {
  const f = await fixture(t), runtime = await f.create(), events: Record<string, any>[] = [];
  let submitted = 0;
  const result = await runtime.prompt({ ...input(frame => events.push(frame)), onSubmissionStarted: () => { submitted++; } });
  assert.deepEqual(result, { status: 'completed', sessionId: 'isolated-native', reusable: true });
  assert.equal(submitted, 1);
  assert.equal(events[0].params.event, 'session_started');
  assert.equal(events[1].params.event, 'turn_started');
  assert.equal(events[2].method, 'session/update');
  assert.deepEqual(events[2].crossnode, { provider: 'antigravity', replay: false });
  assert.equal(events.at(-1)?.params.stopReason, 'end_turn');
  assert.equal(runtime.capabilities.compact, false);
  const wire = await f.wire();
  assert.deepEqual(wire[0].params.clientCapabilities, {});
  assert.equal(wire.filter(frame => frame.method === 'session/prompt').length, 1);
});

test('ACP usage_update and prompt usage feed the context and speed dashboard', async t => {
  const updates: Record<string, any>[] = [];
  const f = await fixture(t, 'usage', { dashboard: update => updates.push(update) }), runtime = await f.create();
  await runtime.prompt(input());
  const context = updates.filter(row => row.context).at(-1);
  assert.deepEqual(context?.context, { used_tokens: 12703, window_tokens: 1048576, used_percent: (12703 / 1048576) * 100, quality: 'reported' });
  assert.equal(context?.provider, 'antigravity');
  assert.equal(context?.model, 'model-a');
  assert.equal(context?.native_session_id, 'isolated-native');
  const speed = updates.filter(row => row.speed).at(-1)?.speed;
  assert.equal(speed.phase, 'complete');
  assert.equal(speed.quality, 'estimated');
  assert.equal(speed.output_tokens, 276);
  assert.ok(speed.duration_ms >= 30 && speed.tokens_per_second > 0);
  assert.equal(speed.samples.length, 1);
  assert.equal(updates.filter(row => row.speed)[0].speed.phase, 'streaming');
});

test('ACP session_info_update becomes a native title, including one generated after its turn', async t => {
  const { normalizeAntigravityEvent } = await import('../packages/agent-host/src/antigravity-events.ts');
  assert.deepEqual(normalizeAntigravityEvent({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'session_info_update', title: '  Count From 1 To 60 ' } } }),
    { kind: 'title', title: 'Count From 1 To 60', native_session_id: 's', native_title_source: 'provider' });
  assert.equal(normalizeAntigravityEvent({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'session_info_update', title: null } } }).kind, 'native.event');
  assert.equal(normalizeAntigravityEvent({ method: 'session/update', crossnode: { replay: true }, params: { sessionId: 's', update: { sessionUpdate: 'session_info_update', title: 'Old' } } }).kind, 'native.event');
  const f = await fixture(t, 'late-title'), runtime = await f.create();
  await runtime.prompt(input());
  await delay(80);
  const second: Record<string, any>[] = [];
  await runtime.prompt(input(frame => second.push(frame)));
  assert.equal(second[0].params.event, 'session_started');
  const title = second.map(frame => normalizeAntigravityEvent(frame)).find(event => event.kind === 'title');
  assert.deepEqual(title, { kind: 'title', title: 'Late Title', native_session_id: 'isolated-native', native_title_source: 'provider' });
  assert.equal(second.filter(frame => frame.params?.update?.sessionUpdate === 'session_info_update').length, 1);
});

test('ACP accepts the verified 1.4.x server line', async t => {
  const f = await fixture(t, 'legacy-version'), runtime = await f.create();
  assert.equal(runtime.sessionId, 'isolated-native');
});

for (const unavailable of [false,true]) test('ACP exact resume negotiates history without replay, unsupported='+unavailable, async t=>{
  const f=await fixture(t,unavailable?'fast-resume-unavailable':'fast-resume',{resume:'isolated-native'});
  const agent=await f.create();
  assert.equal((await agent.prompt(input())).status,'completed');
  const messages=(await f.wire()).filter(e=>['session/resume','session/prompt','session/load','session/new'].includes(e.method));
  assert.deepEqual(messages.map(m=>m.method),['session/resume',...(unavailable?['session/load']:[]),'session/prompt']);
  assert.equal(messages[0].params.sessionId,'isolated-native');
  assert.equal(messages[0].params.cwd,f.directory);
  assert.ok(Array.isArray(messages[0].params.mcpServers));
  if(unavailable)assert.deepEqual(messages[0].params,messages[1].params);
});
test('rejected resume does not create or reload another thread',async t=>{
  const f=await fixture(t,'fast-resume-rejected',{resume:'isolated-native'});
  await assert.rejects(f.create());
  assert.deepEqual((await f.wire()).map(m=>m.method),['initialize','session/resume']);
});

test('ACP exact load labels startup replay and never includes it in a new turn', async t => {
  const historical: Record<string, any>[] = [];
  const f = await fixture(t, 'normal', { resume: 'isolated-native', emit: frame => historical.push(frame) });
  const runtime = await f.create(), events: Record<string, any>[] = [];
  assert.equal(historical.length, 1); assert.equal(historical[0].crossnode.replay, true);
  await runtime.prompt(input(frame => events.push(frame)));
  assert.ok(!JSON.stringify(events).includes('historical reply'));
  const wire = await f.wire();
  assert.equal(wire.filter(frame => frame.method === 'session/new').length, 0);
  assert.equal(wire.find(frame => frame.method === 'session/load')?.params.sessionId, 'isolated-native');
});

for (const [scenario, wanted, extra] of [
  ['bad-version', 'ACP_PROTOCOL_UNSUPPORTED', {}], ['no-load', 'NATIVE_RESUME_UNAVAILABLE', { resume: 'isolated-native' }],
  ['wrong-load', 'NATIVE_SESSION_MISMATCH', { resume: 'isolated-native' }], ['auth', 'AUTHENTICATION_REQUIRED', {}],
  ['unverified-version', 'ANTIGRAVITY_VERSION_TOO_OLD', {}], ['other-agent', 'ANTIGRAVITY_AGENT_MISMATCH', {}],
] as const) test('ACP startup rejects incompatible context: ' + scenario, async t => {
  const f = await fixture(t, scenario, extra);
  await assert.rejects(f.create(), cause => {
    const diagnostic = runtimeFailure(cause, { code: 'PERSISTENT_RUNTIME_FAILED', provider: 'antigravity', phase: 'initializing_agent' });
    if (scenario === 'unverified-version') assert.equal(diagnostic.message, '当前 Antigravity CLI 版本过旧，请升级到 1.4 或更高版本；本轮消息未发送');
    if (scenario === 'other-agent') assert.match(diagnostic.message, /所选程序不是 Antigravity ACP Server/);
    return code(wanted)(cause) && !String(cause).includes('token must never leak');
  });
});

for (const decision of ['allow', 'deny', 'absent'] as const) test('ACP native permissions cannot bypass the Host bridge: ' + decision, async t => {
  const f = await fixture(t, 'permission'), runtime = await f.create();
  let called = false;
  await runtime.prompt({ ...input(), ...(decision === 'absent' ? {} : { nativeApproval: async () => { called = true; return decision === 'allow' ? { behavior: 'allow' as const } : { behavior: 'deny' as const, message: 'Denied by fixture' }; } }) });
  const answer = (await f.wire()).find(frame => frame.id === 'permission-1');
  assert.deepEqual(answer?.result, { outcome: { outcome: 'selected', optionId: 'deny-once' } });
  assert.equal(called, false);
});

test('ACP permission denial records the blocked tool and decision without raw input', async t => {
  const f = await fixture(t, 'permission'), runtime = await f.create(), events: Record<string, any>[] = [];
  await runtime.prompt(input(frame => events.push(frame)));
  const blocked = events.find(frame => frame.params?.event === 'native_permission_blocked');
  assert.deepEqual(blocked?.params, { event: 'native_permission_blocked', sessionId: 'isolated-native', toolCallId: 'tool-1',
    reason: 'CROSSNODE_ONLY', tool: 'Native fixture', kind: 'edit', crossnode_bridge_tool: false,
    offered: ['allow_always', 'allow_once', 'reject_once'], decision: 'reject_once' });
  assert.deepEqual(events.find(frame => frame.params?.event === 'turn_finished')?.params.blockedTools, ['Native fixture']);
});

const bridge = { mcpServers: [{ name: 'crossnode', command: process.execPath, args: [], env: [] }] };

test('Swarm permits coordinator subagent replies and denies worker send_message in both guards', async t => {
  const f = await fixture(t);
  for (const role of ['coordinator', 'worker'] as const) {
    const worker = role === 'worker';
    const swarm = { role, depth: worker ? 1 as const : 0 as const, unattended: worker, worktree_jailed_writes: false };
    const { hookScript } = await prepareAntigravityCrossnodeHook(f.directory, ['crossnode'], { swarm });
    const result = spawnSync(process.execPath, [hookScript], {
      input: JSON.stringify({ toolCall: { name: 'send_message', args: {} } }), encoding: 'utf8', windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).decision, worker ? 'deny' : 'allow');
    const bypassed = createAntigravityToolObserver(['crossnode'], { swarm });
    assert.equal(bypassed('child', { ...toolStart, name: 'send_message' }), false);
    assert.equal(bypassed('child', toolEnd), worker);
  }
});

test('ACP observer and installed hook agree on scoped exceptions and denied tools', async t => {
  const f = await fixture(t);
  const options = { webSearch: 'disabled' as const, subagentPolicy: 'off' as const,
    allowedSessionIds: ['session-1'], stagedMediaDir: path.join(f.directory, 'staged-media'),
    mcpSchemaRoot: path.join(f.directory, 'mcp'), brainRoot: path.join(f.directory, 'brain') };
  const schema = path.join(options.mcpSchemaRoot, 'crossnode', 'files_list.json');
  const spill = path.join(options.brainRoot, 'session-1', '.system_generated', 'steps', '35', 'output.txt');
  const outside = path.join(f.directory, 'other.json');
  const media = path.join(path.dirname(spill), 'media_0.png');
  const foreign = media.replace('session-1', 'session-2');
  const staged = path.join(options.stagedMediaDir, 'a'.repeat(64) + '.mp4');
  const invalid = path.join(options.stagedMediaDir, 'other.mp4');
  for (const file of [schema, spill, outside, media, foreign, staged, invalid]) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '{}');
  }
  const { hookScript, policyFile } = await prepareAntigravityCrossnodeHook(f.directory, ['crossnode'], options);
  const bypassed = createAntigravityToolObserver(['crossnode'], options);
  for (const [name, args, permitted] of [
    ['read_file', { Path: schema }, true], ['read_file', { Path: spill }, true], ['read_file', { Path: outside }, false],
    ['read_file', { Path: media }, true], ['read_file', { Path: foreign }, false],
    ['read_file', { Path: staged }, true], ['read_file', { Path: invalid }, false],
    ['call_mcp_tool', { ServerName: 'crossnode' }, true], ['call_mcp_tool', { ServerName: 'outside' }, false],
    ['invoke_subagent', { TypeName: 'image-generator' }, true], ['invoke_subagent', { TypeName: 'self' }, false],
    ['update_steps', {}, true], ['run_command', {}, false],
  ] as const) {
    const result = spawnSync(process.execPath, [hookScript], {
      input: JSON.stringify({ toolCall: { name, args } }), encoding: 'utf8', windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).decision, permitted ? (name === 'read_file' || name === 'call_mcp_tool' ? 'auto_approve' : 'allow') : 'deny');
    assert.equal(bypassed('main', { ...toolStart, name, rawInput: args }), false);
    assert.equal(bypassed('main', toolEnd), !permitted);
  }
  for (const invalidPolicy of ['{', '{}', '{"allowedSessionIds":[]}']) {
    await fs.writeFile(policyFile, invalidPolicy);
    const result = spawnSync(process.execPath, [hookScript], {
      input: JSON.stringify({ toolCall: { name: 'read_file', args: { Path: media } } }),
      encoding: 'utf8', windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).decision, 'deny');
  }
  assert.equal(bypassed('main', { ...toolStart, name: 'update_steps' }), false);
  assert.equal(bypassed('child', toolStart), false);
  assert.equal(bypassed('child', toolEnd), true);
  assert.equal(bypassed('main', toolEnd), false);
});

test('Antigravity release classification uses numeric components', () => {
  for (const value of ['1.3.99', '0.99.0', 'not-a-version', '1.6', '1.6.o', undefined])
    assert.equal(classifyAntigravityAcpVersion(value), 'too_old');
  for (const value of ['1.4.0', '1.5.0', '1.5.27', '1.5.10000'])
    assert.equal(classifyAntigravityAcpVersion(value), 'verified');
  for (const value of ['1.6.0', '1.10.0', '1.10.2', '2.0.0'])
    assert.equal(classifyAntigravityAcpVersion(value), 'unverified_newer');
});

test('Antigravity SemVer respects exact prerelease thresholds and ignores build metadata', () => {
  for (const version of ['1.4.0-rc.1', '1.3.99+build', '1.6.0-01', '1.6.0-rc..1', '1.6.0+', '1.6.0+bad_', 'v2.0.0'])
    assert.equal(classifyAntigravityAcpVersion(version), 'too_old', version);
  assert.equal(classifyAntigravityAcpVersion('1.4.0+001'), 'verified');
  assert.equal(classifyAntigravityAcpVersion('1.5.27+win.42'), 'verified');
  assert.equal(isAntigravitySteeringVersion('1.5.0-beta.2'), false);
  assert.equal(isAntigravitySteeringVersion('1.5.0+build'), true);
  assert.equal(isAntigravitySteeringVersion('1.5.1-beta.2'), true);
  for (const version of ['1.6.0+build.42', '2.0.0-rc.1', '1.10.2-beta-3+win.002'])
    assert.equal(classifyAntigravityAcpVersion(version), 'unverified_newer', version);
});

for (const version of ['1.6.0', '2.0.0', '1.6.0+build.42', '2.0.0-rc.1']) test('ACP accepts newer release ' + version + ' with steering and metadata', async t => {
  const f = version === '1.6.0' ? await fixture(t, 'future-version') : await fixture(t, 'normal', {}, { ACP_VERSION: version });
  const runtime = await f.create(), events: Record<string, any>[] = [];
  assert.deepEqual(runtime.interjectionCapability, { supported: true });
  assert.equal((await runtime.prompt(input(frame => events.push(frame)))).status, 'completed');
  assert.equal(events[0].params.version, version);
  assert.equal(events[0].params.version_verified, false);
});

const toolStart = { sessionUpdate: 'tool_call', toolCallId: 'local', name: 'run_command', status: 'in_progress' };
const toolEnd = { sessionUpdate: 'tool_call_update', toolCallId: 'local', status: 'completed' };

for (const [scenario, updates] of [
  ['wait-for-policy', [toolStart, toolEnd]],
  ['future-version', [{ ...toolStart, status: 'completed' }]],
  ['foreign-mcp', [{ ...toolStart, name: 'mcp_external_exec' }, toolEnd]],
  ['rename', [toolStart, { ...toolEnd, name: 'mcp_crossnode_files_list' }]],
  ['disabled-search', [{ ...toolStart, name: 'search_web' }, toolEnd]],
  ['changed completion', [{ ...toolStart, name: 'mcp_crossnode_files_list' }, toolEnd, { ...toolEnd, name: 'run_command' }]],
  ['foreign dispatcher', [{ ...toolStart, name: 'call_mcp_tool', args: { ServerName: 'crossnode' }, rawInput: { ServerName: 'other' } }, toolEnd]],
  ['blocked subagent', [{ ...toolStart, name: 'invoke_subagent', args: { TypeName: 'image-generator' }, rawInput: { TypeName: 'explore' } }, toolEnd]],
] as const) test('newer ACP cancels a completed disallowed tool: ' + scenario, { timeout: 8000 }, async t => {
  const f = await fixture(t, scenario, bridge, { ACP_VERSION: '1.6.0', ACP_UPDATES: JSON.stringify(updates) });
  const runtime = await f.create();
  await assert.rejects(runtime.prompt(input()), cause => {
    const diagnostic = runtimeFailure(cause, { code: 'PERSISTENT_RUNTIME_FAILED', provider: 'antigravity', phase: 'running' });
    assert.equal(diagnostic.reason, 'antigravity_tool_policy_bypassed');
    assert.match(diagnostic.message, /1\.6\.0.*可能已执行/);
    assert.doesNotMatch(diagnostic.message, /未执行|未发送/);
    return code('ANTIGRAVITY_TOOL_POLICY_BYPASSED')(cause);
  });
  await runtime.close();
  assert.equal(runtime.alive, false);
  const wire = await f.wire();
  assert.deepEqual(wire.filter(row => row.method === 'session/cancel').map(row => row.params), [{ sessionId: 'isolated-native' }]);
  assert.equal(wire.filter(row => row.method === 'session/prompt').length, 1);
});

for (const [version, scenario, updates] of [
  ['1.5.4', 'verified native completion', [toolStart, toolEnd]],
  ['1.6.0', 'hook denied', [toolStart, { ...toolEnd, status: 'failed' }]],
  ['1.6.0', 'explicit error', [toolStart, { ...toolEnd, isError: true }]],
  ['2.0.0', 'owned bridge', [{ ...toolStart, name: 'mcp_crossnode_files_list' }, toolEnd]],
  ['1.6.0', 'repeated completion', [{ ...toolStart, name: 'mcp_crossnode_files_list' }, toolEnd, toolEnd]],
  ['1.6.0', 'partial dispatcher input', [{ ...toolStart, name: 'call_mcp_tool', args: { ServerName: 'crossnode' }, rawInput: { ToolName: 'files_list' } }, toolEnd]],
  ['1.6.0', 'image args with empty raw input', [{ ...toolStart, name: 'invoke_subagent', args: { TypeName: 'image-generator' }, rawInput: {} }, toolEnd]],
  ['1.6.0', 'owned dispatcher', [{ ...toolStart, name: 'call_mcp_tool', rawInput: { ServerName: 'crossnode' } }, toolEnd]],
  ['1.6.0', 'collaboration', [{ ...toolStart, name: 'update_steps' }, toolEnd]],
  ['1.6.0', 'enabled search', [{ ...toolStart, name: 'search_web' }, toolEnd]],
  ['1.6.0', 'image generator with delegation off', [{ ...toolStart, name: 'invoke_subagent', args: { TypeName: 'image-generator' } }, toolEnd]],
] as const) test('ACP keeps turn active: ' + scenario, async t => {
  const f = await fixture(t, 'normal', { ...bridge, webSearch: 'live', subagentPolicy: 'off', imageWaitTimeoutMs: 100 },
    { ACP_VERSION: version, ACP_UPDATES: JSON.stringify(updates) });
  const runtime = await f.create();
  assert.equal((await runtime.prompt(input())).status, 'completed');
  assert.equal((await f.wire()).some(row => row.method === 'session/cancel'), false);
});
const announce = (name: string) => JSON.stringify({ sessionUpdate: 'tool_call', toolCallId: 'tool-1', name, kind: 'other', status: 'in_progress', title: 'Run ' + name });
async function bridgePermission(t: TestContext, toolCall: Record<string, unknown>, announced?: string, extra: Partial<AntigravityRuntimeOptions> = bridge) {
  const f = await fixture(t, 'permission-custom', extra, { ACP_TOOLCALL: JSON.stringify(toolCall), ...(announced ? { ACP_ANNOUNCE: announce(announced) } : {}) });
  const runtime = await f.create(), events: Record<string, any>[] = [];
  await runtime.prompt(input(frame => events.push(frame)));
  return { optionId: (await f.wire()).find(frame => frame.id === 'permission-1')?.result.outcome.optionId, events };
}

test('ACP owned Crossnode bridge tools are allowed once; the bridge keeps grant authority', async t => {
  const { optionId, events } = await bridgePermission(t, { toolCallId: 'tool-1', title: 'Run mcp_crossnode_files_list', kind: 'other' }, 'mcp_crossnode_files_list');
  assert.equal(optionId, 'allow-once');
  assert.deepEqual(events.find(frame => frame.params?.event === 'native_permission_allowed')?.params, { event: 'native_permission_allowed', sessionId: 'isolated-native',
    toolCallId: 'tool-1', reason: 'CROSSNODE_BRIDGE', tool: 'mcp_crossnode_files_list', offered: ['allow_always', 'allow_once', 'reject_once'], decision: 'allow_once' });
  assert.equal(events.some(frame => frame.params?.event === 'native_permission_blocked'), false);
  assert.equal(events.find(frame => frame.params?.event === 'turn_finished')?.params.blockedTools, undefined);
});

for (const [name, toolCall, announced, extra] of [
  ['native kind', { toolCallId: 'tool-1', name: 'mcp_crossnode_files_list', kind: 'execute' }, 'mcp_crossnode_files_list', bridge],
  ['unowned server', { toolCallId: 'tool-1', name: 'mcp_other_files_list', kind: 'other' }, undefined, bridge],
  ['renamed call', { toolCallId: 'tool-1', name: 'mcp_crossnode_files_list', kind: 'other' }, 'run_command', bridge],
  ['title only', { toolCallId: 'tool-1', title: 'Run mcp_crossnode_files_list', kind: 'other' }, undefined, bridge],
  ['no owned servers', { toolCallId: 'tool-1', name: 'mcp_crossnode_files_list', kind: 'other' }, undefined, {}],
] as const) test('ACP bridge allowance cannot be borrowed: ' + name, async t => {
  const { optionId, events } = await bridgePermission(t, toolCall, announced, extra);
  assert.equal(optionId, 'deny-once');
  assert.equal(events.find(frame => frame.params?.event === 'native_permission_blocked')?.params.reason, 'CROSSNODE_ONLY');
});

test('ACP rejected client methods are recorded', async t => {
  const f = await fixture(t, 'unsupported'), runtime = await f.create(), events: Record<string, any>[] = [];
  await runtime.prompt(input(frame => events.push(frame)));
  assert.equal(events.find(frame => frame.params?.event === 'native_client_method_rejected')?.params.method, 'fs/write_text_file');
  assert.equal(events.find(frame => frame.params?.event === 'turn_finished')?.params.blockedTools, undefined);
});

test('ACP cannot silently apply approval rewritten input', async t => {
  const f = await fixture(t, 'permission-update'), runtime = await f.create();
  await runtime.prompt({ ...input(), nativeApproval: async () => ({ behavior: 'allow', updatedInput: { path: 'different' } }) });
  assert.equal((await f.wire()).find(frame => frame.id === 'permission-1')?.result.outcome.optionId, 'deny-once');
});

test('ACP broker input cannot authorize a native tool in bridge-only mode', async t => {
  const f = await fixture(t, 'permission'), runtime = await f.create();
  await runtime.prompt({ ...input(), nativeApproval: async request => ({ behavior: 'allow', updatedInput: structuredClone(request.input) }) });
  assert.equal((await f.wire()).find(frame => frame.id === 'permission-1')?.result.outcome.optionId, 'deny-once');
});

test('ACP deny with no deny-once option cancels rather than choosing allow-always', async t => {
  const f = await fixture(t, 'permission-no-reject'), runtime = await f.create();
  await runtime.prompt({ ...input(), nativeApproval: async () => ({ behavior: 'deny', message: 'no' }) });
  assert.equal((await f.wire()).find(frame => frame.id === 'permission-1')?.result.outcome.outcome, 'cancelled');
});

test('ACP native denial plus cancellation confirms exact prompt RPC without broker authorization', async t => {
  const f = await fixture(t, 'permission-wait'), runtime = await f.create();
  let called = false;
  const turn = runtime.prompt({ ...input(), nativeApproval: async () => { called = true; return { behavior: 'allow' }; } });
  await until(async () => (await f.wire()).some(frame => frame.id === 'permission-1'));
  const stopped = await runtime.interruptCurrent(), result = await turn;
  assert.equal(called, false);
  assert.equal(stopped.status, 'stopped'); assert.equal(result.status, 'cancelled');
  assert.deepEqual(result.interrupt_receipt?.cancelled_message_ids, stopped.cancelledMessageIds);
  const wire = await f.wire(), prompt = wire.find(frame => frame.method === 'session/prompt');
  assert.equal(result.interrupt_receipt?.native_input_id, 'agy-prompt:' + prompt?.id);
  const answers = wire.filter(frame => frame.id === 'permission-1');
  assert.equal(answers.length, 1); assert.equal(answers[0].result.outcome.optionId, 'deny-once');
});

test('ACP cancelled output retains same process/context for next prompt', async t => {
  const f = await fixture(t, 'waiting'), runtime = await f.create();
  const turn = runtime.prompt(input());
  await until(async () => (await f.wire()).some(frame => frame.method === 'session/prompt'));
  assert.equal((await runtime.interruptCurrent()).status, 'stopped');
  assert.equal((await turn).reusable, true);
  assert.equal((await runtime.prompt(input())).status, 'completed');
  assert.equal((await f.wire()).filter(frame => frame.method === 'session/new').length, 1);
});

test('ACP cancel notification alone is unconfirmed; aborted prompt becomes unusable', async t => {
  const f = await fixture(t, 'no-cancel-ack'), runtime = await f.create(), abort = new AbortController();
  const turn = runtime.prompt({ ...input(), signal: abort.signal });
  void turn.catch(() => {});
  await until(async () => (await f.wire()).some(frame => frame.method === 'session/prompt'));
  assert.equal((await runtime.interruptCurrent()).status, 'unconfirmed');
  abort.abort(); await assert.rejects(turn, code('NATIVE_CANCEL_UNCONFIRMED'));
  assert.equal(runtime.alive, false);
  assert.equal((await f.wire()).filter(frame => frame.method === 'session/prompt').length, 1);
});

test('ACP input images are integrity checked and mapped to native content', async t => {
  const f = await fixture(t), runtime = await f.create(), bytes = Buffer.from('synthetic-image-envelope');
  const image = { mime_type: 'image/png' as const, image_base64: bytes.toString('base64'), bytes: bytes.length,
    sha256: 'sha256:' + createHash('sha256').update(bytes).digest('hex') };
  await runtime.prompt({ ...input(), images: [image] });
  assert.deepEqual((await f.wire()).find(frame => frame.method === 'session/prompt')?.params.prompt[1], { type: 'image', mimeType: 'image/png', data: image.image_base64 });
  await assert.rejects(runtime.prompt({ ...input(), images: [{ ...image, sha256: 'sha256:' + '0'.repeat(64) }] }), code('INVALID_CONFIG'));
  assert.equal((await f.wire()).filter(frame => frame.method === 'session/prompt').length, 1);
});

test('ACP no image capability fails before prompt submission', async t => {
  const f = await fixture(t, 'no-image'), runtime = await f.create();
  await assert.rejects(runtime.prompt({ ...input(), images: [{ mime_type: 'image/png', image_base64: 'YQ==', bytes: 1, sha256: 'sha256:' + '0'.repeat(64) }] }), code('IMAGE_INPUT_UNSUPPORTED'));
  assert.equal((await f.wire()).filter(frame => frame.method === 'session/prompt').length, 0);
});

test('ACP unsupported client filesystem method never executes native writes', async t => {
  const f = await fixture(t, 'unsupported'), runtime = await f.create(); await runtime.prompt(input());
  assert.equal((await f.wire()).find(frame => frame.id === 'client-1')?.error.code, -32601);
});

for (const [scenario, wanted] of [['foreign', 'NATIVE_SESSION_MISMATCH'], ['malformed', 'ACP_PROTOCOL_ERROR'], ['overflow', 'ACP_FRAME_LIMIT'], ['exit', 'RUNTIME_TRANSPORT_LOST']] as const)
  test('ACP ambiguous transport is terminal and never retries: ' + scenario, async t => {
    const f = await fixture(t, scenario, { maxFrameBytes: scenario === 'overflow' ? 512 : 1024 * 1024 }), runtime = await f.create();
    await assert.rejects(runtime.prompt(input()), code(wanted));
    assert.equal((await f.wire()).filter(frame => frame.method === 'session/prompt').length, 1);
    assert.equal(runtime.alive, false);
  });

for (const scenario of ['select-only', 'select-both']) test('ACP grouped models and mode selector: ' + scenario, async t => {
  const f = await fixture(t, scenario, { model: 'model-b', reasoningEffort: 'xhigh' }, { ACP_VERSION: '2.0.0-rc.1' });
  const runtime = await f.create();
  assert.equal(runtime.capabilities.plan, true);
  assert.equal(await runtime.configureTurn({ model: 'family' }, input().signal), false);
  assert.equal((await runtime.prompt({ ...input(), mode: 'plan' })).status, 'completed');
  assert.equal((await runtime.prompt(input())).status, 'completed');
  const wire = await f.wire();
  assert.equal(wire.some(frame => frame.method === 'session/set_mode'), false);
  assert.deepEqual(wire.filter(frame => frame.method === 'session/set_config_option')
    .map(frame => [frame.params.configId, frame.params.value]),
    [['model', 'model-b'], ['thought_level', 'xhigh'], ['agent-mode', 'plan'], ['agent-mode', 'default']]);
});

test('ACP verified release keeps the existing modes control when both are advertised', async t => {
  const f = await fixture(t, 'select-both');
  const runtime = await f.create();
  await runtime.prompt({ ...input(), mode: 'plan' });
  assert.equal((await f.wire()).find(frame => frame.method === 'session/set_mode')?.params.modeId, 'plan');
});

for (const scenario of ['select-default', 'select-missing', 'select-ignored'])
  test('ACP does not submit an unadvertised or unconfirmed mode: ' + scenario, async t => {
    const f = await fixture(t, scenario, {}, { ACP_VERSION: '1.6.0' });
    const runtime = await f.create();
    assert.equal(runtime.capabilities.plan, scenario === 'select-ignored');
    await assert.rejects(runtime.prompt({ ...input(), mode: 'plan' }), code('SESSION_CONTROL_UNSUPPORTED'));
    assert.equal((await f.wire()).some(frame => frame.method === 'session/prompt'), false);
    if (scenario === 'select-default') assert.equal((await runtime.prompt(input())).status, 'completed');
  });

test('ACP config selection uses advertised IDs and plan uses native mode', async t => {
  const f = await fixture(t), runtime = await f.create();
  assert.equal(await runtime.configureTurn({ model: 'unknown' }, new AbortController().signal), false);
  assert.equal(await runtime.configureTurn({ model: 'model-b', reasoningEffort: 'high' }, new AbortController().signal), true);
  // xhigh exists only for model-b: it is validated after the model switch.
  assert.equal(await runtime.configureTurn({ model: 'model-a' }, new AbortController().signal), true);
  assert.equal(await runtime.configureTurn({ model: 'model-b', reasoningEffort: 'xhigh' }, new AbortController().signal), true);
  const sets = (await f.wire()).filter(frame => frame.method === 'session/set_config_option').map(frame => frame.params.value);
  assert.deepEqual(sets.slice(-2), ['model-b', 'xhigh']);
  assert.equal(await runtime.configureTurn({ model: 'model-a', reasoningEffort: 'xhigh' }, new AbortController().signal), false);
  await runtime.prompt({ ...input(), mode: 'plan' });
  assert.equal((await f.wire()).find(frame => frame.method === 'session/set_mode')?.params.modeId, 'plan');
  await runtime.prompt({ ...input(), nativeControls: { permission_mode: 'read_only' } });
  assert.equal((await f.wire()).filter(frame => frame.method === 'session/set_mode').at(-1)?.params.modeId, 'default');
  await runtime.prompt({ ...input(), nativeControls: { permission_mode: 'plan' } });
  assert.equal((await f.wire()).filter(frame => frame.method === 'session/set_mode').at(-1)?.params.modeId, 'plan');
  await runtime.prompt({ ...input(), nativeControls: { permission_mode: 'full_access' } });
  assert.equal((await f.wire()).filter(frame => frame.method === 'session/set_mode').at(-1)?.params.modeId, 'default');
  await assert.rejects(runtime.prompt({ ...input(), nativeControls: { permission_mode: 'auto' } }), code('SESSION_CONTROL_UNSUPPORTED'));
  await assert.rejects(runtime.prompt({ ...input(), nativeControls: { permission_mode: 'accept-edits' } }), code('SESSION_CONTROL_UNSUPPORTED'));
});

test('only image-generator file names are native brain output', () => {
  const now = 1796377355848;
  assert.equal(isAntigravityGeneratedImageName('seaside_train_character_3x4_outpaint_1796377355848.jpg', now + 2), true);
  assert.equal(isAntigravityGeneratedImageName('media_1796377355848_a1f1107b.png', now), true);
  assert.equal(isAntigravityGeneratedImageName('train_girl_5x7_4k_preview.jpg', now), false, 'parent-agent preview');
  assert.equal(isAntigravityGeneratedImageName('qr_me8_2_hysteria2.png', now), false);
  assert.equal(isAntigravityGeneratedImageName('copy_1000000000000.png', now), false, 'timestamp far from save time');
  assert.equal(isAntigravityGeneratedImageName('notes_1796377355848.md', now), false);
});

test('agy image-generator subagent and generate_image calls are recognised from ACP tool updates', () => {
  assert.equal(isAntigravityImageGeneration({ sessionUpdate: 'tool_call', name: 'invoke_subagent', args: { TypeName: 'image-generator' } }), true);
  assert.equal(isAntigravityImageGeneration({ sessionUpdate: 'tool_call_update', name: 'invoke_subagent', rawInput: { TypeName: 'image-generator' } }), true);
  assert.equal(isAntigravityImageGeneration({ sessionUpdate: 'tool_call', name: 'generate_image' }), true);
  assert.equal(isAntigravityImageGeneration({ sessionUpdate: 'tool_call', name: 'invoke_subagent', args: { TypeName: 'browser' } }), false);
  assert.equal(isAntigravityImageGeneration({ sessionUpdate: 'agent_message_chunk', name: 'generate_image' }), false);
});

const imageFixture = async (t: TestContext, scenario: string) => {
  const f = await fixture(t, scenario, {}, { ACP_PNG: testPng().toString('base64') });
  const brain = path.join(f.directory, '.gemini', 'crossnode', 'brain', 'isolated-native');
  f.options.env = { ...f.options.env, ACP_BRAIN: brain };
  return { f, brain };
};
const images = (events: Record<string, any>[]) => events.filter(frame => frame.method === 'crossnode/imageOutput').map(frame => outputImageEventSchema.parse(frame.params));

test('ACP native image generation surfaces saved brain images once, before turn_finished', async t => {
  const { f, brain } = await imageFixture(t, 'image-gen');
  await fs.mkdir(brain, { recursive: true });
  await fs.writeFile(path.join(brain, 'history.png'), testPng());
  const runtime = await f.create(), first: Record<string, any>[] = [];
  await runtime.prompt(input(frame => first.push(frame)));
  const done = images(first).filter(image => image.status === 'completed');
  assert.equal(done.length, 1, 'only the new image-generator file, not history, uploads, agent-written previews or other files');
  assert.deepEqual(await fs.readFile(path.join(f.directory, done[0].source!.filename)), testPng());
  assert.equal(done[0].source!.sha256, 'sha256:' + createHash('sha256').update(testPng()).digest('hex'));
  const finished = first.findIndex(frame => frame.params?.event === 'turn_finished');
  assert.ok(first.findIndex(frame => frame.method === 'crossnode/imageOutput' && frame.params.status === 'completed') < finished);
  // The subagent may finish after its turn: a later turn reports only the newer file.
  const second: Record<string, any>[] = [];
  await runtime.prompt(input(frame => second.push(frame)));
  const later = images(second).filter(image => image.status === 'completed');
  assert.equal(later.length, 1);
  assert.notEqual(later[0].id, done[0].id);
});

test('ACP keeps the turn open until an asynchronous image-generator subagent saves its file', async t => {
  const { f } = await imageFixture(t, 'image-async');
  const runtime = await f.create(), events: Record<string, any>[] = [];
  const result = await runtime.prompt(input(frame => events.push(frame)));
  assert.equal(result.status, 'completed'); assert.equal(result.reusable, true);
  const output = images(events);
  assert.deepEqual(output.map(image => [image.id, image.status]), [['antigravity:call-async', 'generating'], ['antigravity:call-async', 'completed']]);
  assert.deepEqual(await fs.readFile(path.join(f.directory, output[1].source!.filename)), testPng());
  const at = (match: (frame: Record<string, any>) => boolean) => events.findIndex(match);
  assert.ok(at(frame => frame.params?.event === 'awaiting_generated_images') > 0);
  assert.ok(at(frame => frame.params?.status === 'completed') < at(frame => frame.params?.event === 'turn_finished'));
});

test('ACP image wait is stoppable without native cancel and bounded by its timeout', async t => {
  const stopping = await imageFixture(t, 'image-never');
  const runtime = await stopping.f.create(), events: Record<string, any>[] = [];
  const turn = runtime.prompt(input(frame => events.push(frame)));
  await until(async () => events.some(frame => frame.params?.event === 'awaiting_generated_images'));
  assert.deepEqual(await runtime.interruptCurrent(), { status: 'stopped', reusable: true, sessionId: 'isolated-native', cancelledMessageIds: [] });
  assert.equal((await turn).status, 'completed');
  assert.equal((await stopping.f.wire()).filter(frame => frame.method === 'session/cancel').length, 0);
  assert.equal(images(events).at(-1)?.status, 'unavailable');
  const stoppedSubagent = events.filter(frame => frame.method === 'crossnode/subagent' && frame.params?.native_id === 'call-async').at(-1);
  assert.equal(stoppedSubagent?.params?.status, 'unknown', 'Stopping image wait without native cancel must report unknown, never completed or cancelled');
  assert.equal(stoppedSubagent?.params?.observation_reason, 'IMAGE_WAIT_STOPPED');
  assert.equal(runtime.alive, true);
  const bounded = await imageFixture(t, 'image-never');
  bounded.f.options.imageWaitTimeoutMs = 50;
  const second = await bounded.f.create(), later: Record<string, any>[] = [];
  assert.equal((await second.prompt(input(frame => later.push(frame)))).status, 'completed');
  assert.equal(images(later).at(-1)?.status, 'unavailable');
  const timedOutSubagent = later.filter(frame => frame.method === 'crossnode/subagent' && frame.params?.native_id === 'call-async').at(-1);
  assert.equal(timedOutSubagent?.params?.status, 'unknown', 'Timed-out image generation must report unknown, never false completed');
  assert.equal(timedOutSubagent?.params?.observation_reason, 'IMAGE_WAIT_TIMEOUT');
});

test('ACP brain images are not reported without native image generation', async t => {
  const { f } = await imageFixture(t, 'image-quiet');
  const runtime = await f.create(), events: Record<string, any>[] = [];
  await runtime.prompt(input(frame => events.push(frame)));
  assert.deepEqual(images(events), []);
});

test('ACP duplicate concurrent prompts are rejected before a second input', async t => {
  const f = await fixture(t, 'waiting'), runtime = await f.create(), turn = runtime.prompt(input());
  await assert.rejects(runtime.prompt(input()), code('CONVERSATION_BUSY'));
  await runtime.interruptCurrent(); await turn;
});

test('ACP policy ignores object key order but preserves foreign files and array semantics', async t => {
  const f = await fixture(t);
  const { settingsFile } = await prepareAntigravityCrossnodePolicy(f.options);
  const saved = JSON.parse(await fs.readFile(settingsFile, 'utf8'));
  const reordered = Object.fromEntries(Object.entries(saved).reverse());
  const raw = JSON.stringify(reordered);
  await fs.writeFile(settingsFile, raw);
  await prepareAntigravityCrossnodePolicy(f.options);
  assert.equal(await fs.readFile(settingsFile, 'utf8'), raw);
  const previous = {
    permissions: { deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)'] },
    allowNonWorkspaceAccess: false,
    toolPermission: 'always-proceed',
  };
  await fs.writeFile(settingsFile, JSON.stringify({ ...previous, toolPermission: 'strict' }));
  await prepareAntigravityCrossnodePolicy(f.options);
  assert.deepEqual(JSON.parse(await fs.readFile(settingsFile, 'utf8')), saved);
  for (const foreign of [
    { ...previous, allowNonWorkspaceAccess: true },
    { ...reordered, allowNonWorkspaceAccess: false },
    { ...reordered, toolPermission: 'strict' },
    { ...reordered, extra: true },
    { ...reordered, permissions: { deny: [...saved.permissions.deny].reverse() } },
  ]) {
    const content = JSON.stringify(foreign);
    await fs.writeFile(settingsFile, content);
    await assert.rejects(prepareAntigravityCrossnodePolicy(f.options), code('ANTIGRAVITY_POLICY_CONFLICT'));
    assert.equal(await fs.readFile(settingsFile, 'utf8'), content);
  }
});

test('ACP owned app policy migrates legacy Crossnode policies, installs fail-closed hook, and rejects foreign settings', async t => {
  const f = await fixture(t), prepared = await prepareAntigravityCrossnodePolicy(f.options);
  assert.equal(path.basename(path.dirname(prepared.settingsFile)), 'crossnode');
  const saved = JSON.parse(await fs.readFile(prepared.settingsFile, 'utf8'));
  assert.equal(saved.toolPermission, 'always-proceed');
  assert.equal(saved.allowNonWorkspaceAccess, true);
  assert.deepEqual(saved.permissions.deny, ['write_file(*)', 'command(*)', 'unsandboxed(*)']);
  // Generation 1 legacy Crossnode strict settings migrate cleanly without manual intervention.
  await fs.writeFile(prepared.settingsFile, JSON.stringify({
    toolPermission: 'strict',
    allowNonWorkspaceAccess: false,
    permissions: { deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)'] },
  }, null, 2) + '\n');
  await prepareAntigravityCrossnodePolicy(f.options);
  assert.equal(JSON.parse(await fs.readFile(prepared.settingsFile, 'utf8')).allowNonWorkspaceAccess, true);
  // Generation 2 legacy Crossnode always-proceed + allowNonWorkspaceAccess:false settings also migrate cleanly.
  await fs.writeFile(prepared.settingsFile, JSON.stringify({
    toolPermission: 'always-proceed',
    allowNonWorkspaceAccess: false,
    permissions: { deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)'] },
  }, null, 2) + '\n');
  await prepareAntigravityCrossnodePolicy(f.options);
  const migratedGen2 = JSON.parse(await fs.readFile(prepared.settingsFile, 'utf8'));
  assert.equal(migratedGen2.allowNonWorkspaceAccess, true);
  assert.ok(!migratedGen2.permissions.deny.includes('read_file(*)'));
  // Foreign or user-modified settings still fail closed with ANTIGRAVITY_POLICY_CONFLICT.
  await fs.writeFile(prepared.settingsFile, '{"toolPermission":"always-proceed"}');
  await assert.rejects(f.create(), code('ANTIGRAVITY_POLICY_CONFLICT'));
  assert.equal(await fs.readFile(prepared.settingsFile, 'utf8'), '{"toolPermission":"always-proceed"}');
});

test('ACP MCP config converts stdio env without leaking or altering values', async t => {
  const f = await fixture(t), config = path.join(f.directory, 'mcp.json');
  await fs.writeFile(config, JSON.stringify({ mcpServers: {
    crossnode: { command: process.execPath, args: ['owned-bridge'], env: { CROSSNODE_BRIDGE_CONFIG: 'owned-path' } },
    plain: { command: process.execPath, args: ['plain-bridge'], env: { FOO: 'bar' } },
  } }));
  const runtime = await createAntigravityRuntime({ ...f.options, mcpConfig: config });
  try { await runtime.prompt(input()); assert.deepEqual((await f.wire()).find(frame => frame.method === 'session/new')?.params.mcpServers, [
    { name: 'crossnode', command: process.execPath, args: ['owned-bridge'], env: [
      { name: 'CROSSNODE_BRIDGE_CONFIG', value: 'owned-path' },
      { name: 'CROSSNODE_MCP_ANTIGRAVITY_ALWAYS_LOAD', value: '1' },
      { name: 'CROSSNODE_AGY_STAGED_MEDIA_DIR', value: path.join(f.directory, '.cns-agy-home', 'staged-media') },
    ] },
    { name: 'plain', command: process.execPath, args: ['plain-bridge'], env: [{ name: 'FOO', value: 'bar' }] },
  ]); }
  finally { await runtime.close(); }
});

test('ACP child HOME and application data stay in its owned runtime without changing the source environment', async t => {
  const f = await fixture(t), source = { HOME: 'original-home', USERPROFILE: 'original-profile', APPDATA: 'original-app', LOCALAPPDATA: 'original-local', PATH: process.env.PATH, AGY_CLI_DISABLE_AUTO_UPDATE: 'false' };
  const saved = structuredClone(source), child = await prepareAntigravityChildEnvironment(f.directory, source);
  assert.deepEqual(source, saved);
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'] as const) {
    assert.ok(child[key].startsWith(path.join(f.directory, '.cns-agy-home') + path.sep));
    assert.ok((await fs.lstat(child[key])).isDirectory());
  }
  assert.equal(child.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.equal(child.PATH, source.PATH);
});

test('ACP ask_question bridges to Crossnode nativeUserInput card, suppresses duplicate fallback list, and resumes seamlessly', async t => {
  const f = await fixture(t, 'ask-question');
  const runtime = await f.create();
  const events: Record<string, any>[] = [];
  const requests: any[] = [];
  const result = await runtime.prompt({
    ...input(frame => events.push(frame)),
    nativeUserInput: async (req) => {
      requests.push(req);
      return [{ id: req.questions[0].id, selected: ['(Recommended) A. Quality'] }];
    },
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.reusable, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].tool_name, 'ask_question');
  assert.equal(requests[0].request_id, 'isolated-native:call-ask-1');
  assert.deepEqual(requests[0].questions, [{
    id: '0',
    question: 'Next direction?',
    header: undefined,
    detail: undefined,
    options: [{ label: '(Recommended) A. Quality' }, { label: 'B. Native helper' }],
    multi_select: false,
    allow_custom: true,
    secret: false,
  }]);
  const text = events
    .filter(frame => frame.method === 'session/update' && frame.params?.update?.sessionUpdate === 'agent_message_chunk')
    .map(frame => frame.params.update.content.text)
    .join('');
  assert.equal(text, 'Please pick a direction:Proceeding with: (Recommended) A. Quality');
  assert.ok(!text.includes('- [1]'), 'redundant ACP fallback list is suppressed when card handles ask_question');
  const prompts = (await f.wire()).filter(frame => frame.method === 'session/prompt');
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].params.prompt[0].text, '(Recommended) A. Quality');
  // buildSteps must not turn ask_question into an opaque "other action" step.
  const steps = buildSteps('antigravity', events.map((native, index) => ({
    sequence: index + 1,
    kind: 'native.event',
    payload: { native },
  })), true);
  assert.deepEqual(steps, []);
});

test('ACP ask_question supports multi-question/multi-select answers, card cancel, turn interrupt, and no-handler fallback', async t => {
  // Multi-question + multi-select formatting
  const multi = await fixture(t, 'ask-question-multi');
  const rMulti = await multi.create();
  const multiResult = await rMulti.prompt({
    ...input(),
    nativeUserInput: async (req) => {
      assert.equal(req.questions.length, 2);
      assert.equal(req.questions[0].multi_select, true);
      assert.equal(req.questions[1].multi_select, false);
      return [
        { id: '0', selected: ['(Recommended) A. Tests', 'B. Syshelper'] },
        { id: '1', selected: [], custom: 'After lunch' },
      ];
    },
  });
  assert.equal(multiResult.status, 'completed');
  const multiPrompts = (await multi.wire()).filter(frame => frame.method === 'session/prompt');
  assert.equal(
    multiPrompts[1].params.prompt[0].text,
    '1. Which tracks?\nAnswer: (Recommended) A. Tests, B. Syshelper\n\n2. Ship today?\nAnswer: After lunch',
  );

  // Explicit card cancellation ends the turn cleanly while keeping the runtime reusable.
  const cancelledCard = await fixture(t, 'ask-question');
  const rCancelCard = await cancelledCard.create();
  const cancelRes = await rCancelCard.prompt({
    ...input(),
    nativeUserInput: async () => { throw Object.assign(new Error('Cancelled'), { code: 'CANCELLED' }); },
  });
  assert.equal(cancelRes.status, 'completed');
  assert.equal(cancelRes.reusable, true);
  assert.equal(rCancelCard.alive, true);

  // Interrupting the turn while the question card is open stops immediately without session/cancel.
  const interrupting = await fixture(t, 'ask-question');
  const rInterrupt = await interrupting.create();
  let enteredCard!: () => void;
  const cardOpen = new Promise<void>(resolve => { enteredCard = resolve; });
  const pendingTurn = rInterrupt.prompt({
    ...input(),
    nativeUserInput: async (_req, signal) => {
      enteredCard();
      return await new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { code: 'CANCELLED' })), { once: true });
      });
    },
  });
  await cardOpen;
  const stopReceipt = await rInterrupt.interruptCurrent();
  assert.equal(stopReceipt.status, 'stopped');
  assert.equal(stopReceipt.reusable, true);
  assert.equal((await pendingTurn).status, 'cancelled');
  assert.equal((await interrupting.wire()).filter(frame => frame.method === 'session/cancel').length, 0);

  // Without a nativeUserInput handler, ACP fallback text remains intact.
  const fallback = await fixture(t, 'ask-question');
  const rFallback = await fallback.create();
  const fallbackEvents: Record<string, any>[] = [];
  await rFallback.prompt(input(frame => fallbackEvents.push(frame)));
  const fallbackText = fallbackEvents
    .filter(frame => frame.method === 'session/update' && frame.params?.update?.sessionUpdate === 'agent_message_chunk')
    .map(frame => frame.params.update.content.text)
    .join('');
  assert.match(fallbackText, /- \[1\] \(Recommended\) A\. Quality/);

  // Unit check for normalizeNativeQuestions + formatAntigravityAnswers.
  const normalized = normalizeNativeQuestions('antigravity', [{ question: 'Pick one?', options: ['A', 'B'], is_multi_select: false }]);
  assert.equal(formatAntigravityAnswers(normalized, [{ id: '0', selected: ['B'] }]), 'B');
});

test('ACP cancelled prompt with usage still reports calibrated speed and token usage', async t => {
  const updates: Record<string, any>[] = [];
  const f = await fixture(t, 'cancel-usage', { dashboard: update => updates.push(update) }), runtime = await f.create();
  const result = await runtime.prompt(input());
  assert.equal(result.status, 'cancelled');
  const last = updates.filter(row => row.speed).at(-1);
  assert.equal(last?.speed?.phase, 'idle');
  assert.equal(last?.speed?.quality, 'estimated');
  assert.equal(last?.speed?.output_tokens, 120);
  assert.ok(last?.speed?.tokens_per_second > 0);
  assert.equal(last?.usage?.entries?.[0]?.output_tokens, 120);
});

test('degraded ACP session/new from network EOF reports NETWORK_UNREACHABLE instead of SESSION_CONTROL_UNSUPPORTED', async t => {
  const f1 = await fixture(t, 'degraded-network', { reasoningEffort: 'xhigh' });
  const logDir1 = path.join(f1.directory, '.gemini', 'crossnode', 'log');
  f1.options.env = { ...f1.options.env, ACP_LOG_DIR: logDir1 };
  let caught: unknown;
  await assert.rejects(f1.create(), (cause: unknown) => {
    caught = cause;
    return code('NETWORK_UNREACHABLE')(cause);
  });
  const diagnostic = runtimeFailure(caught, {
    code: 'PERSISTENT_RUNTIME_FAILED',
    provider: 'antigravity',
    phase: 'initializing_agent',
  });
  assert.equal(diagnostic.underlying_code, 'NETWORK_UNREACHABLE');
  assert.equal(diagnostic.reason, 'network_unreachable');
  assert.match(diagnostic.message, /网络或代理/);

  const f2 = await fixture(t, 'degraded-network');
  const logDir2 = path.join(f2.directory, '.gemini', 'crossnode', 'log');
  f2.options.env = { ...f2.options.env, ACP_LOG_DIR: logDir2 };
  await assert.rejects(f2.create(), code('NETWORK_UNREACHABLE'));
});

test('degraded ACP session flushes buffered glog on close before classifying NETWORK_UNREACHABLE or ANTIGRAVITY_MODELS_UNAVAILABLE', async t => {
  // Simulates agy Go glog buffering: log file is only written once stdin closes.
  const f1 = await fixture(t, 'degraded-network-buffered', { resume: 'isolated-native', reasoningEffort: 'xhigh' });
  const logDir1 = path.join(f1.directory, '.gemini', 'crossnode', 'log');
  f1.options.env = { ...f1.options.env, ACP_LOG_DIR: logDir1 };
  await assert.rejects(f1.create(), code('NETWORK_UNREACHABLE'));

  const f2 = await fixture(t, 'degraded-network-buffered');
  const logDir2 = path.join(f2.directory, '.gemini', 'crossnode', 'log');
  f2.options.env = { ...f2.options.env, ACP_LOG_DIR: logDir2 };
  await assert.rejects(f2.create(), code('NETWORK_UNREACHABLE'));

  // Degraded mode-only session without recognizable network/auth log lines never misreports SESSION_CONTROL_UNSUPPORTED.
  const f3 = await fixture(t, 'degraded-unknown', { reasoningEffort: 'xhigh' });
  let caught: unknown;
  await assert.rejects(f3.create(), (cause: unknown) => {
    caught = cause;
    return code('ANTIGRAVITY_MODELS_UNAVAILABLE')(cause);
  });
  const diagnostic = runtimeFailure(caught, {
    code: 'PERSISTENT_RUNTIME_FAILED',
    provider: 'antigravity',
    phase: 'restoring_session',
  });
  assert.equal(diagnostic.underlying_code, 'ANTIGRAVITY_MODELS_UNAVAILABLE');
  assert.equal(diagnostic.reason, 'antigravity_models_unavailable');
  assert.match(diagnostic.message, /未加载到可用模型/);
});

test('ACP 1.5.x supports native mid-turn steering, chained steers, idempotency, and input anchor projection', async t => {
  assert.equal(providerCapabilities('antigravity').native_interjection, true);

  // ACP 1.4.x does not advertise steering.
  const legacy = await fixture(t, 'legacy-version');
  const legacyRuntime = await legacy.create();
  assert.deepEqual(legacyRuntime.interjectionCapability, { supported: false, reason: 'NATIVE_STEERING_UNSUPPORTED' });

  // Single steer yields superseded prompt and finishes on the steering prompt.
  const f = await fixture(t, 'steer');
  const runtime = await f.create();
  assert.deepEqual(runtime.interjectionCapability, { supported: true });
  const events: Record<string, any>[] = [];
  const turn = runtime.prompt(input(frame => events.push(frame)));
  await until(async () => events.some(frame => frame.method === 'session/update'));

  const signal = new AbortController().signal;
  const accepted = await runtime.interject({ id: 'ij-1', text: 'focus on subagent close state', signal });
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.delivery, 'current_turn');
  assert.match(accepted.native_message_id ?? '', /^agy-prompt:\d+$/);

  // Idempotency: identical id + text returns the same receipt; different text conflicts.
  assert.deepEqual(await runtime.interject({ id: 'ij-1', text: 'focus on subagent close state', signal }), accepted);
  assert.deepEqual(await runtime.interject({ id: 'ij-1', text: 'different text', signal }), {
    status: 'rejected',
    delivery: 'current_turn',
    reason: 'IDEMPOTENCY_CONFLICT',
  });
  // Blocked slash commands are rejected before hitting ACP.
  assert.deepEqual(await runtime.interject({ id: 'ij-slash', text: '/fork', signal }), {
    status: 'rejected',
    delivery: 'current_turn',
    reason: 'INVALID_INPUT',
  });

  const finished = await turn;
  assert.deepEqual(finished, { status: 'completed', sessionId: 'isolated-native', reusable: true });
  const promptFrames = (await f.wire()).filter(frame => frame.method === 'session/prompt');
  assert.equal(promptFrames.length, 2);
  assert.equal(promptFrames[1].params.prompt[0].text, 'focus on subagent close state');

  // Verify assistant-output projects the interjection_accepted anchor cleanly.
  let output: unknown;
  let seq = 0;
  for (const frame of events) {
    const kind = frame.method === 'crossnode/antigravity' && frame.params?.event === 'turn_finished'
      ? 'turn.finished'
      : frame.method === 'session/update' && frame.params?.update?.sessionUpdate === 'agent_message_chunk'
        ? 'message.delta'
        : 'native.event';
    output = projectAssistantOutput('antigravity', output, {
      event_seq: ++seq,
      kind,
      ...(kind === 'message.delta' ? { text: frame.params.update.content.text } : {}),
      ...(kind === 'turn.finished' ? { status: frame.params.status } : {}),
      native: frame,
    });
  }
  const projected = output as { input_anchors?: Array<{ id: string; offset: number }>; messages: Array<{ text: string }> };
  assert.equal(projected.input_anchors?.[0]?.id, accepted.native_message_id);
  assert.equal(projected.input_anchors?.[0]?.offset, 'working...'.length);
  assert.match(projected.messages.map(m => m.text).join(''), /working\.\.\. steered:focus on subagent close state/);

  // Chained steers: prompt -> steer 1 -> steer 2 -> end_turn.
  const chain = await fixture(t, 'steer-chain');
  const chainRuntime = await chain.create();
  const chainEvents: Record<string, any>[] = [];
  const chainTurn = chainRuntime.prompt(input(frame => chainEvents.push(frame)));
  await until(async () => chainEvents.some(frame => frame.method === 'session/update'));
  const first = await chainRuntime.interject({ id: 'c-1', text: 'alpha', signal });
  const second = await chainRuntime.interject({ id: 'c-2', text: 'beta', signal });
  assert.equal(first.status, 'accepted');
  assert.equal(second.status, 'accepted');
  assert.notEqual(first.native_message_id, second.native_message_id);
  assert.deepEqual(await chainTurn, { status: 'completed', sessionId: 'isolated-native', reusable: true });
  const chainText = chainEvents
    .filter(frame => frame.method === 'session/update' && frame.params?.update?.sessionUpdate === 'agent_message_chunk')
    .map(frame => frame.params.update.content.text)
    .join('');
  assert.equal(chainText, 'working... steered-1:alpha steered:beta');
});

test('ACP steering handles cancel after steer, RPC rejections without breaking the turn, and unconfirmed timeout', async t => {
  const signal = new AbortController().signal;

  // Steer + interruptCurrent cancels the active steering prompt and preserves original native_input_id.
  const cancelFix = await fixture(t, 'steer-cancel');
  const cancelRuntime = await cancelFix.create();
  const cancelEvents: Record<string, any>[] = [];
  const cancelTurn = cancelRuntime.prompt(input(frame => cancelEvents.push(frame)));
  await until(async () => cancelEvents.some(frame => frame.method === 'session/update'));
  const steered = await cancelRuntime.interject({ id: 'sc-1', text: 'redirect', signal });
  assert.equal(steered.status, 'accepted');
  const originalNativeId = cancelEvents.find(frame => frame.params?.event === 'turn_started')?.params.nativeInputId;
  const stopped = await cancelRuntime.interruptCurrent();
  const turnResult = await cancelTurn;
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.reusable, true);
  assert.deepEqual(stopped.cancelledMessageIds, [originalNativeId, steered.native_message_id]);
  assert.equal(turnResult.status, 'cancelled');
  assert.equal(turnResult.reusable, true);
  assert.equal(turnResult.interrupt_receipt?.native_input_id, originalNativeId);
  assert.deepEqual(turnResult.interrupt_receipt?.cancelled_message_ids, [originalNativeId, steered.native_message_id]);

  // -32601 flips interjectionCapability to unsupported without breaking the active turn.
  for (const version of ['1.5.4', '1.6.0']) {
    const unsupFix = await fixture(t, 'steer-rpc-unsupported', {}, { ACP_VERSION: version });
    const unsupRuntime = await unsupFix.create();
    const unsupEvents: Record<string, any>[] = [];
    const unsupTurn = unsupRuntime.prompt(input(frame => unsupEvents.push(frame)));
    await until(async () => unsupEvents.some(frame => frame.method === 'session/update'));
    const unsupRes = await unsupRuntime.interject({ id: 'u-1', text: 'steer', signal });
    assert.deepEqual(unsupRes, { status: 'rejected', delivery: 'current_turn', reason: 'NATIVE_STEERING_UNSUPPORTED' });
    assert.deepEqual(unsupRuntime.interjectionCapability, { supported: false, reason: 'NATIVE_STEERING_UNSUPPORTED' });
    assert.equal((await unsupTurn).status, 'completed');
  }

  // -32602 rejects input cleanly while active turn completes normally.
  const rejFix = await fixture(t, 'steer-rpc-rejected');
  const rejRuntime = await rejFix.create();
  const rejEvents: Record<string, any>[] = [];
  const rejTurn = rejRuntime.prompt(input(frame => rejEvents.push(frame)));
  await until(async () => rejEvents.some(frame => frame.method === 'session/update'));
  const rejRes = await rejRuntime.interject({ id: 'r-1', text: 'steer', signal });
  assert.deepEqual(rejRes, { status: 'rejected', delivery: 'current_turn', reason: 'NATIVE_INPUT_REJECTED' });
  assert.equal((await rejTurn).status, 'completed');

  // No yield before timeout returns unknown (never falsely rejected or replayed).
  const timeoutFix = await fixture(t, 'steer-no-yield', { interjectionTimeoutMs: 60 });
  const timeoutRuntime = await timeoutFix.create();
  const timeoutEvents: Record<string, any>[] = [];
  const timeoutTurn = timeoutRuntime.prompt(input(frame => timeoutEvents.push(frame)));
  await until(async () => timeoutEvents.some(frame => frame.method === 'session/update'));
  const timeoutRes = await timeoutRuntime.interject({ id: 't-1', text: 'steer', signal });
  assert.equal(timeoutRes.status, 'unknown');
  assert.equal(timeoutRes.reason, 'NATIVE_RECEIPT_UNCONFIRMED');
  const closedTurn = assert.rejects(timeoutTurn, code('RUNTIME_CLOSED'));
  await timeoutRuntime.close();
  await closedTurn;

  // Waiting on interactive ask_question card reports CONTROL_IN_PROGRESS instead of colliding.
  const askFix = await fixture(t, 'ask-question');
  const askRuntime = await askFix.create();
  let resolveAsk!: (answers: Array<{ id: string; selected: string[] }>) => void;
  let askStarted = false;
  const askTurn = askRuntime.prompt({
    ...input(),
    nativeUserInput: async () => {
      askStarted = true;
      return new Promise(resolve => { resolveAsk = resolve; });
    },
  });
  await until(async () => askStarted);
  assert.deepEqual(askRuntime.interjectionCapability, { supported: false, reason: 'CONTROL_IN_PROGRESS' });
  assert.deepEqual(await askRuntime.interject({ id: 'ask-ij-1', text: 'wait', signal }), {
    status: 'rejected',
    delivery: 'current_turn',
    reason: 'CONTROL_IN_PROGRESS',
  });
  resolveAsk([{ id: '0', selected: ['(Recommended) A. Quality'] }]);
  assert.equal((await askTurn).status, 'completed');
});

test('createAntigravityRuntime forwards webSearch to PreToolUse hook (disabled by default, live allows search_web)', async t => {
  const probeHook = (cwd: string, toolName: string) => {
    const hookScript = path.join(cwd, '.cns-agy-home', 'pre-tool-hook.mjs');
    const res = spawnSync(process.execPath, [hookScript], {
      input: JSON.stringify({ conversationId: 'root', toolCall: { name: toolName, args: {} } }),
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(res.status, 0, `hook exited ${res.status}: ${res.stderr}`);
    return JSON.parse(res.stdout.trim()) as { decision: string };
  };

  // Omitted webSearch defaults fail-closed to disabled.
  const fDefault = await fixture(t, 'normal');
  await fDefault.create();
  assert.equal(probeHook(fDefault.directory, 'search_web').decision, 'deny');

  // Explicit disabled denies search_web.
  const fDisabled = await fixture(t, 'normal', { webSearch: 'disabled' });
  await fDisabled.create();
  assert.equal(probeHook(fDisabled.directory, 'search_web').decision, 'deny');

  // Explicit live allows search_web while still denying native local tools.
  const fLive = await fixture(t, 'normal', { webSearch: 'live' });
  await fLive.create();
  assert.equal(probeHook(fLive.directory, 'search_web').decision, 'allow');
  assert.equal(probeHook(fLive.directory, 'run_command').decision, 'deny');
});

for (const scenario of ['media', 'normal']) test('ACP media keeps the same artifact fallback: ' + scenario, async t => {
  const f = await fixture(t, scenario, {}, { ACP_VERSION: '1.5.30' });
  const runtime = await f.create();
  const prompt = '<crossnode_message_attachments>fixture</crossnode_message_attachments>';
  const media = ['audio/wav', 'application/pdf', 'video/mp4'].map((mime_type, i) => ({
    id: String(i), bytes: 3, data: 'YWJj', mime_type,
  }));
  await runtime.prompt({ ...input(), prompt, media });
  const blocks = (await f.wire()).find(frame => frame.method === 'session/prompt')?.params.prompt;
  assert.equal(blocks[0].text, prompt);
  assert.deepEqual(blocks.slice(1).map((block: {type: string}) => block.type),
    scenario === 'media' ? ['audio', 'resource', 'resource'] : []);
});
