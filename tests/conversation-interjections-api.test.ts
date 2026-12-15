import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createFixture } from '../scripts/fixture.ts';
import { Host } from '../packages/p0-host/src/host.ts';
import { Backend } from '../packages/coordinator/src/backend.ts';
import { ManagedExtensions } from '../packages/coordinator/src/extensions.ts';

// Keep raw model input, but compare user delivery separately from the exact managed suffix.
const fixtureExtensionSuffix = ManagedExtensions.prototype.prompt({
  schema_version: 1, context: { project_id: 'interjection-fixture', session_id: 'interjection-fixture',
    provider: 'claude', disabled_extension_ids: [] },
  extensions: [], bindings: [], denied_ids: [], snapshot_hash: 'sha256:' + '0'.repeat(64),
});
assert.ok(fixtureExtensionSuffix.startsWith('\n\n[Workstation-assigned extensions]\n[]\n'));

const execution = { skip: process.platform !== 'win32', timeout: 30000 };
async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean, label: string, diagnostics?: () => unknown) {
  let observed: T | undefined;
  const end = Date.now() + 12000;
  while (Date.now() < end) {
    const value = await read();
    observed = value;
    if (ready(value)) return value;
    await delay(20);
  }
  throw new Error('Interjection integration fixture timed out: ' + label + '; last=' + JSON.stringify(observed) + '; scheduler=' + JSON.stringify(diagnostics?.()));
}
async function fixture(t: TestContext, provider: 'codex' | 'claude', nativeClaude = false) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-interjections-api-'));
  const f = await createFixture(path.join(directory, 'fixture'));
  const host = await Host.open(f.config);
  await host.listen();
  const log = path.join(directory, 'native.jsonl'),
    release = path.join(directory, 'release'),
    cli = path.join(directory, 'fake-cli.mjs');
  await fs.writeFile(
    cli,
    `
import fs from 'node:fs';import {randomUUID} from 'node:crypto';import {createInterface} from 'node:readline';
const emit=v=>process.stdout.write(JSON.stringify(v)+'\\n');
const log=v=>fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(v)+'\\n');
const release=${JSON.stringify(release)},nativeClaude=${JSON.stringify(nativeClaude)};let waiting;const admitted=[];
function finish(input,prompt){emit({type:'assistant',session_id:'claude-native',message:{id:'answer-after',content:[{type:'text',text:'Reply: '+prompt}]}});emit({type:'result',subtype:'success',is_error:false,session_id:'claude-native',uuid:randomUUID(),...(nativeClaude?{user_message_uuids:admitted,queued_turn_count:0}:{}),result:'Reply: '+prompt});}
setInterval(()=>{if(waiting&&fs.existsSync(release)){const [input,prompt]=waiting;waiting=undefined;fs.unlinkSync(release);finish(input,prompt);}},10).unref();
createInterface({input:process.stdin}).on('line',line=>{
 const input=JSON.parse(line);
 if(input.type==='control_request'){emit({type:'control_response',response:{subtype:'success',request_id:input.request_id,response:nativeClaude?{capabilities:['interrupt_receipt_v1','interrupt_cancel_queued_v1']}:{}}});return;}
 if(input.type==='user'){
  const prompt=typeof input.message.content==='string'?input.message.content:input.message.content.filter(b=>b.type==='text').map(b=>b.text).join('');
  const suffix=${JSON.stringify(fixtureExtensionSuffix)},withoutExt=prompt.endsWith(suffix)?prompt.slice(0,-suffix.length):prompt;
  const userPrompt=withoutExt.replace(/\\n\\n\\[Crossnode subagent policy\\][\\s\\S]*$/,'');
  log({method:'claude/prompt',prompt,userPrompt});admitted.push(input.uuid);emit({...input,session_id:'claude-native'});emit({type:'system',subtype:'init',session_id:'claude-native'});
  if(nativeClaude&&admitted.length>1){emit({type:'command_lifecycle',command_uuid:input.uuid,state:'queued',session_id:'claude-native'});emit({type:'command_lifecycle',command_uuid:input.uuid,state:'started',session_id:'claude-native'});emit({type:'assistant',session_id:'claude-native',message:{id:'answer-after',role:'assistant',content:[{type:'text',text:'Reply: '+prompt}]}});waiting=[input,prompt];return;}
  if(nativeClaude)emit({type:'assistant',session_id:'claude-native',message:{id:'answer-before',role:'assistant',content:[{type:'text',text:'Before interjection'}]}});
  if(prompt.startsWith('wait'))waiting=[input,prompt];else finish(input,prompt);return;
 }
 if(!input.id)return;log({method:input.method,params:input.params});let result={};
 if(input.method==='config/read')result={config:{}};
 if(input.method==='thread/start'||input.method==='thread/resume')result={thread:{id:'codex-thread'}};
 if(input.method==='turn/start')result={turn:{id:'codex-turn'}};
 if(input.method==='turn/steer')result={turnId:input.params.expectedTurnId};
 emit({id:input.id,result});
 if(input.method==='turn/steer')setTimeout(()=>emit({method:'turn/completed',params:{threadId:'codex-thread',turn:{id:'codex-turn',status:'completed'}}}),60);
});`,
  );
  const backend = new Backend(host, {
    connectionServiceDirectory: path.join(directory, 'service'),
  });
  const scheduler = backend.sessions.scheduler;
  const sample = scheduler.sample.bind(scheduler);
  // Interjection delivery is independent of the host machine's resource pressure.
  // Leave admission/queue policy intact and replace only this fixture's samples.
  scheduler.sample = (nodeId, value) => sample(nodeId, {
    ...value, cpu_percent: 0, available_bytes: 16 * 1024 ** 3,
  });
  t.after(async () => {
    await backend.close();
    await host.close();
    const resolved = await fs.realpath(directory);
    assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('crossnode-interjections-api-'));
    await fs.rm(resolved, { recursive: true, force: true });
  });
  const call = async (
    method: string,
    params: Record<string, unknown> = {},
    requestId = randomUUID(),
  ) =>
    (
      (await backend.invoke({ api_version: '1', request_id: requestId, method, params })) as {
        data: any;
      }
    ).data;
  await call('agent_profiles.create', {
    id: 'profile',
    name: 'Synthetic Agent',
    provider,
    node_id: 'local',
    executable: process.execPath,
    executable_args: [cli],
    web_search: 'disabled',
  });
  const chat = await call('conversations.create', {
    id: 'chat',
    project_id: f.config.workspace.id,
    agent_profile_id: 'profile',
    expected_profile_revision: 1,
  });
  const get = () => call('conversations.get', { conversation_id: chat.id });
  const send = async (id: string, text: string) =>
    call('conversations.send', {
      id,
      conversation_id: chat.id,
      expected_revision: (await get()).revision,
      text,
      idempotency_key: id,
    });
  const input = async (id: string, text: string) => ({
    id,
    conversation_id: chat.id,
    expected_revision: (await get()).revision,
    text,
    idempotency_key: id,
  });
  const record = (id: string) =>
    call('conversations.interjection.get', { conversation_id: chat.id, id });
  const history = async () => {
    const text = await fs.readFile(log, 'utf8').catch(() => '');
    return text.trim()
      ? text
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : [];
  };
  const done = (id: string) =>
    until(
      () => call('sessions.get', { session_id: id }),
      (s) =>
        !backend.sessions.live.has(id) &&
        ['succeeded', 'failed', 'cancelled', 'unknown'].includes(s.status),
      'execution cleanup',
      () => scheduler.status(),
    );
  return { backend, host, chat, call, get, send, input, record, history, done, release,
    wait: <T>(read: () => Promise<T>, ready: (value:T) => boolean, label:string) => until(read,ready,label,() => scheduler.status()) };
}

test(
  'Owner RPC uses the real persisted session snapshot to steer the already running Codex turn exactly once',
  execution,
  async (t) => {
    const f = await fixture(t, 'codex');
    const sent = await f.send('first-turn', 'hold the original turn');
    await f.wait(
      async () =>
        f.backend.sessions.conversationRuntimes.interjectionCapability(f.chat.id, sent.turn.id),
      (c) => c.supported,
      'native capability',
    );
    const persisted = f.backend.db
      .prepare('SELECT request_json,agent_profile_json FROM agent_sessions WHERE id=?')
      .get(sent.turn.id)!;
    assert.equal(JSON.parse(String(persisted.request_json)).expected_profile_revision, undefined);
    assert.equal(JSON.parse(String(persisted.agent_profile_json)).profile_revision, 1);
    const request = await f.input('one-interjection', 'also inspect the tests');
    const admitted = await f.call('conversations.interject', request);
    assert.equal(admitted.status, 'dispatching');
    const receipt = await f.wait(
      () => f.record(request.id),
      (row) => row.status !== 'dispatching',
      'native receipt',
    );
    assert.equal(receipt.status, 'accepted');
    assert.equal(receipt.delivery, 'current_turn');
    assert.equal(receipt.target_session_id, sent.turn.id);
    assert.equal(receipt.delivered_session_id, sent.turn.id);
    assert.equal((await f.done(sent.turn.id)).status, 'succeeded');
    assert.equal((await f.call('conversations.interject', request)).status, 'accepted');
    const calls = await f.history();
    assert.equal(calls.filter((c) => c.method === 'turn/start').length, 1);
    const steering = calls.filter((c) => c.method === 'turn/steer');
    assert.equal(steering.length, 1);
    assert.equal(steering[0].params.expectedTurnId, 'codex-turn');
    assert.equal(steering[0].params.input[0].text, request.text);
    assert.equal(f.backend.db.prepare('SELECT COUNT(*) n FROM agent_sessions').get()!.n, 1);
  },
);

test('Claude exposes the admitted input and its structured read boundary while the original execution is still running', execution, async t => {
  const f = await fixture(t, 'claude', true);
  assert.equal((await f.get()).branch_id,null,'empty chats need no eager branch state');
  const sent = await f.send('first-turn', 'wait for an interjection');
  const originalBranch=(await f.get()).branch_id;
  assert.match(originalBranch,/^branch-original-/,'the original identity is fixed before native execution');
  const messages = () => f.call('conversations.messages', { conversation_id: f.chat.id });
  await f.wait(messages, rows => rows[0]?.assistant_text === 'Before interjection', 'initial body');
  await f.wait(async () => f.backend.sessions.conversationRuntimes.interjectionCapability(f.chat.id, sent.turn.id),
    value => value.supported, 'Claude native input capability');
  const request = await f.input('native-input', 'include the new requirement');
  await f.call('conversations.interject', request);
  const receipt = await f.wait(() => f.record(request.id), row => row.status === 'accepted', 'Claude native receipt');
  assert.equal(receipt.branch_id,originalBranch);
  assert.equal((await f.get()).branch_id,originalBranch,'native input must not change the runtime branch owner');
  const rows = await f.wait(messages, page => page[0]?.assistant_output?.input_anchors?.length === 1, 'structured input read point');
  assert.equal((await f.get()).active_session_id, sent.turn.id);
  assert.equal(rows.length, 1, 'an interjection is not a new execution');
  assert.equal(rows[0].status, 'running');
  const readPoint = f.backend.db.prepare('SELECT seq,payload_json FROM session_events WHERE session_id=? ORDER BY seq')
    .all(sent.turn.id).find(row => {
      const native = JSON.parse(String(row.payload_json)).native;
      return native?.method === 'crossnode/interjectionProgress' && native.params?.state === 'started' &&
        native.params?.native_message_id === receipt.native_message_id;
    });
  assert.ok(readPoint);
  assert.deepEqual(rows[0].assistant_output.input_anchors, [{
    id: receipt.native_message_id, message_id: 'claude:answer-before', offset: 'Before interjection'.length,
    event_sequence: Number(readPoint.seq),
  }]);
  const inputs = await f.call('conversations.interjections', { conversation_id: f.chat.id });
  assert.equal(inputs[0].text, request.text);
  assert.equal(inputs[0].status, 'accepted');
  assert.equal(f.backend.db.prepare('SELECT COUNT(*) n FROM agent_sessions').get()!.n, 1);
  await fs.writeFile(f.release, 'release');
  assert.equal((await f.done(sent.turn.id)).status, 'succeeded');
  const final = (await messages())[0];
  assert.deepEqual(final.assistant_output.input_anchors, rows[0].assistant_output.input_anchors);
  assert.deepEqual(final.assistant_output.messages.map((part: any) => part.text),
    ['Before interjection', 'Reply: include the new requirement']);
});

test(
  'An older Claude queues until actual session cleanup and stopping pauses later queued input',
  execution,
  async (t) => {
    const f = await fixture(t, 'claude');
    const sent = await f.send('first-turn', 'wait for release');
    await f.wait(
      () => f.history(),
      (rows) => rows.some((row) => row.method === 'claude/prompt'),
      'Claude native prompt',
    );
    const request = await f.input('queued-input', 'next turn');
    assert.equal((await f.call('conversations.interject', request)).status, 'queued');
    let cleaning = false,
      unblock!: () => void;
    const cleanupGate = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const grant = (await f.call('sessions.get', { session_id: sent.turn.id })).grant_id;
    const revoke = f.host.revokeGrant.bind(f.host);
    t.mock.method(f.host, 'revokeGrant', async (id: string, reason?: string) => {
      if (id === grant && reason === 'session_finished') {
        cleaning = true;
        await cleanupGate;
      }
      return revoke(id, reason as any);
    });
    try {
      await fs.writeFile(f.release, 'release');
      await f.wait(async () => cleaning, Boolean, 'cleanup barrier');
      await f.backend.conversations.interjections.reconcile();
      assert.equal((await f.record(request.id)).status, 'queued');
      assert.equal((await f.history()).filter((row) => row.method === 'claude/prompt').length, 1);
    } finally {
      unblock();
    }
    await f.done(sent.turn.id);
    const delivered = await f.wait(
      () => f.record(request.id),
      (row) => row.status === 'accepted',
      'next-turn delivery',
    );
    assert.equal(delivered.delivery, 'next_turn');
    assert.notEqual(delivered.delivered_session_id, sent.turn.id);
    assert.equal((await f.done(delivered.delivered_session_id)).status, 'succeeded');
    assert.deepEqual(
      (await f.history())
        .filter((row) => row.method === 'claude/prompt')
        .map((row) => String(row.userPrompt ?? '').split('\n\n[Crossnode progress guidance]')[0]),
      ['wait for release', 'next turn'],
    );
    const stopped = await f.send('stopped-turn', 'wait until stopped');
    await f.wait(
      () => f.history(),
      (rows) => rows.some((row) => String(row.userPrompt ?? '').startsWith('wait until stopped')),
      'second waiting prompt',
    );
    const pending = await f.input('paused-input', 'must not run');
    await f.call('conversations.interject', pending);
    await f.call('conversations.cancel', { conversation_id: f.chat.id });
    await f.done(stopped.turn.id);
    await f.backend.conversations.interjections.reconcile();
    assert.equal((await f.record(pending.id)).status, 'paused');
    assert.equal(
      (await f.history()).some((row) => row.userPrompt === 'must not run'),
      false,
    );
  },
);

test(
  'Owner RPCs pause, edit, and send_now queued interjections cleanly over real Backend',
  execution,
  async (t) => {
    const f = await fixture(t, 'claude');
    await f.send('first-turn-edit', 'wait for edit');
    await f.wait(
      () => f.history(),
      (rows) => rows.some((row) => row.method === 'claude/prompt'),
      'first waiting prompt',
    );
    const req1 = await f.input('queued-first', 'initial first');
    const req2 = await f.input('queued-second', 'initial second');
    assert.equal((await f.call('conversations.interject', { ...req1, mode: 'queue' })).status, 'queued');
    assert.equal((await f.call('conversations.interject', { ...req2, mode: 'queue' })).status, 'queued');
    const paused = await f.call('conversations.interjection.pause', {
      conversation_id: f.chat.id,
      id: req2.id,
    });
    assert.equal(paused.status, 'paused');
    const edited = await f.call('conversations.interjection.edit', {
      conversation_id: f.chat.id,
      id: req2.id,
      text: 'edited urgent second',
      resume: false,
    });
    assert.equal(edited.text, 'edited urgent second');
    assert.equal(edited.status, 'paused');
    // Promote edited req2 with send_now: queues ahead of req1 without interrupting the active turn
    await f.call('conversations.interjection.send_now', {
      conversation_id: f.chat.id,
      id: req2.id,
      interrupt_if_unsteerable: true,
    });
    // Release the active turn naturally so promoted req2 drains ahead of req1
    await fs.writeFile(f.release, 'release');
    const delivered2 = await f.wait(
      () => f.record(req2.id),
      (row) => row.status === 'accepted',
      'promoted edited interjection delivered',
    );
    assert.equal((await f.done(delivered2.delivered_session_id)).status, 'succeeded');
    // Accepted interjection cannot be paused or edited
    await assert.rejects(
      () =>
        f.call('conversations.interjection.edit', {
          conversation_id: f.chat.id,
          id: req2.id,
          text: 'too late',
        }),
      { code: 'BUSY' },
    );
    await assert.rejects(
      () =>
        f.call('conversations.interjection.pause', {
          conversation_id: f.chat.id,
          id: req2.id,
        }),
      { code: 'BUSY' },
    );
    const delivered1 = await f.wait(
      () => f.record(req1.id),
      (row) => row.status === 'accepted',
      'earlier queued interjection drained next',
    );
    assert.equal((await f.done(delivered1.delivered_session_id)).status, 'succeeded');
    assert.deepEqual(
      (await f.history())
        .filter((row) => row.method === 'claude/prompt')
        .map((row) => String(row.userPrompt ?? '').split('\n\n[Crossnode progress guidance]')[0]),
      ['wait for edit', 'edited urgent second', 'initial first'],
    );
  },
);

test(
  'mode steer alone queues without cancelling an unsteerable active turn over real Backend',
  execution,
  async (t) => {
    const f = await fixture(t, 'claude');
    const first = await f.send('wait-steer-no-cancel', 'wait before steer');
    await f.wait(
      () => f.history(),
      (rows) => rows.some((row) => row.method === 'claude/prompt'),
      'first waiting prompt',
    );
    const steerReq = await f.input('steer-queued', 'follow up without cancel');
    const submitted = await f.call('conversations.interject', { ...steerReq, mode: 'steer' });
    assert.equal(submitted.status, 'queued');
    // Active turn must still be running, not cancelled
    const activeTurn = await f.call('sessions.get', { session_id: first.turn.id });
    assert.equal(activeTurn.status, 'running');
    // Releasing the active turn lets it succeed and then drains the steered follow-up
    await fs.writeFile(f.release, 'release');
    assert.equal((await f.done(first.turn.id)).status, 'succeeded');
    const delivered = await f.wait(
      () => f.record(steerReq.id),
      (row) => row.status === 'accepted',
      'steered interjection drained after natural turn completion',
    );
    assert.equal((await f.done(delivered.delivered_session_id)).status, 'succeeded');
    assert.deepEqual(
      (await f.history())
        .filter((row) => row.method === 'claude/prompt')
        .map((row) => String(row.userPrompt ?? '').split('\n\n[Crossnode progress guidance]')[0]),
      ['wait before steer', 'follow up without cancel'],
    );
  },
);
