import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID, generateKeyPairSync, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import ssh2 from 'ssh2';
import { createFixture } from '../scripts/fixture.ts';
import { Host } from '../packages/p0-host/src/host.ts';
import { Backend } from '../packages/coordinator/src/backend.ts';
import { Nodes, remoteCommand, sshConnectionFailure } from '../packages/coordinator/src/nodes.ts';
import type { Procedure } from '../packages/coordinator/src/contracts.ts';
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('SSH diagnostics classify failures without returning arbitrary error payloads', () => {
  for (const [input, code] of [
    [{ level: 'client-authentication' }, 'SSH_AUTH_FAILED'],
    [{ level: 'client-timeout' }, 'SSH_TIMEOUT'],
    [{ code: 'ECONNREFUSED' }, 'SSH_CONNECTION_REFUSED'],
    [{ code: 'ENETUNREACH' }, 'SSH_NETWORK_UNREACHABLE'],
    [{ code: 'ECONNRESET' }, 'SSH_CONNECTION_RESET'],
    [{}, 'SSH_CONNECT_FAILED'],
  ] as const) {
    const result = sshConnectionFailure({ ...input, message: 'synthetic-private-payload' });
    assert.equal(result.code, code);
    assert.ok(!result.message.includes('synthetic-private-payload'));
  }
});
test(
  'Session lifecycle uses a synthetic local CLI: idempotency, events, completion, cancellation and grant revocation',
  { skip: process.platform !== 'win32', timeout: 30000 },
  async (t) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-session-'));
    const fixture = await createFixture(path.join(directory, 'fixture'));
    const host = await Host.open(fixture.config);
    await host.listen();
    const backend = new Backend(host);
    t.after(async () => {
      await backend.close();
      await host.close();
      assert.equal(await fs.realpath(directory), path.resolve(directory));
      assert.equal(path.dirname(directory), await fs.realpath(os.tmpdir()));
      assert.ok(path.basename(directory).startsWith('crossnode-session-'));
      await fs.rm(directory, { recursive: true });
    });
    const call = async (method: Procedure, params: Record<string, unknown> = {}) =>
      (
        (await backend.invoke({ api_version: '1', request_id: randomUUID(), method, params })) as {
          data: any;
        }
      ).data;
    const fake = path.join(directory, 'synthetic-cli.mjs');
    await fs.writeFile(
      fake,
      `import { createInterface } from 'node:readline';
const send = frame => console.log(JSON.stringify(frame));
const session_id = 'synthetic-native-session';
for await (const line of createInterface({input:process.stdin})) {
  const frame = JSON.parse(line);
  if (frame.type === 'control_request')
    send({type:'control_response',response:{subtype:'success',request_id:frame.request_id,response:{}}});
  if (frame.type !== 'user') continue;
  send({type:'system',subtype:'init',session_id});
  send({...frame, session_id});
  if (JSON.stringify(frame.message.content).includes('wait')) continue;
  send({type:'result',subtype:'success',session_id,is_error:false,result:'synthetic only'});
}`,
    );
    const grant = await call('grants.issue', {
      project_id: 'p0-workspace',
      session_id: 'synthetic-session',
      modes: ['read'],
    });
    const request = {
      id: 'synthetic-session',
      project_id: 'p0-workspace',
      node_id: 'local',
      grant_id: grant.id,
      provider: 'claude',
      prompt: 'synthetic',
      local_executable: process.execPath,
      local_executable_args: [fake],
      idempotency_key: 'synthetic-create',
      timeout_ms: 10000,
    };
    const first = await call('sessions.create', request);
    assert.ok(['accepted', 'preparing'].includes(first.status));
    assert.equal((await call('sessions.create', request)).id, first.id);
    await assert.rejects(call('sessions.create', { ...request, prompt: 'different' }), {
      code: 'IDEMPOTENCY_CONFLICT',
    });
    async function wait(id: string) {
      for (let i = 0; i < 100; i++) {
        const session = await call('sessions.get', { session_id: id });
        if (!['accepted', 'preparing', 'running', 'cancelling'].includes(session.status))
          return session;
        await pause(40);
      }
      throw new Error('Session test timed out');
    }
    const finished = await wait(first.id);
    assert.equal(finished.status, 'succeeded');
    assert.equal(finished.result.model_completion_is_test_evidence, false);
    assert.equal(finished.native_session_id, 'synthetic-native-session');
    assert.ok(
      (await call('sessions.events', { session_id: first.id })).some(
        (e: any) => e.kind === 'turn.finished',
      ),
    );
    assert.equal(host.store.revoked(grant.id), true);
    const resumedGrant = await call('grants.issue', {
      project_id: 'p0-workspace',
      session_id: 'resumed-session',
      modes: ['read'],
    });
    const resumed = await call('sessions.create', {
      ...request,
      id: 'resumed-session',
      grant_id: resumedGrant.id,
      idempotency_key: 'resumed-session',
      resume_from: first.id,
    });
    assert.equal((await wait(resumed.id)).status, 'succeeded');
    assert.equal(
      backend.db.prepare('SELECT runtime_directory FROM agent_sessions WHERE id=?').get(first.id)
        ?.runtime_directory,
      backend.db.prepare('SELECT runtime_directory FROM agent_sessions WHERE id=?').get(resumed.id)
        ?.runtime_directory,
    );
    await call('tasks.create', {
      project_id: 'p0-workspace',
      id: 'task-test',
      title: 'Verify task evidence',
    });
    await call('tasks.link_session', {
      task_id: 'task-test',
      session_id: first.id,
      role: 'builder',
    });
    const submitted = await call('tasks.handoff', {
      project_id: 'p0-workspace',
      id: 'handoff-test',
      task_id: 'task-test',
      source_session_id: first.id,
      summary: 'Synthetic runtime checked; no model quality claim.',
      operation_ids: [],
      risks: ['No real model call in this test'],
    });
    assert.equal(submitted.status, 'review_required');
    await assert.rejects(
      call('tasks.review', {
        task_id: 'task-test',
        expected_revision: submitted.revision - 1,
        accepted: true,
        note: 'stale review',
      }),
      { code: 'VERSION_CONFLICT' },
    );
    assert.equal(
      (
        await call('tasks.review', {
          task_id: 'task-test',
          expected_revision: submitted.revision,
          accepted: true,
          note: 'Accepted only the bounded protocol fixture',
        })
      ).status,
      'accepted',
    );
    const artifact = await call('artifacts.register', {
      project_id: 'p0-workspace',
      path: 'arithmetic.mjs',
    });
    await fs.writeFile(path.join(fixture.root, 'arithmetic.mjs'), 'later file contents');
    const captured = await call('artifacts.read', {
      project_id: 'p0-workspace',
      artifact_id: artifact.id,
    });
    assert.match(Buffer.from(captured.content, 'base64').toString(), /return a - b/);
    assert.equal(captured.hash, artifact.hash);
    const secondGrant = await call('grants.issue', {
      project_id: 'p0-workspace',
      session_id: 'cancel-session',
      modes: ['read'],
    });
    const second = await call('sessions.create', {
      ...request,
      id: 'cancel-session',
      grant_id: secondGrant.id,
      prompt: 'wait',
      idempotency_key: 'cancel-session',
    });
    for (
      let i = 0;
      i < 100 &&
      !(await call('sessions.events', { session_id: second.id })).some(
        (e: any) => e.kind === 'session.started',
      );
      i++
    )
      await pause(30);
    await call('sessions.cancel', { session_id: second.id });
    assert.equal((await wait(second.id)).status, 'cancelled');
    assert.equal(host.store.revoked(secondGrant.id), true);
  },
);

test(
  'SSH node authentication pins the host key; changed keys are rejected; credentials are not persisted',
  { timeout: 20000 },
  async (t) => {
    const key = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ format: 'pem', type: 'pkcs1' })
      .toString();
    const parsed = ssh2.utils.parseKey(key);
    if (parsed instanceof Error) throw parsed;
    const fingerprint =
      'SHA256:' +
      createHash('sha256').update(parsed.getPublicSSH()).digest('base64').replace(/=+$/, '');
    const clients = new Set<any>();
    const server = new ssh2.Server({ hostKeys: [key] }, (client) => {
      clients.add(client);
      client.on('error', () => {});
      client.on('close', () => clients.delete(client));
      client.on('authentication', (ctx) =>
        ctx.method === 'password' && ctx.password === 'synthetic-only'
          ? ctx.accept()
          : ctx.reject(),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const db = new DatabaseSync(':memory:'),
      nodes = new Nodes(db);
    t.after(async () => {
      nodes.close();
      for (const client of clients) client.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    });
    const config = {
      id: 'test',
      name: 'SSH fixture',
      host: '127.0.0.1',
      port: address.port,
      username: 'fixture',
      host_key_sha256: fingerprint,
      remote_root: '/tmp/crossnode-fixture',
      remote_node: '/usr/bin/node',
      remote_claude: '/usr/bin/claude',
    };
    nodes.register(config);
    assert.equal((await nodes.connect('test', { password: 'synthetic-only' })).connected, true);
    assert.ok(
      !String(
        db.prepare('SELECT config_json FROM nodes WHERE id=?').get('test')?.config_json,
      ).includes('synthetic-only'),
    );
    nodes.register({ ...config, id: 'changed', host_key_sha256: 'SHA256:' + 'A'.repeat(43) });
    await assert.rejects(nodes.connect('changed', { password: 'synthetic-only' }), {
      code: 'SSH_HOST_KEY_MISMATCH',
    });
    assert.equal(nodes.get('changed').connected, false);
    nodes.register({ ...config, id: 'wrong-password' });
    await assert.rejects(nodes.connect('wrong-password', { password: 'synthetic-wrong' }), {
      code: 'SSH_AUTH_FAILED',
    });
    assert.equal(nodes.get('wrong-password').connected, false);
    assert.match(remoteCommand(nodes.config('test'), ["a'b"]), /'a'\\''b'/);
  },
);
