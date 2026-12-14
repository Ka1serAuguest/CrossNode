import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { createFixture } from '../scripts/fixture.ts';
import { Host } from '../packages/p0-host/src/host.ts';
import { Backend } from '../packages/coordinator/src/backend.ts';
import { previewAgentProfile } from '../packages/coordinator/src/agent-runtime.ts';
import { CrossnodeError } from '../packages/contracts/src/index.ts';

async function setup(t: TestContext) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-interrupted-recovery-'));
  const fixture = await createFixture(path.join(directory, 'fixture'));
  const host = await Host.open(fixture.config);
  await host.listen();
  const backend = new Backend(host, {
    connectionServiceDirectory: path.join(directory, 'service'),
  });
  t.after(async () => {
    await backend.close();
    await host.close();
    const resolved = await fs.realpath(directory);
    assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('crossnode-interrupted-recovery-'));
    await fs.rm(resolved, { recursive: true });
  });
  const call = async (method: string, params: Record<string, unknown>) =>
    (
      (await backend.invoke({ api_version: '1', request_id: randomUUID(), method, params })) as {
        data: any;
      }
    ).data;
  await call('agent_profiles.create', {
    id: 'recovery-agent',
    name: 'Synthetic recovery',
    provider: 'claude',
    node_id: 'local',
    executable: process.execPath,
    model: 'synthetic',
    web_search: 'disabled',
  });
  t.mock.method(backend.conversations.ports, 'validate', async () => {});
  const launches: any[] = [];
  // Preserve the real send/grant/session-creation and compatibility checks; stop
  // at the transport boundary so no CLI or model can run in this suite.
  const launch = t.mock.method(backend.sessions as any, 'launch', async (args: any) => {
    launches.push(args);
    backend.db
      .prepare('UPDATE agent_sessions SET native_session_id=? WHERE id=?')
      .run('retained-native', args.id);
    (backend.sessions as any).finish(args.id, 'succeeded', {
      model_started: false,
      synthetic: true,
    });
  });
  const stopped = t.mock.method(backend.sessions, 'verifyRecoveryWorker', async () => ({
    stopped: true,
    reason: 'OWNED_RUNTIME_STOPPED',
  }));
  const create = (id: string) =>
    call('conversations.create', {
      id,
      project_id: fixture.config.workspace.id,
      agent_profile_id: 'recovery-agent',
      expected_profile_revision: 1,
    });
  const get = (id: string) => call('conversations.get', { conversation_id: id });
  const seed = async (
    chat: string,
    id: string,
    options: {
      result?: unknown;
      context_reset?: boolean;
      node_id?: string;
      resume_from?: string;
      native_id?: string | null;
      status?: string;
      control?: 'compact';
    } = {},
  ) => {
    const now = new Date().toISOString();
    const snapshot = previewAgentProfile(
      backend.agentProfiles.get('recovery-agent'),
      backend.nodes,
    );
    const result = options.result ?? {
      error: { code: 'RUNTIME_TRANSPORT_LOST', message: 'Lost native transport.' },
      evidence: 'retained',
    };
    backend.db
      .prepare(
        `INSERT INTO agent_sessions(id,project_id,node_id,grant_id,provider,key,request_hash,request_json,status,
      native_session_id,result_json,created_at,updated_at,runtime_directory,agent_profile_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        fixture.config.workspace.id,
        options.node_id ?? 'local',
        'grant-' + id,
        'claude',
        id,
        'old-hash',
        JSON.stringify({
          prompt: 'OLD PROMPT MUST NOT REPLAY',
          ...(options.control ? { control: options.control } : {}),
          ...(options.resume_from ? { resume_from: options.resume_from } : {}),
        }),
        options.status ?? 'unknown',
        options.native_id === undefined ? 'retained-native' : options.native_id,
        JSON.stringify(result),
        now,
        now,
        path.join(directory, 'runtime'),
        JSON.stringify(snapshot),
      );
    backend.db
      .prepare(
        `INSERT INTO conversation_turns(id,conversation_id,key,request_hash,text,status,grant_id,context_reset,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        chat,
        id,
        'old-hash',
        'OLD PROMPT MUST NOT REPLAY',
        options.status ?? 'unknown',
        'grant-' + id,
        options.context_reset ? 1 : 0,
        now,
        now,
      );
    if (options.control)
      backend.db.prepare('UPDATE conversation_turns SET kind=?,context_json=? WHERE id=?').run(
        options.control, JSON.stringify({ resume_from: options.resume_from }), id,
      );
    return result;
  };
  const event = (id: string, native: unknown) =>
    backend.db
      .prepare(
        'INSERT INTO session_events(session_id,kind,payload_json,created_at) VALUES(?,?,?,?)',
      )
      .run(id, 'native.event', JSON.stringify({ native }), new Date().toISOString());
  const send = async (chat: string, id = 'next-message') =>
    call('conversations.send', {
      conversation_id: chat,
      id,
      expected_revision: (await get(chat)).revision,
      idempotency_key: id,
      text: 'Continue with this NEW message.',
    });
  return { backend, host, call, create, get, seed, event, send, launches, stopped, launch };
}

for(const mode of ['failed','recovered','aggregate_failed','retired_failed','retired_recovered'] as const)test('live Claude native API failure presentation '+mode,async t=>{
  const completed=mode!=='failed',recovered=mode==='recovered'||mode==='retired_recovered',retired=mode.startsWith('retired');
  const f=await setup(t);await f.create('native-failure');f.launch.mock.restore();
  t.mock.method(f.backend.sessions.scheduler,'acquire',async()=>()=>{});
  t.mock.method(f.backend.sessions.conversationRuntimes,'run',async(options:any)=>{
    options.onDispatch(false);
    const emit=(value:unknown)=>options.collect('stdout',Buffer.from(JSON.stringify(value)+'\n'));
    emit({type:'assistant',session_id:'same-native',user_message_uuids:['this-input'],parent_tool_use_id:null,
      is_api_error_message:true,error:'authentication_failed',message:{content:[{type:'text',text:'PRIVATE_TOKEN'}]}});
    if(retired){
      emit({type:'system',subtype:'init',session_id:'same-native'});
      emit({method:'crossnode/nativeResult',params:{provider:'claude',status:'failed',user_message_uuids:['this-input'],remaining_inputs:1}});
    }else emit({type:'result',subtype:'success',is_error:true,terminal_reason:'api_error',session_id:'same-native',
      user_message_uuids:['this-input'],result:'Failed to authenticate: OAuth session expired and could not be refreshed'});
    if(completed)emit({type:'result',subtype:'success',is_error:false,session_id:'same-native',user_message_uuids:['this-input']});
    emit({type:'crossnode.exit',exit_code:recovered?0:1,model_started:true});
  });
  await f.send('native-failure','native-error');
  for(let attempt=0;attempt<150;attempt++){
    if(['failed','succeeded'].includes(f.backend.sessions.get('native-error').status))break;
    await pause(10);
  }
  const session=f.backend.sessions.get('native-error');
  assert.equal(session.status,recovered?'succeeded':'failed');assert.equal(session.native_session_id,'same-native');
  const result=session.result as any;
  if(recovered)assert.equal(result.error,undefined);
  else {assert.equal(result.error.code,'CLAUDE_AUTHENTICATION_FAILED');assert.match(result.error.message,retired?/认证失败/:/OAuth.*刷新失败/);}
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE_TOKEN/);assert.equal(f.launches.length,0);
});

test('legacy failed turn reads its native reason without rewriting status, audit data or submitting input',async t=>{
  const f=await setup(t);await f.create('legacy-native');await f.seed('legacy-native','legacy-turn',{status:'failed'});
  const now=new Date().toISOString(),generic={code:'SESSION_FAILED',message:'The Agent session failed before producing a result.'};
  f.backend.db.prepare('UPDATE conversation_turns SET error_json=? WHERE id=?').run(JSON.stringify(generic),'legacy-turn');
  f.event('legacy-turn',{type:'assistant',session_id:'retained-native',user_message_uuids:['input'],error:'authentication_failed',is_api_error_message:true});
  f.backend.db.prepare('INSERT INTO session_events(session_id,kind,payload_json,created_at) VALUES(?,?,?,?)').run('legacy-turn','turn.finished',
    JSON.stringify({kind:'turn.finished',status:'failed',native:{type:'result',is_error:true,terminal_reason:'api_error',session_id:'retained-native',user_message_uuids:['input'],result:'Failed to authenticate: OAuth session expired and could not be refreshed'}}),now);
  const stored=()=>f.backend.db.prepare('SELECT status,error_json FROM conversation_turns WHERE id=?').get('legacy-turn');
  const before=stored(),messages=await f.call('conversations.messages',{conversation_id:'legacy-native'});
  assert.equal(messages[0].error.code,'CLAUDE_AUTHENTICATION_FAILED');assert.equal(messages[0].status,'failed');
  assert.deepEqual(stored(),before);assert.equal(f.launches.length,0);assert.equal(f.stopped.mock.callCount(),0);
});

test('transport interruption results retain the first validated diagnostic without arbitrary native fields', async t => {
  const f = await setup(t);
  await f.create('diagnostic-chat');
  f.launch.mock.restore();
  // This transport projection test does not exercise real host CPU admission.
  t.mock.method(f.backend.sessions.scheduler, 'acquire', async () => () => {});
  const diagnostic = { type: 'crossnode.transport_lost', diagnostic_version: 1,
    source: 'ssh_connection', reason: 'ssh_timeout', underlying_code: 'ETIMEDOUT',
    level: 'client-timeout', had_error: true, phase: 'waiting_model', command_accepted: true, silence_ms: 1234 };
  t.mock.method(f.backend.sessions.conversationRuntimes, 'run', async (options: any) => {
    options.onDispatch(false);
    options.collect('stdout', Buffer.from(JSON.stringify({ ...diagnostic, reason: 'untrusted' }) + '\n'));
    options.collect('stdout', Buffer.from(JSON.stringify({ ...diagnostic, private_message: 'must not copy' }) + '\n'));
    options.collect('stdout', Buffer.from(JSON.stringify({ ...diagnostic, reason: 'ssh_connection_closed' }) + '\n'));
    throw new CrossnodeError('RUNTIME_TRANSPORT_LOST', 'Native transport was lost.');
  });
  await f.send('diagnostic-chat', 'lost-transport');
  let session;
  for (let attempt = 0; attempt < 100; attempt++) {
    session = f.backend.sessions.get('lost-transport');
    if (session.status === 'unknown') break;
    await pause(10);
  }
  assert.equal(session!.status, 'unknown');
  assert.equal(session!.result.error.code, 'RUNTIME_TRANSPORT_LOST');
  const { type: _type, ...expected } = diagnostic;
  assert.deepEqual(session!.result.transport_diagnostic, expected);
  assert.equal(session!.result.model_started, undefined);
});

test('an explicit continuation retries retained runtime cleanup before resuming the same native context',async t=>{
  const f=await setup(t);await f.create('cleanup-retry');await f.seed('cleanup-retry','old-cleanup');
  f.stopped.mock.restore();
  const retries:string[]=[];
  t.mock.method(f.backend.sessions.conversationRuntimes,'retryInterruptedCleanup',async (id:string)=>{
    retries.push(id);return true;
  });
  await f.get('cleanup-retry');assert.deepEqual(retries,[],'reading a chat cannot request shutdown');
  await f.send('cleanup-retry','after-confirmed-cleanup');
  assert.deepEqual(retries,['old-cleanup']);
  assert.equal(f.launches.length,1);
  assert.equal(f.launches[0].resume_from,'old-cleanup');
  assert.equal(f.launches[0].prompt,'Continue with this NEW message.');
  assert.equal(f.backend.sessions.get('old-cleanup').native_session_id,'retained-native');
});

test('explicit send reconciles an interrupted turn and resumes the retained context without replay', async (t) => {
  const f = await setup(t);
  await f.create('chat');
  const original = await f.seed('chat', 'old');
  const view = await f.get('chat');
  assert.equal(view.status, 'unknown');
  assert.deepEqual(view.context_recovery, { available: true });
  assert.equal(
    f.stopped.mock.callCount(),
    0,
    'viewing the chat must not probe or recover processes',
  );
  assert.equal(f.launches.length, 0);
  const sent = await f.send('chat');
  assert.equal(f.launches.length, 1);
  assert.equal(f.launches[0].resume_from, 'old');
  assert.equal(f.launches[0].prompt, 'Continue with this NEW message.');
  const old = f.backend.sessions.get('old');
  assert.equal(old.status, 'failed');
  assert.equal(old.native_session_id, 'retained-native');
  assert.equal(old.result.error.code, 'SESSION_INTERRUPTED_RECOVERED');
  assert.deepEqual(old.result.interruption_recovery.original_result, original);
  assert.equal(old.result.interruption_recovery.model_completion_confirmed, false);
  assert.equal(
    f.backend.db.prepare('SELECT status FROM conversation_turns WHERE id=?').get('old')!.status,
    'failed',
  );
  assert.ok(
    f.backend.db
      .prepare('SELECT finished_at FROM conversation_turn_timing WHERE session_id=?')
      .get('old')!.finished_at,
  );
  assert.equal(
    f.backend.db
      .prepare(
        "SELECT COUNT(*) n FROM session_events WHERE session_id='old' AND kind='session.interruption_recovered'",
      )
      .get()!.n,
    1,
  );
  assert.equal(sent.turn.context_reset, false);
  await f.backend.conversations.reconcileApprovals();
  await f.backend.conversations.reconcileBackgroundCommands();
  assert.equal(
    f.launches.length,
    1,
    'recovery must not wake the old prompt or automatic continuation',
  );
});

test('running commands leave all unknown evidence intact until a later explicit continuation', async (t) => {
  const f = await setup(t);
  await f.create('chat');
  await f.seed('chat', 'old');
  const op = f.host.store.create('grant-old', 'commands_exec', 'command', {}).operation;
  f.host.store.finish(op.id, 'running', {});
  const before = f.backend.db
    .prepare('SELECT result_json FROM agent_sessions WHERE id=?')
    .get('old')!.result_json;
  await assert.rejects(f.send('chat'), { code: 'SESSION_RECOVERY_PENDING' });
  assert.equal(f.backend.sessions.get('old').status, 'unknown');
  assert.equal(
    f.backend.db.prepare('SELECT result_json FROM agent_sessions WHERE id=?').get('old')!
      .result_json,
    before,
  );
  assert.equal(f.launches.length, 0);
  f.host.store.finish(op.id, 'failed', { timed_out: true });
  await f.send('chat', 'after-command');
  assert.equal(f.launches[0].resume_from, 'old');
});

test('native Full-access writes need a matching native result before context recovery', async (t) => {
  const f = await setup(t);
  await f.create('chat');
  await f.seed('chat', 'old');
  f.event('old', {
    type: 'assistant',
    session_id: 'retained-native',
    message: { content: [{ type: 'tool_use', id: 'write', name: 'Write' }] },
  });
  await assert.rejects(f.send('chat'), { code: 'SESSION_RECOVERY_REQUIRES_REVIEW' });
  assert.equal(f.backend.sessions.get('old').status, 'unknown');
  f.event('old', {
    type: 'user',
    session_id: 'retained-native',
    message: { content: [{ type: 'tool_result', tool_use_id: 'write' }] },
  });
  await f.send('chat', 'after-native-result');
  assert.equal(f.launches[0].resume_from, 'old');
});

test('multiple unknown turns are recovered atomically and old context resets remain independent', async (t) => {
  const f = await setup(t);
  await f.create('chat');
  await f.seed('chat', 'old-a');
  await f.seed('chat', 'old-b');
  const op = f.host.store.create('grant-old-b', 'changes_apply', 'uncertain-write', {}).operation;
  f.host.store.finish(op.id, 'unknown', {});
  // Historical Host receipts no longer fence fresh input. Model the outstanding
  // native write too, so the second recovery really is unsafe to commit.
  f.event('old-b', {
    type: 'assistant', session_id: 'retained-native',
    message: { content: [{ type: 'tool_use', id: op.id, name: 'mcp__crossnode__changes_apply' }] },
  });
  await assert.rejects(f.send('chat'), { code: 'SESSION_RECOVERY_REQUIRES_REVIEW' });
  assert.equal(f.backend.sessions.get('old-a').status, 'unknown');
  assert.equal(f.backend.sessions.get('old-b').status, 'unknown');
  f.host.store.reconcile(
    op.id,
    'sha256:' + 'a'.repeat(64),
    'Owner has verified the external state.',
    {},
  );
  await assert.rejects(f.send('chat', 'before-receipt'), { code: 'SESSION_RECOVERY_REQUIRES_REVIEW' });
  assert.equal(f.backend.sessions.get('old-a').status, 'unknown');
  assert.equal(f.backend.sessions.get('old-b').status, 'unknown');
  f.event('old-b', {
    type: 'user', session_id: 'retained-native',
    message: { content: [{ type: 'tool_result', tool_use_id: op.id }] },
  });
  await f.send('chat', 'after-review');
  assert.equal(f.backend.sessions.get('old-a').status, 'failed');
  assert.equal(f.backend.sessions.get('old-b').status, 'failed');
  assert.equal(f.launches[0].resume_from, 'old-b');
  await f.create('reset-chat');
  await f.seed('reset-chat', 'before-reset', {
    result: { error: { code: 'NATIVE_SESSION_MISMATCH' } },
  });
  await f.seed('reset-chat', 'after-reset', { context_reset: true });
  await f.send('reset-chat', 'reset-followup');
  assert.equal(f.backend.sessions.get('before-reset').status, 'unknown');
  assert.equal(f.launches.at(-1).resume_from, 'after-reset');
});

test('new evidence during recovery invalidates the whole transaction without partly changing history', async (t) => {
  const f = await setup(t);
  await f.create('chat');
  await f.seed('chat', 'old-a');
  await f.seed('chat', 'old-b');
  f.stopped.mock.mockImplementation(async (id: string) => {
    if (id === 'old-b')
      f.event('old-a', {
        type: 'assistant',
        session_id: 'retained-native',
        message: { content: [{ type: 'tool_use', id: 'late-write', name: 'Write' }] },
      });
    return { stopped: true, reason: 'OWNED_RUNTIME_STOPPED' };
  });
  await assert.rejects(f.send('chat'), { code: 'SESSION_RECOVERY_PENDING' });
  assert.equal(f.backend.sessions.get('old-a').status, 'unknown');
  assert.equal(f.backend.sessions.get('old-b').status, 'unknown');
  assert.equal(
    f.backend.db
      .prepare("SELECT COUNT(*) n FROM session_events WHERE kind='session.interruption_recovered'")
      .get()!.n,
    0,
  );
  assert.equal(f.launches.length, 0);
});

test('queued interrupted turns retain their known native parent without resending the queued prompt', async (t) => {
  const f = await setup(t);
  await f.create('chat');
  await f.seed('chat', 'known-parent', { status: 'succeeded', result: {} });
  await f.seed('chat', 'queued', {
    native_id: null,
    resume_from: 'known-parent',
    result: {
      error: {
        code: 'STATE_UNKNOWN',
        message: 'Coordinator restarted. No automatic model replay was attempted.',
      },
      model_started: false,
    },
  });
  await f.send('chat');
  assert.equal(f.launches[0].resume_from, 'known-parent');
  assert.equal(f.launches[0].prompt, 'Continue with this NEW message.');
  assert.equal(f.backend.sessions.get('queued').native_session_id, null);
});

test('a stopped compact with a lost result retains its verified parent identity without claiming completion', async t => {
  const f = await setup(t);
  await f.create('compact-chat');
  await f.seed('compact-chat', 'compact-parent', { status: 'succeeded', result: {} });
  const original = await f.seed('compact-chat', 'lost-compact', {
    control: 'compact', native_id: null, resume_from: 'compact-parent',
  });
  assert.deepEqual((await f.get('compact-chat')).context_recovery, { available: true });
  assert.equal(f.stopped.mock.callCount(), 0);
  f.stopped.mock.restore();
  const retries: string[] = [];
  t.mock.method(f.backend.sessions.conversationRuntimes, 'retryInterruptedCleanup', async (id: string) => {
    retries.push(id); return true;
  });
  const sent = await f.send('compact-chat');
  assert.deepEqual(retries, ['lost-compact']);
  assert.equal(f.launches.length, 1);
  assert.equal(f.launches[0].resume_from, 'lost-compact');
  assert.equal(f.launches[0].prompt, 'Continue with this NEW message.');
  const recovered = f.backend.sessions.get('lost-compact');
  assert.equal(recovered.native_session_id, 'retained-native');
  assert.equal(recovered.status, 'failed');
  assert.equal(recovered.result.model_started, undefined);
  assert.equal(recovered.result.interruption_recovery.model_completion_confirmed, false);
  assert.deepEqual(recovered.result.interruption_recovery.original_result, original);
  assert.deepEqual(recovered.result.interruption_recovery.retained_native_context, {
    source_session_id: 'compact-parent', native_session_id: 'retained-native',
    provenance: 'accepted_compact_resume',
  });
  assert.equal(f.backend.db.prepare('SELECT kind FROM conversation_turns WHERE id=?').get('lost-compact')!.kind, 'compact');
  assert.equal(sent.turn.context_reset, false);
});

test('compact parent identity is not adopted until both worker stop and native effects are verified', async t => {
  const f = await setup(t);
  await f.create('compact-chat');
  await f.seed('compact-chat', 'compact-parent', { status: 'succeeded', result: {} });
  await f.seed('compact-chat', 'lost-compact', { control: 'compact', native_id: null, resume_from: 'compact-parent' });
  f.stopped.mock.mockImplementation(async () => ({ stopped: false, reason: 'REMOTE_RUNTIME_UNCONFIRMED' }));
  await assert.rejects(f.send('compact-chat'), { code: 'SESSION_RECOVERY_PENDING' });
  f.stopped.mock.mockImplementation(async () => ({ stopped: true, reason: 'OWNED_RUNTIME_STOPPED' }));
  f.event('lost-compact', { type: 'assistant', session_id: 'retained-native',
    message: { content: [{ type: 'tool_use', id: 'unfinished-write', name: 'Write' }] } });
  await assert.rejects(f.send('compact-chat', 'still-unconfirmed'), { code: 'SESSION_RECOVERY_REQUIRES_REVIEW' });
  assert.equal(f.backend.sessions.get('lost-compact').status, 'unknown');
  assert.equal(f.backend.sessions.get('lost-compact').native_session_id, null);
  assert.equal(f.launches.length, 0);
});

test('compact fallback rejects arbitrary messages, foreign chats, resets, branches and changed execution bindings', async t => {
  const f = await setup(t);
  const scenarios = ['message', 'foreign-chat', 'runtime', 'profile', 'node', 'unknown-parent', 'reset', 'branch', 'fork'];
  await f.create('foreign');
  await f.seed('foreign', 'foreign-parent', { status: 'succeeded', result: {} });
  for (const scenario of scenarios) {
    const chat = 'compact-' + scenario, parent = chat + '-parent', compact = chat + '-control';
    await f.create(chat);
    await f.seed(chat, parent, { status: scenario === 'unknown-parent' ? 'unknown' : 'succeeded', result: {} });
    if (scenario === 'reset') await f.seed(chat, chat + '-reset', { context_reset: true, status: 'succeeded', result: {} });
    await f.seed(chat, compact, { ...(scenario !== 'message' ? { control: 'compact' as const } : {}),
      native_id: null, resume_from: scenario === 'foreign-chat' ? 'foreign-parent' : parent });
    if (scenario === 'runtime')
      f.backend.db.prepare('UPDATE agent_sessions SET runtime_directory=? WHERE id=?').run('another-owned-worker', compact);
    if (scenario === 'node')
      f.backend.db.prepare('UPDATE agent_sessions SET node_id=? WHERE id=?').run('different-node', compact);
    if (scenario === 'profile') {
      const profile = previewAgentProfile({ ...f.backend.agentProfiles.get('recovery-agent'),
        environment_keys: ['DIFFERENT_ACCOUNT_KEY'] }, f.backend.nodes);
      f.backend.db.prepare('UPDATE agent_sessions SET agent_profile_json=? WHERE id=?').run(JSON.stringify(profile), compact);
    }
    if (scenario === 'branch') {
      f.backend.db.prepare('INSERT INTO conversation_branches VALUES(?,?,NULL,NULL,?,?,?)').run(
        chat + '-branch', chat, JSON.stringify([compact]), 'Other branch', new Date().toISOString());
      f.backend.db.prepare('INSERT INTO conversation_branch_heads VALUES(?,?)').run(chat, chat + '-branch');
    }
    if (scenario === 'fork') {
      const row = f.backend.db.prepare('SELECT request_json FROM agent_sessions WHERE id=?').get(compact)!;
      f.backend.db.prepare('UPDATE agent_sessions SET request_json=? WHERE id=?').run(
        JSON.stringify({ ...JSON.parse(String(row.request_json)), fork_from: { session_id: parent } }), compact);
    }
    assert.equal(f.backend.sessions.recoveryEligibility(compact).available, false, scenario);
    await assert.rejects(f.send(chat, 'next-' + scenario), { code: 'SESSION_RECOVERY_REQUIRES_REVIEW' });
    assert.equal(f.backend.sessions.get(compact).native_session_id, null, scenario);
    assert.equal(f.backend.sessions.get(compact).status, 'unknown', scenario);
  }
  assert.equal(f.launches.length, 0);
});

test('a compact parent changed after stop verification invalidates the recovery commit', async t => {
  const f = await setup(t);
  await f.create('compact-chat');
  await f.seed('compact-chat', 'compact-parent', { status: 'succeeded', result: {} });
  await f.seed('compact-chat', 'lost-compact', { control: 'compact', native_id: null, resume_from: 'compact-parent' });
  const prepared = await f.backend.sessions.prepareInterruptedRecovery('lost-compact', f.host, false);
  f.backend.db.prepare('UPDATE agent_sessions SET native_session_id=? WHERE id=?').run('changed-native', 'compact-parent');
  assert.throws(() => f.backend.sessions.commitInterruptedRecovery(prepared, f.host, new Date().toISOString()), {
    code: 'SESSION_RECOVERY_PENDING',
  });
  assert.equal(f.backend.sessions.get('lost-compact').status, 'unknown');
  assert.equal(f.backend.sessions.get('lost-compact').native_session_id, null);
  assert.equal(f.launches.length, 0);
});

test('worker uncertainty and unclassified unknown results never become successful recovery', async (t) => {
  const f = await setup(t);
  await f.create('chat');
  await f.seed('chat', 'old');
  f.stopped.mock.mockImplementation(async () => ({
    stopped: false,
    reason: 'REMOTE_RUNTIME_UNCONFIRMED',
  }));
  await assert.rejects(f.send('chat'), { code: 'SESSION_RECOVERY_PENDING' });
  assert.equal(f.backend.sessions.get('old').status, 'unknown');
  await f.create('invalid');
  await f.seed('invalid', 'mismatch', { result: { error: { code: 'NATIVE_SESSION_MISMATCH' } } });
  assert.deepEqual((await f.get('invalid')).context_recovery, {
    available: false,
    reason: 'interruption_unclassified',
  });
  await assert.rejects(f.send('invalid', 'invalid-next'), {
    code: 'SESSION_RECOVERY_REQUIRES_REVIEW',
  });
  assert.equal(f.launches.length, 0);
});

test('a changed or removed remote node cannot supply runtime-stop evidence for the old context', async (t) => {
  const f = await setup(t);
  await f.create('chat');
  await f.seed('chat', 'remote-old', { node_id: 'removed-node' });
  f.stopped.mock.restore();
  await assert.rejects(f.send('chat'), { code: 'SESSION_RECOVERY_REQUIRES_REVIEW' });
  assert.equal(f.backend.sessions.get('remote-old').status, 'unknown');
  assert.equal(f.launches.length, 0);
});

test('a changed resume binding still rejects after recovery rather than silently creating empty context', async (t) => {
  const f = await setup(t);
  await f.create('chat');
  await f.seed('chat', 'old');
  const raw = f.backend.db
    .prepare('SELECT agent_profile_json FROM agent_sessions WHERE id=?')
    .get('old')!;
  const snapshot = JSON.parse(String(raw.agent_profile_json));
  snapshot.executable = '/different-agent';
  f.backend.db
    .prepare('UPDATE agent_sessions SET agent_profile_json=? WHERE id=?')
    .run(JSON.stringify(snapshot), 'old');
  const response = await f.send('chat');
  assert.equal(response.turn.status, 'failed');
  assert.equal(response.turn.error.code, 'AGENT_PROFILE_CHANGED');
  assert.equal(f.launches.length, 0);
  assert.equal(f.backend.sessions.get('old').native_session_id, 'retained-native');
});

test('a successful branch head clears recovery from an older interruption, including Swarm reports', async t => {
  const f = await setup(t);
  for (const id of ['normal', 'sws_report']) {
    await f.create(id);
    await f.seed(id, 'old-' + id);
    assert.deepEqual((await f.get(id)).context_recovery, { available: true });
    await f.seed(id, 'success-' + id, { status: 'succeeded', result: { synthetic: true } });
    if (id === 'sws_report') f.backend.db.prepare('UPDATE conversation_turns SET context_json=? WHERE id=?')
      .run(JSON.stringify({ swarm: { swarm_id: 'swarm', role: 'coordinator', phase: 'report', is_followup_report: true } }), 'success-' + id);
    assert.deepEqual((await f.get(id)).context_recovery, { available: false, reason: 'later_turn_succeeded' });
    assert.equal(f.backend.sessions.get('old-' + id).status, 'unknown');
  }
  assert.equal(f.launches.length, 0);
});
