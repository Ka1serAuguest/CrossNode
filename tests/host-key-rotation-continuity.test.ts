import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { dshResumeSnapshotHash } from '../packages/agent-host/src/dsh-resume-compatibility.ts';
import { test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { CrossnodeError } from '../packages/contracts/src/index.ts';
import { AgentProfiles } from '../packages/coordinator/src/agent-profiles.ts';
import { previewAgentProfile } from '../packages/coordinator/src/agent-runtime.ts';
import { ConversationRuntimes } from '../packages/coordinator/src/conversation-runtimes.ts';
import {
  Nodes,
  durableNodeRuntimeMatches,
  nodeRuntimeHash,
  publicNodeConfig,
} from '../packages/coordinator/src/nodes.ts';
import { Sessions } from '../packages/coordinator/src/sessions.ts';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function setupFixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  const nodes = new Nodes(db);
  const baseNode = {
    id: 'remote-vps',
    name: 'Remote VPS',
    host: '198.51.100.10',
    port: 22,
    username: 'root',
    execution_user: 'dev',
    host_key_sha256: 'SHA256:' + 'A'.repeat(43),
    remote_root: '/home/dev/crossnode',
    remote_node: '/home/dev/crossnode/node/bin/node',
    remote_claude: '/home/dev/.local/bin/claude',
    remote_codex: '/home/dev/.local/bin/codex',
  };
  nodes.register(baseNode);
  const profiles = new AgentProfiles(db);
  const profile = profiles.create({
    id: 'remote-claude',
    name: 'Remote Claude',
    node_id: baseNode.id,
    provider: 'claude',
    executable: baseNode.remote_claude,
  });
  const sessions = new Sessions(db, nodes, profiles);
  t.after(async () => {
    await sessions.close();
    await nodes.close();
    db.close();
  });

  const updateNode = (patch: Partial<typeof baseNode>, confirmIdentity = true) => {
    const { id, ...fields } = nodes.config(baseNode.id);
    return nodes.update({
      ...fields,
      ...patch,
      node_id: id,
      expected_revision: nodes.get(id).revision,
      confirm_identity_change: confirmIdentity,
    });
  };

  const seedCompletedSession = (sessionId: string, conversationId: string, directory: string) => {
    const config = nodes.config(baseNode.id);
    const snapshot = previewAgentProfile(profile, nodes);
    const now = new Date().toISOString();
    const runtimeHash = nodeRuntimeHash(config);
    db.prepare(
      `INSERT INTO agent_sessions(
        id,project_id,node_id,grant_id,provider,key,request_hash,request_json,status,
        native_session_id,created_at,updated_at,runtime_directory,node_runtime_hash,
        node_snapshot_json,agent_profile_json
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      sessionId,
      'project',
      baseNode.id,
      'grant-' + sessionId,
      'claude',
      sessionId,
      'fixture',
      '{}',
      'succeeded',
      'native-' + sessionId,
      now,
      now,
      directory,
      runtimeHash,
      JSON.stringify(publicNodeConfig(config)),
      JSON.stringify(snapshot),
    );
    const record = {
      session_id: sessionId,
      conversation_id: conversationId,
      project_id: 'project',
      node_id: baseNode.id,
      node_runtime_hash: runtimeHash,
      runtime_directory: directory,
      lease_sha256: 'a'.repeat(64),
      runner: config.remote_root + '/runtime-bundles/v1/crossnode-persistent-session.mjs',
      mcpScript: config.remote_root + '/runtime-bundles/v1/crossnode-mcp.mjs',
      native_session_id: 'native-' + sessionId,
      created_at: now,
    };
    db.prepare(
      `INSERT INTO session_durable_turns(session_id,node_id,record_json,binding_json,cursor_seq,cursor_offset,state,updated_at)
       VALUES(?,?,?,?,1,128,'settled',?)`,
    ).run(sessionId, baseNode.id, JSON.stringify(record), JSON.stringify({}), now);
    return { runtimeHash, record };
  };

  return { db, nodes, profiles, profile, sessions, baseNode, updateNode, seedCompletedSession };
}

test('Nodes.isConfirmedHostKeyRotation accepts owner-confirmed host-key-only rotations and rejects server swaps', (t) => {
  const f = setupFixture(t);
  const hashRev1 = nodeRuntimeHash(f.nodes.config(f.baseNode.id));

  // Rev 1 -> Rev 2: confirmed host_key_sha256-only rotation.
  f.updateNode({ host_key_sha256: 'SHA256:' + 'B'.repeat(43) });
  const hashRev2 = nodeRuntimeHash(f.nodes.config(f.baseNode.id));
  assert.notEqual(hashRev1, hashRev2);
  assert.equal(f.nodes.isConfirmedHostKeyRotation(f.baseNode.id, hashRev1), true);
  assert.equal(durableNodeRuntimeMatches(f.nodes, f.baseNode.id, hashRev1), true);

  // Rev 2 -> Rev 3: second confirmed host_key_sha256-only rotation (multi-hop).
  f.updateNode({ host_key_sha256: 'SHA256:' + 'C'.repeat(43) });
  assert.equal(f.nodes.isConfirmedHostKeyRotation(f.baseNode.id, hashRev1), true);
  assert.equal(f.nodes.isConfirmedHostKeyRotation(f.baseNode.id, hashRev2), true);

  // Synthetic uncommitted config with a different host key must NOT be accepted.
  const spoofed = { ...f.nodes.config(f.baseNode.id), host_key_sha256: 'SHA256:' + 'Z'.repeat(43) };
  assert.equal(f.nodes.isConfirmedHostKeyRotation(f.baseNode.id, hashRev2, { current: spoofed }), false);

  // Changing host and then changing it back must break host-key-only continuity.
  f.updateNode({ host: '203.0.113.99' });
  assert.equal(f.nodes.isConfirmedHostKeyRotation(f.baseNode.id, hashRev2), false);
  f.updateNode({ host: f.baseNode.host });
  assert.equal(f.nodes.isConfirmedHostKeyRotation(f.baseNode.id, hashRev2), false);
});

test('Sessions.create and retainedDurableRuntime allow resuming across a confirmed host-key-only rotation', async (t) => {
  const f = setupFixture(t);
  const dir = f.baseNode.remote_root + '/runtime-dev/session-original';
  f.seedCompletedSession('prior-session', 'chat-1', dir);

  // Rotate only host_key_sha256 with confirm_identity_change: true.
  f.updateNode({ host_key_sha256: 'SHA256:' + 'B'.repeat(43) });

  // Retained durable runtime lookup succeeds across confirmed host-key rotation.
  const retained = f.sessions.retainedDurableRuntime('chat-1', f.baseNode.id, dir);
  assert.ok(retained);
  assert.equal(retained.record.session_id, 'prior-session');

  // Sessions.create admits resume without AGENT_PROFILE_CHANGED or NODE_CONFIG_CHANGED.
  const admitted: string[] = [];
  t.mock.method(f.sessions as any, 'launch', async (args: any) => {
    admitted.push(args.id);
  });
  const host = {
    config: {
      workspace: { id: 'project' },
      state_dir: 'C:/synthetic',
      grants: [{ id: 'grant-resumed', session_id: 'resumed', expires_at: '2099-01-01T00:00:00Z', modes: ['read'] }],
    },
    closed: false,
    maintenance: false,
    store: { revoked: () => false, subscribeActivity: () => () => {} },
    shutdownHooks: new Set(),
    grantLifetime: () => ({ expires_at: '2099-01-01T00:00:00Z' }),
  };
  f.sessions.create(
    {
      id: 'resumed',
      project_id: 'project',
      grant_id: 'grant-resumed',
      agent_profile_id: f.profile.id,
      expected_profile_revision: 1,
      prompt: 'Continue after host key rotation',
      resume_from: 'prior-session',
      idempotency_key: 'resumed-key',
    },
    host as any,
  );
  await tick();
  assert.deepEqual(admitted, ['resumed']);

  // Now change remote_root: both retainedDurableRuntime and Sessions.create must reject.
  f.db.prepare("UPDATE agent_sessions SET status='succeeded' WHERE id='resumed'").run();
  f.updateNode({ remote_root: '/home/dev/other-root' });
  assert.throws(() => f.sessions.retainedDurableRuntime('chat-1', f.baseNode.id, dir), {
    code: 'NODE_CONFIG_CHANGED',
  });
  host.config.grants.push({
    id: 'grant-blocked',
    session_id: 'blocked',
    expires_at: '2099-01-01T00:00:00Z',
    modes: ['read'],
  });
  assert.throws(
    () =>
      f.sessions.create(
        {
          id: 'blocked',
          project_id: 'project',
          grant_id: 'grant-blocked',
          agent_profile_id: f.profile.id,
          expected_profile_revision: 1,
          prompt: 'Must reject after remote_root change',
          resume_from: 'prior-session',
          idempotency_key: 'blocked-key',
        },
        host as any,
      ),
    { code: 'AGENT_PROFILE_CHANGED' },
  );
});

for (const scenario of ['same', 'changed-route', 'unconfirmed'] as const)
  test('DSH rechecks rotation and native binding after reading resume evidence: ' + scenario, async t => {
    const f = setupFixture(t);
    const profile = f.profiles.create({ id: 'dsh', name: 'DSH', provider: 'dsh', node_id: f.baseNode.id, executable: '/usr/bin/dsh',
      model: 'model', model_provider: 'route', environment_keys: ['ROUTE_KEY'],
      native_config: { kind: 'dsh', home: '/native', profile: 'web', provider: 'route', provider_sha256: 'sha256:' + 'a'.repeat(64) },
      dsh: { home: '/controlled', profile: 'crossnode', provider: 'route' } });
    const previous = previewAgentProfile(profile, f.nodes);
    f.seedCompletedSession('prior-session', 'prior-chat', f.baseNode.remote_root + '/runtime-dev/prior');
    f.db.prepare("UPDATE agent_sessions SET provider='dsh',agent_profile_json=? WHERE id='prior-session'")
      .run(JSON.stringify(previous));
    f.updateNode({ host_key_sha256: 'SHA256:' + 'B'.repeat(43) });
    const current = previewAgentProfile(profile, f.nodes);
    const evidence = (snapshot: typeof previous) => ({ version: 1 as const, route: 'route', model: 'model',
      connection_hash: 'sha256:' + 'c'.repeat(64), model_hash: 'sha256:' + 'd'.repeat(64),
      effective_environment_keys: ['ROUTE_KEY'], reasoning_effort: null,
      snapshot_hash: dshResumeSnapshotHash(snapshot), source: 'current_pin' as const });
    t.mock.method(f.nodes, 'ensureConnected', async () => {});
    t.mock.method(f.nodes, 'exec', async () => {
      const channel = new EventEmitter();
      return Object.assign(channel, {
        stderr: new PassThrough(), close() {},
        end() {
          if (scenario === 'unconfirmed') t.mock.method(f.nodes, 'isConfirmedHostKeyRotation', () => false);
          const next = evidence(current);
          if (scenario === 'changed-route') next.connection_hash = 'sha256:' + 'f'.repeat(64);
          channel.emit('data', Buffer.from(JSON.stringify({
            execution_user: 'dev', previous: evidence(previous), current: next,
          })));
          channel.emit('close', 0);
        },
      });
    });
    let checked: Promise<void> | undefined;
    t.mock.method(f.sessions as any, 'launch', async (args: any, _host: unknown, state: any, snapshot: any) => {
      checked = (f.sessions as any).prepareResumeCompatibility(args, state, snapshot);
      await checked!.catch(() => {});
    });
    const host = {
      config: {
        workspace: { id: 'project' },
        state_dir: 'C:/synthetic',
        grants: [{ id: 'grant-resumed', session_id: 'resumed', expires_at: '2099-01-01T00:00:00Z', modes: ['read'] }],
      },
      closed: false,
      maintenance: false,
      store: { revoked: () => false, subscribeActivity: () => () => {} },
      shutdownHooks: new Set(),
      grantLifetime: () => ({ expires_at: '2099-01-01T00:00:00Z' }),
    };
    f.sessions.create(
      {
        id: 'resumed',
        project_id: 'project',
        grant_id: 'grant-resumed',
        agent_profile_id: profile.id,
        expected_profile_revision: 1,
        prompt: 'Continue after host key rotation',
        resume_from: 'prior-session',
        idempotency_key: 'resumed-key',
      },
      host as any,
    );
    await tick();
    assert.ok(checked);
    if (scenario === 'same') await checked;
    else await assert.rejects(checked, { code: 'AGENT_PROFILE_CHANGED' });
  });

test('ConversationRuntimes.closeConversation detaches an idle entry wedged after node config change without faking stop', async (t) => {
  const f = setupFixture(t);
  const pool = new ConversationRuntimes(f.nodes);
  t.after(() => pool.close());

  const oldHash = nodeRuntimeHash(f.nodes.config(f.baseNode.id));
  const lease = 'b'.repeat(48);
  const leaseSha = createHash('sha256').update(lease).digest('hex');
  const dir = f.baseNode.remote_root + '/runtime-dev/session-idle';
  let stoppedCallbacks = 0;
  pool.onOwnedDurableRuntimeStopped = () => {
    stoppedCallbacks++;
  };

  let closeAttempts = 0;
  const shutdown = () => {};
  const shutdownHooks = new Set([shutdown]);
  const entry: any = {
    key: 'chat-stuck',
    binding: 'old-binding',
    nodeBinding: oldHash,
    node: f.baseNode.id,
    provider: 'claude',
    host: { config: { workspace: { id: 'project' } }, shutdownHooks },
    directory: dir,
    lease,
    durable: true,
    lastSessionId: 'session-idle',
    durableTurn: {
      version: 1,
      conversation_id: 'chat-stuck',
      session_id: 'session-idle',
      project_id: 'project',
      node_id: f.baseNode.id,
      node_runtime_hash: oldHash,
      runtime_directory: dir,
      lease_sha256: leaseSha,
      runner: f.baseNode.remote_root + '/runner.mjs',
      mcpScript: f.baseNode.remote_root + '/mcp.mjs',
    },
    transport: {
      verifiesStop: true,
      close: async () => {
        closeAttempts++;
        if (nodeRuntimeHash(f.nodes.config(f.baseNode.id)) !== oldHash) {
          throw new CrossnodeError('NODE_CONFIG_CHANGED', 'The durable runtime node changed; ownership is retained.');
        }
        throw new CrossnodeError('RUNTIME_TERMINATION_UNCONFIRMED', 'SSH mismatch before update.');
      },
    },
    ready: Promise.resolve(),
    readyResolve: () => {},
    readyReject: () => {},
    alive: false,
    preparing: false,
    idleAt: Date.now(),
    shutdown,
  };
  (pool as any).entries.set(entry.key, entry);

  // Before node config update, a failed close retains the entry as RUNTIME_TERMINATION_UNCONFIRMED.
  await assert.rejects(pool.closeConversation(entry.key), { code: 'RUNTIME_TERMINATION_UNCONFIRMED' });
  assert.equal((pool as any).entries.has(entry.key), true);

  // After rotating host_key_sha256, closeConversation cleanly evicts the obsolete idle entry.
  f.updateNode({ host_key_sha256: 'SHA256:' + 'B'.repeat(43) });
  await pool.closeConversation(entry.key);
  assert.equal((pool as any).entries.has(entry.key), false);
  assert.equal(closeAttempts, 2);
  assert.equal(stoppedCallbacks, 0, 'detaching after node change must never fake remote stop confirmation');
  assert.equal(entry.stopConfirmed, false);
  assert.equal(shutdownHooks.has(shutdown), false);

  // retryInterruptedCleanup must return false (never true) when detached after node change.
  entry.closing = undefined;
  entry.stopConfirmed = undefined;
  (pool as any).entries.set(entry.key, entry);
  assert.equal(await pool.retryInterruptedCleanup('session-idle'), false);
  assert.equal((pool as any).entries.has(entry.key), false);
});
