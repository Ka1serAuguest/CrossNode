import {test} from 'node:test';
import assert from 'node:assert/strict';
import {conversationActivity,recordedActivity,preparationActivity,startupActivityElapsed,type StartupEvent} from '../packages/workbench/src/lib-agent-activity.ts';
import {setLocale} from '../packages/workbench/src/lib-i18n.ts';
import {animationSlotFor} from '../packages/workbench/src/lib-animation-player.ts';

const start='2026-10-30T10:00:00.000Z';
const turn=(phase='preparing_runtime')=>({status:'running',session:{id:'session-a',runtime:{activity:{phase,updated_at:start}}}});
const event=(stage:string,sequence=1,elapsed_ms=0,created_at=start,session_id='session-a'):StartupEvent=>({sequence,session_id,kind:'session.preparation',payload:{stage,elapsed_ms},created_at});

test('model wait shows a transient HTTPS notice and preserves subsequent activity',()=>{
  setLocale('zh-CN');
  const retry={...event('ignored',1),kind:'native.event',payload:{native:{method:'error',params:{
    threadId:'thread',turnId:'turn',willRetry:true,error:{codexErrorInfo:{responseStreamDisconnected:{}}}}}}};
  const fallback={...retry,sequence:2,payload:{native:{method:'warning',params:{threadId:'thread',
    message:'Falling back from WebSockets to HTTPS transport. private'}}}};
  const now=Date.parse(start);
  const waiting=turn('waiting_model');
  assert.equal(conversationActivity(waiting,undefined,[retry]).label,'Codex 正在重连');
  assert.equal(conversationActivity(waiting,undefined,[fallback,retry],now).label,'已切换到 HTTPS，等待回复');
  const beforeExpiry=conversationActivity(waiting,undefined,[fallback,retry],now+4999);
  assert.equal(beforeExpiry.short,'已切换 HTTPS');
  assert.equal(beforeExpiry.noticeExpiresAt,now+5000);
  assert.doesNotMatch(beforeExpiry.detail??'',/private/);
  for(const time of [now+5000,now+41000]){
    const after=conversationActivity(waiting,undefined,[fallback,retry],time);
    assert.equal(after.label,'等待模型');
    assert.equal(after.pending,recordedActivity({phase:'waiting_model'})?.pending);
    assert.equal(after.noticeExpiresAt,undefined);
    assert.equal(after.transport,'https');
  }
  assert.equal(conversationActivity(waiting,undefined,[fallback,{...retry,sequence:3}],now+41000).label,'Codex 正在重连');
  assert.equal(conversationActivity(waiting,undefined,[fallback,
    {...event('ignored',3),kind:'session.activity',payload:{phase:'waiting_model'}}],now).transport,undefined);
  assert.equal(conversationActivity(waiting,undefined,[{...retry,session_id:'other'}]).label,'等待模型');
  assert.equal(conversationActivity(waiting,undefined,[retry,fallback,
    {...event('ignored',3),kind:'session.activity',payload:{phase:'responding'}}],now).phase,'responding');
  assert.equal(conversationActivity(turn('waiting_input'),undefined,[retry,fallback]).phase,'waiting_input');
});

test('oversized Codex requests keep a safe explanation while waiting, without restarting the notice on replay',()=>{
  const fallback={...event('ignored',2,0,'2026-10-30T10:00:06.000Z'),kind:'native.event',
    payload:{native:{method:'warning',params:{threadId:'thread',
      message:"Falling back from WebSockets to HTTPS transport. websocket request exceeds the peer's message size limit"}}}};
  const now=Date.parse(start);
  const waiting=turn('waiting_model');
  setLocale('zh-CN');
  assert.equal(conversationActivity(waiting,undefined,[fallback],now+10000).short,'已切换 HTTPS');
  const replay=conversationActivity(waiting,undefined,[fallback],now+41000);
  assert.equal(replay.short ?? replay.label,'等待模型');
  assert.match(replay.detail??'',/WebSocket.*大小限制/);
  assert.doesNotMatch(replay.detail??'',/peer/);
  assert.equal(conversationActivity(waiting,undefined,[{...fallback,session_id:'other'}],now+6100).detail,undefined);
  assert.equal(conversationActivity({...waiting,status:'cancelled'},undefined,[fallback],now+6100).phase,'cancelled');
  setLocale('en');
  try {
    const english=conversationActivity(waiting,undefined,[fallback],now+41000);
    assert.equal(english.label,'Waiting for model');
    assert.match(english.detail??'',/WebSocket.*size limit/);
  } finally { setLocale('zh-CN'); }
});

test('a legacy memory event cannot display the removed admission wait or override a running model',()=>{
  setLocale('zh-CN');
  const waiting=conversationActivity(turn(),undefined,[event('waiting_server_memory')]);
  assert.notEqual(waiting.label,'等待服务器释放内存');
  assert.equal(waiting.phase,'preparing_runtime');
  assert.notEqual(conversationActivity(turn('waiting_model'),undefined,[event('waiting_server_memory')]).label,waiting.label);
});

test('previous runtime checks and confirmed closure have distinct labels and clocks',()=>{
  setLocale('zh-CN');
  const checking=event('checking_previous_runtime');
  const checked=event('previous_runtime_checked',2,700,'2026-10-30T10:00:00.700Z');
  const replacing=event('replacing_runtime',3,0,'2026-10-30T10:00:01.000Z');
  const stopped=event('previous_runtime_stopped',4,1200,'2026-10-30T10:00:02.200Z');
  const first=conversationActivity(turn(),undefined,[checking]);
  assert.equal(first.label,'核对上次运行状态');assert.equal(startupActivityElapsed(first,Date.parse(start)+500),500);
  const ended=conversationActivity(turn(),undefined,[checking,checked]);
  assert.equal(ended.label,'上次运行状态已核对');assert.equal(ended.started_at,undefined);
  assert.equal(startupActivityElapsed(ended,Date.parse(start)+90000),700);
  const close=conversationActivity(turn(),undefined,[checking,checked,replacing]);
  assert.equal(close.label,'关闭上一运行进程');assert.equal(startupActivityElapsed(close,Date.parse(start)+1500),500);
  const done=conversationActivity(turn(),undefined,[checking,checked,replacing,stopped]);
  assert.equal(done.label,'上一运行进程已关闭');assert.equal(startupActivityElapsed(done,Date.parse(start)+90000),1200);
  setLocale('en');
  try { assert.equal(conversationActivity(turn(),undefined,[checking]).label,'Checking previous runtime state'); }
  finally { setLocale('zh-CN'); }
});

test('runtime replacement always means closing the previous process (the backend checks first)',()=>{
  setLocale('zh-CN');
  const replacing=event('replacing_runtime');
  const close=conversationActivity(turn(),undefined,[replacing]);
  assert.equal(close.label,'关闭上一运行进程');assert.equal(close.short,'关闭旧进程');
  const done=conversationActivity(turn(),undefined,[replacing,event('previous_runtime_stopped',2,800)]);
  assert.equal(done.label,'上一运行进程已关闭');assert.equal(done.started_at,undefined);
});

test('coarse preparation does not claim that the entire startup is permission work',()=>{
  setLocale('zh-CN');
  const activity=conversationActivity(turn());
  assert.equal(activity.label,'准备运行环境');assert.equal(activity.stage,undefined);
  assert.equal(startupActivityElapsed(activity,Date.parse(start)+5000),5000);
});
test('component check includes no invented upload-start evidence and uses server start time',()=>{
  const activity=conversationActivity(turn(),undefined,[event('checking_components')]);
  assert.equal(activity.label,'检查并准备组件');assert.doesNotMatch(activity.label,/上传|传输/);
  assert.equal(startupActivityElapsed(activity,Date.parse(start)+7200),7200);
});

test('execution environment checks have their own pending label without claiming component or Agent readiness',()=>{
  const activity=conversationActivity(turn(),undefined,[event('checking_execution_environment')]);
  assert.equal(activity.label,'检查执行用户和目录');assert.equal(activity.pending,'检查执行用户和目录');
  assert.equal(startupActivityElapsed(activity,Date.parse(start)+1400),1400);
  setLocale('en');
  try{assert.equal(conversationActivity(turn(),undefined,[event('checking_execution_environment')]).label,'Checking execution user and directory');}
  finally{setLocale('zh-CN');}
});

test('real byte progress is displayed without resetting the preparation clock on each update',()=>{
 const progress={...event('uploading_components',2,5000,'2026-10-30T10:00:05.000Z'),
   payload:{stage:'uploading_components',elapsed_ms:5000,transferred_bytes:256000,total_bytes:1024000}};
 const activity=conversationActivity(turn(),undefined,[event('checking_components'),progress]);
 assert.equal(activity.label,'正在更新云端组件 · 25%');assert.equal(activity.detail,'250 KB / 1000 KB');
 assert.equal(startupActivityElapsed(activity,Date.parse(start)+7000),7000);
 const verify=conversationActivity(turn(),undefined,[progress,event('verifying_components',3,6000,'2026-10-30T10:00:06.000Z')]);
 assert.equal(verify.label,'正在校验云端组件');
 const invalid={...progress,payload:{...progress.payload,transferred_bytes:2048000}};
 assert.equal(conversationActivity(turn(),undefined,[invalid]).label,'正在更新云端组件');
});
test('completed preparation durations freeze and the next recorded stage gets its own clock',()=>{
  const uploaded=event('components_uploaded',2,1234,'2026-10-30T10:00:01.234Z');
  const finished=conversationActivity(turn(),undefined,[uploaded,event('checking_components')]);
  assert.equal(finished.label,'云端组件更新完成');assert.equal(startupActivityElapsed(finished,Date.parse(start)+900000),1234);
  const next=conversationActivity(turn(),undefined,[uploaded,event('preparing_turn_files',3,0,'2026-10-30T10:00:02.000Z')]);
  assert.equal(next.label,'准备本轮配置与授权');assert.equal(startupActivityElapsed(next,Date.parse(start)+5500),3500);
  const ready=conversationActivity(turn(),undefined,[event('turn_files_ready',4,480,'2026-10-30T10:00:02.480Z')]);
  assert.equal(ready.label,'本轮配置与授权已就绪');assert.equal(startupActivityElapsed(ready),480);
});

test('component reuse advances to the recorded remote startup stages while parallel completions stay in details',()=>{
  const events=[event('components_reused',2,2000,'2026-10-30T10:00:02.000Z'),
    event('preparing_remote_runtime',3,0,'2026-10-30T10:00:02.000Z'),
    event('tunnel_ready',4,4000,'2026-10-30T10:00:04.000Z'),
    event('file_channel_ready',5,4500,'2026-10-30T10:00:04.500Z'),
    event('runtime_directory_ready',6,5000,'2026-10-30T10:00:05.000Z'),
    event('bootstrap_staged',7,1000,'2026-10-30T10:00:06.000Z')];
  const remote=conversationActivity(turn(),undefined,events);
  assert.equal(remote.label,'准备远端连接与运行目录');
  assert.equal(remote.stage,'preparing_remote_runtime');
  assert.equal(startupActivityElapsed(remote,Date.parse(start)+7000),5000);
  events.push(event('starting_worker',8,0,'2026-10-30T10:00:07.000Z'),
    event('worker_started',9,1000,'2026-10-30T10:00:08.000Z'));
  const worker=conversationActivity(turn(),undefined,events);
  assert.equal(worker.label,'启动运行进程');
  assert.equal(startupActivityElapsed(worker,Date.parse(start)+8500),1500);
  events.push(event('waiting_worker_ready',10,0,'2026-10-30T10:00:08.000Z'));
  const waiting=conversationActivity(turn(),undefined,events);
  assert.equal(waiting.label,'等待运行进程就绪');
  assert.equal(startupActivityElapsed(waiting,Date.parse(start)+10000),2000);
  events.push(event('worker_ready',11,2200,'2026-10-30T10:00:10.200Z'));
  const ready=conversationActivity(turn(),undefined,events);
  assert.equal(ready.label,'运行进程已就绪');
  assert.equal(startupActivityElapsed(ready,Date.parse(start)+50000),2200);
  events.push(event('preparing_turn_files',12,0,'2026-10-30T10:00:10.200Z'));
  const files=conversationActivity(turn(),undefined,events);
  assert.equal(files.label,'准备本轮配置与授权');
  assert.equal(startupActivityElapsed(files,Date.parse(start)+12000),1800);
});

test('parallel startup facts alone cannot claim that the whole runtime is ready',()=>{
  const base=conversationActivity(turn());
  for(const stage of ['tunnel_ready','file_channel_ready','runtime_directory_ready','bootstrap_staged','worker_started']) {
    assert.deepEqual(preparationActivity(base,'session-a',[event(stage)]),base);
    assert.equal(conversationActivity(turn(),undefined,[event('checking_components'),event(stage,2)]).label,'检查并准备组件');
  }
});
test('a real later CLI or model activity supersedes stale preparation snapshots',()=>{
  const events:StartupEvent[]=[event('checking_components'),{session_id:'session-a',sequence:3,kind:'session.activity',created_at:'2026-10-30T10:00:03.000Z',payload:{phase:'starting_cli',updated_at:'2026-10-30T10:00:03.000Z'}}];
  const cli=conversationActivity(turn(),undefined,events);
  assert.equal(cli.label,'启动 Agent');assert.equal(cli.stage,undefined);assert.equal(startupActivityElapsed(cli,Date.parse(start)+6500),3500);
  events.push({session_id:'session-a',sequence:4,kind:'session.activity',created_at:'2026-10-30T10:00:04.000Z',payload:{phase:'waiting_model',updated_at:'2026-10-30T10:00:04.000Z'}});
  const model=conversationActivity(turn(),undefined,events);assert.equal(model.phase,'waiting_model');assert.equal(startupActivityElapsed(model),null);
});
test('failure, approval and queue observations take precedence over startup detail',()=>{
  const events=[event('preparing_turn_files')];
  for(const status of ['failed','cancelled','succeeded','unknown'])assert.notEqual(conversationActivity({...turn(),status},undefined,events).phase,'preparing_runtime');
  assert.equal(conversationActivity({status:'running',session:{id:'session-a',runtime:{waiting_for_approval:true,activity:{phase:'preparing_runtime'}}}},undefined,events).phase,'waiting_approval');
  assert.equal(conversationActivity({status:'running',session:{id:'session-a',scheduling:{state:'queued'}}},undefined,events).phase,'queued');
});
test('unknown stages, foreign sessions and invalid timing cannot fabricate startup details',()=>{
  const base=conversationActivity(turn());
  assert.deepEqual(preparationActivity(base,'session-a',[event('checking_components',9,0,start,'other-session')]),base);
  assert.deepEqual(preparationActivity(base,'session-a',[event('future_stage')]),base);
  assert.deepEqual(preparationActivity(base,'session-a',[event('checking_components',1,0,'not-a-time')]),base);
  assert.equal(startupActivityElapsed({...base,started_at:'bad'}),null);
  assert.equal(startupActivityElapsed({...base,started_at:'2027-01-01T00:00:00Z'},Date.parse(start)),null);
  const invalidElapsed=conversationActivity(turn(),undefined,[event('components_reused',3,-1)]);
  assert.equal(startupActivityElapsed(invalidElapsed),null);
});
test('English labels and stage timestamps use the same persisted evidence',()=>{
  setLocale('en');
  try{assert.equal(conversationActivity(turn(),undefined,[event('preparing_turn_files')]).label,'Preparing turn configuration and authorization');
    assert.equal(recordedActivity({phase:'preparing_runtime',updated_at:start})?.label,'Preparing runtime');
    assert.equal(conversationActivity(turn(),undefined,[event('preparing_remote_runtime')]).label,'Preparing remote connections and runtime directory');
    assert.equal(conversationActivity(turn(),undefined,[event('starting_worker')]).label,'Starting runtime process');
    assert.equal(conversationActivity(turn(),undefined,[event('waiting_worker_ready')]).label,'Waiting for runtime process');}
  finally{setLocale('zh-CN');}
});
test('native message validation and permission application have separate evidenced clocks and safe animation fallback',()=>{
  for(const [phase,label]of [['validating_message','检查消息'],['configuring_permissions','应用 Agent 权限']]){
    const activity=conversationActivity(turn(phase));assert.equal(activity.label,label);
    assert.equal(startupActivityElapsed(activity,Date.parse(start)+3000),3000);
    assert.equal(animationSlotFor({state:'working',activityPhase:phase}),'preparing_runtime');
    assert.equal(animationSlotFor({state:'failed',activityPhase:phase}),'failed');
  }
});
