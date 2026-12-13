import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { createFixture } from '../scripts/fixture.ts';
import { Host } from '../packages/p0-host/src/host.ts';
import { WorkbenchServer } from '../packages/workbench/server.ts';
import type {
  BackgroundTaskItem,
  BackgroundTasksListResult,
  BackgroundTaskStopResult,
} from '../packages/coordinator/src/background-tasks.ts';
import {
  categoryGlyphKind,
  formatBackgroundTasksCategorySummary,
  formatBackgroundTasksPillLabel,
  formatTaskStatusBadge,
  formatTaskTimingLabel,
  summarizeBackgroundTasks,
} from '../packages/workbench/src/lib-background-tasks.ts';

async function setupHarness(t: TestContext) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-bg-tasks-'));
  const fixtureA = await createFixture(path.join(directory, 'fixture-a'));
  const betaRoot = path.join(directory, 'beta-root');
  await fs.mkdir(betaRoot, { recursive: true });

  const hostA = await Host.open(fixtureA.config);
  await hostA.listen();
  const owner = new WorkbenchServer(hostA, {
    connectionServiceDirectory: path.join(directory, 'no-connections'),
  });
  owner.backend.teamService.scheduler.ports.availableSlots = () => 0;
  owner.backend.teamService.scheduler.tick = async () => {};

  t.after(async () => {
    await owner.close();
    await hostA.close();
    const real = await fs.realpath(directory);
    assert.equal(path.dirname(real), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(real).startsWith('crossnode-bg-tasks-'));
    await fs.rm(real, { recursive: true, force: true });
  });

  const { launch_url } = await owner.listen();
  const login = await fetch(launch_url, { redirect: 'manual' });
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]!;
  await login.body?.cancel();

  const call = async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
    const response = await fetch(owner.endpoint + '/api/v1/rpc', {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: owner.endpoint,
        'Content-Type': 'application/json',
        'X-Crossnode-Control': '1',
      },
      body: JSON.stringify({ api_version: '1', request_id: randomUUID(), method, params }),
    });
    const body = (await response.json()) as {
      ok: boolean;
      data?: T;
      error?: { code?: string; message?: string };
    };
    if (!body.ok) {
      throw Object.assign(new Error(body.error?.message ?? 'RPC failed'), {
        code: body.error?.code,
      });
    }
    return body.data as T;
  };

  await call('projects.register', {
    id: 'project-beta',
    name: 'Beta Service',
    root: betaRoot,
  });
  await call('projects.open', { project_id: 'project-beta' });
  const hostB = owner.backend.requireOpen('project-beta');

  await call('agent_profiles.create', {
    id: 'prof-cc',
    name: 'Claude Code',
    provider: 'claude',
    node_id: 'local',
    executable: process.execPath,
    model: 'claude-opus-4-6',
    web_search: 'disabled',
  });

  await call('agent_profiles.create', {
    id: 'prof-agy',
    name: 'Antigravity',
    provider: 'antigravity',
    node_id: 'local',
    executable: process.execPath,
    model: 'gemini-3.1-pro',
    web_search: 'disabled',
  });

  return {
    owner,
    backend: owner.backend,
    hostA,
    hostB,
    projectA: hostA.config.workspace.id,
    projectB: hostB.config.workspace.id,
    call,
  };
}

test('background_tasks.list starts empty and rejects unknown project_id cleanly', async (t) => {
  const { call } = await setupHarness(t);
  const initial = await call<BackgroundTasksListResult>('background_tasks.list', {});
  assert.deepEqual(initial.tasks, []);
  assert.ok(Number.isFinite(Date.parse(initial.generated_at)));

  await assert.rejects(
    () => call('background_tasks.list', { project_id: 'non-existent-project' }),
    (err: { code?: string }) => err.code === 'NOT_FOUND',
  );
});

test('background_tasks collects all 6 task families across projects, deduplicates Swarm sessions, sorts deterministically, and stops safely', async (t) => {
  const { backend, hostA, hostB, projectA, projectB, call } = await setupHarness(t);
  try {
  const mainGrantResp = await call<{ id?: string; grant?: { id: string } }>('grants.issue', { project_id: projectA, session_id: 'sess-main-turn', modes: ['read'] });
  const mainGrant = { id: mainGrantResp.grant?.id ?? mainGrantResp.id ?? 'local-owner' };

  // Create conversations in Project A and Project B.
  const createNamedConv = async (id: string, projectId: string, profileId: string, title: string) => {
    await call('conversations.create', {
      id,
      project_id: projectId,
      agent_profile_id: profileId,
      expected_profile_revision: 1,
    });
    backend.db.prepare('UPDATE conversations SET title=? WHERE id=?').run(title, id);
  };
  await createNamedConv('conv-main', projectA, 'prof-cc', '认证重构与监控迁移');
  await createNamedConv('conv-swarm-host', projectA, 'prof-agy', 'Swarm 回归巡检');
  await createNamedConv('conv-beta', projectB, 'prof-cc', 'Beta 接口联调');

  // 1) Service + Command (verify service operation_id is NOT duplicated as a raw command, and shell wrappers unwrap cleanly).
  const svcOp = hostA.store.create('local-owner', 'commands_start', 'svc-op-key', {
    executable: 'node',
    args: ['scripts/dev-server.mjs', '--port', '5173'],
  });
  hostA.store.db.prepare('UPDATE operations SET status=? WHERE id=?').run('running', svcOp.operation.id);
  backend.db
    .prepare(
      `INSERT INTO services(id, project_id, profile_id, url, max_duration_ms, operation_id, created_at, checkout_id)
       VALUES(?, ?, ?, ?, ?, ?, ?, 'primary')`,
    )
    .run(
      'web-dev',
      projectA,
      hostA.config.command_profiles[0]?.id ?? 'node-dev',
      'http://127.0.0.1:5173',
      300_000,
      svcOp.operation.id,
      '2026-12-13T07:10:00.000Z',
    );

  const cmdOp = hostA.store.create('local-owner', 'commands_exec', 'cmd-op-key', {
    executable: 'C:\\Windows\\System32\\cmd.exe',
    args: ['/d', '/s', '/c', 'npm run test:watch'],
    cwd: hostA.config.workspace.root,
  });
  hostA.store.db.prepare('UPDATE operations SET status=? WHERE id=?').run('running', cmdOp.operation.id);
  hostA.store.db
    .prepare('UPDATE operations SET created_at=? WHERE id=?')
    .run('2026-12-13T07:14:00.000Z', cmdOp.operation.id);
  let commandCancelled = false;
  (hostA.commands.running as Map<string, unknown>).set(cmdOp.operation.id, {
    output: () => '',
  });
  const origCancelCmd = hostA.commands.cancel.bind(hostA.commands);
  hostA.commands.cancel = async (opId: string) => {
    if (opId === cmdOp.operation.id) {
      commandCancelled = true;
      (hostA.commands.running as Map<string, unknown>).delete(opId);
      hostA.store.finish(opId, 'cancelled', null);
      return;
    }
    await origCancelCmd(opId);
  };

  // 2) Live model_turn (Project A), live compact (Project B), and detached remote durable turn (`reconnecting`).
  const insertSessionAndTurn = (opts: {
    sessionId: string;
    projectId: string;
    convId: string;
    provider: string;
    model: string;
    kind: string;
    control?: string;
    createdAt: string;
  }) => {
    backend.db
      .prepare(
        `INSERT INTO agent_sessions(
           id, project_id, node_id, grant_id, provider, key, request_hash, request_json, status, created_at, updated_at
         ) VALUES(?, ?, 'local', ?, ?, ?, ?, ?, 'running', ?, ?)`,
      )
      .run(
        opts.sessionId,
        opts.projectId,
        opts.sessionId === 'sess-main-turn' ? mainGrant.id : 'local-owner',
        opts.provider,
        'k-' + opts.sessionId,
        'rh-' + opts.sessionId,
        JSON.stringify({
          prompt: ' background run ',
          ...(opts.control ? { control: opts.control } : {}),
          runtime_options: { model: opts.model },
        }),
        opts.createdAt,
        opts.createdAt,
      );
    backend.db
      .prepare(
        `INSERT INTO conversation_turns(
           id, conversation_id, key, request_hash, text, status, kind, created_at, updated_at
         ) VALUES(?, ?, ?, ?, 'run', 'running', ?, ?, ?)`,
      )
      .run(
        opts.sessionId,
        opts.convId,
        'tk-' + opts.sessionId,
        'trh-' + opts.sessionId,
        opts.kind,
        opts.createdAt,
        opts.createdAt,
      );
    const brStore = (backend.conversations as unknown as { branchStore: { ensure(c: string): string; append(c: string, t: string): void } }).branchStore;
    brStore.ensure(opts.convId);
    if (opts.sessionId !== 'sess-durable-remote') brStore.append(opts.convId, opts.sessionId);
  };

  insertSessionAndTurn({
    sessionId: 'sess-main-turn',
    projectId: projectA,
    convId: 'conv-main',
    provider: 'claude',
    model: 'claude-opus-4-6',
    kind: 'message',
    createdAt: '2026-12-13T07:15:00.000Z',
  });
  let cancelledConversationId: string | null = null;
  const origCancelConv = backend.conversations.cancel.bind(backend.conversations);
  backend.conversations.cancel = (convId, opts) => {
    if (convId === 'conv-main') {
      cancelledConversationId = convId;
      (backend.sessions.live as Map<string, unknown>).delete('sess-main-turn');
      backend.db.prepare("UPDATE conversation_turns SET status='cancelled' WHERE id='sess-main-turn'").run();
      return backend.conversations.get(convId);
    }
    return origCancelConv(convId, opts);
  };
  (backend.sessions.live as Map<string, unknown>).set('sess-main-turn', {
    status: 'running',
    grant_id: mainGrant.id,
    cancelled: false,
    waiting_for_approval: false,
    waiting_for_input: false,
    host: hostA,
  });

  insertSessionAndTurn({
    sessionId: 'sess-beta-compact',
    projectId: projectB,
    convId: 'conv-beta',
    provider: 'claude',
    model: 'claude-opus-4-6',
    kind: 'compact',
    control: 'compact',
    createdAt: '2026-12-13T07:16:00.000Z',
  });
  (backend.sessions.live as Map<string, unknown>).set('sess-beta-compact', {
    status: 'running',
    cancelled: false,
    waiting_for_approval: false,
    waiting_for_input: false,
    host: hostB,
  });

  insertSessionAndTurn({
    sessionId: 'sess-durable-remote',
    projectId: projectA,
    convId: 'conv-main',
    provider: 'antigravity',
    model: 'gemini-3.1-pro',
    kind: 'message',
    createdAt: '2026-12-13T07:11:00.000Z',
  });
  backend.db
    .prepare(
      `INSERT INTO session_durable_turns(
         session_id, node_id, record_json, binding_json, cursor_seq, cursor_offset, state, detached_by_restart, updated_at
       ) VALUES(?, 'remote-1', ?, '{}', 0, 0, 'pending', 1, ?)`,
    )
    .run(
      'sess-durable-remote',
      JSON.stringify({ project_id: projectA, conversation_id: 'conv-main' }),
      '2026-12-13T07:11:30.000Z',
    );

  // 3) Swarm member whose `active_session_id` is ALSO in `sessions.live` (must deduplicate cleanly!) + Native subagent.
  insertSessionAndTurn({
    sessionId: 'sess-swarm-worker',
    projectId: projectA,
    convId: 'conv-swarm-host',
    provider: 'antigravity',
    model: 'gemini-3.1-pro',
    kind: 'message',
    createdAt: '2026-12-13T07:18:00.000Z',
  });
  (backend.sessions.live as Map<string, unknown>).set('sess-swarm-worker', {
    status: 'running',
    cancelled: false,
    waiting_for_approval: false,
    waiting_for_input: false,
    host: hostA,
  });

  const nowIso = '2026-12-13T07:18:00.000Z';
  backend.db
    .prepare(
      `INSERT INTO swarms(
         id, project_id, host_conversation_id, title, status,
         permission_ceiling, epoch_wake_limit, overview_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'active', 'workspace_full', 40, '{}', ?, ?)`,
    )
    .run('swarm-1', projectA, 'conv-swarm-host', '前端验证编队', nowIso, nowIso);

  backend.db
    .prepare(
      `INSERT INTO swarm_members(
         swarm_id, name, member_id, role, depth, origin, agent_profile_id, provider, node_id, model,
         permission, workspace_mode, checkout_id, conversation_id, active_session_id,
         member_state, runtime_state, created_at, updated_at
       ) VALUES (?, 'coordinator', 'mem-coord', 'coordinator', 0, 'host_conversation', 'prof-agy', 'antigravity', 'local', 'gemini-3.1-pro',
                 'workspace_full', 'inherit', 'primary', 'conv-swarm-host', NULL, 'waiting', 'warm', ?, ?)`,
    )
    .run('swarm-1', nowIso, nowIso);

  backend.db
    .prepare(
      `INSERT INTO swarm_members(
         swarm_id, name, member_id, role, depth, spawned_by, origin, agent_profile_id, provider, node_id, model,
         permission, workspace_mode, checkout_id, conversation_id, active_session_id,
         member_state, runtime_state, created_at, updated_at
       ) VALUES (?, 'verifier', 'mem-verifier', 'worker', 1, 'coordinator', 'autonomous_spawn', 'prof-agy', 'antigravity', 'local', 'gemini-3.1-pro',
                 'workspace_full', 'inherit', 'primary', 'conv-swarm-host', 'sess-swarm-worker', 'working', 'warm', ?, ?)`,
    )
    .run('swarm-1', nowIso, nowIso);

  // Native subagent record
  backend.subagents.update('sess-main-turn', {
    native_id: 'sub-explore-1',
    provider: 'claude',
    title: '检索 coordinator 后台引用',
    task: 'Search coordinator references',
    status: 'running',
    model: 'claude-haiku-4-5',
    activity: 'Grep packages/coordinator',
    can_stop: true,
    started_at: '2026-12-13T07:17:00.000Z',
  });

  // 4) Swarm schedules (one active soonest, one active later, one paused).
  const insertSchedule = (opts: {
    id: string;
    name: string;
    status: 'active' | 'paused';
    trigger: 'delay' | 'interval' | 'cron';
    intervalSec: number | null;
    cron: string | null;
    nextRunAt: string;
    isDaemon: number;
  }) => {
    backend.db
      .prepare(
        `INSERT INTO swarm_schedules(
           id, swarm_id, idempotency_key, request_hash, name, prompt, target_name, trigger,
           delay_seconds, interval_seconds, cron, status, run_count, max_runs, next_run_at,
           created_by, is_daemon, created_at, updated_at
         ) VALUES (?, 'swarm-1', ?, ?, ?, 'Check build health', 'verifier', ?,
                   NULL, ?, ?, ?, 2, 10, ?, 'coordinator', ?, ?, ?)`,
      )
      .run(
        opts.id,
        'idem-' + opts.id,
        'rhash-' + opts.id,
        opts.name,
        opts.trigger,
        opts.intervalSec,
        opts.cron,
        opts.status,
        opts.nextRunAt,
        opts.isDaemon,
        '2026-12-13T07:05:00.000Z',
        '2026-12-13T07:05:00.000Z',
      );
  };
  insertSchedule({
    id: 'sch-later',
    name: '每小时巡检',
    status: 'active',
    trigger: 'cron',
    intervalSec: null,
    cron: '0 * * * *',
    nextRunAt: '2026-12-13T08:00:00.000Z',
    isDaemon: 1,
  });
  insertSchedule({
    id: 'sch-soon',
    name: '健康心跳检查',
    status: 'active',
    trigger: 'interval',
    intervalSec: 30,
    cron: null,
    nextRunAt: '2026-12-13T07:20:25.000Z',
    isDaemon: 0,
  });
  insertSchedule({
    id: 'sch-paused',
    name: '夜间回归',
    status: 'paused',
    trigger: 'cron',
    intervalSec: null,
    cron: '30 2 * * *',
    nextRunAt: '2026-12-13T07:19:00.000Z',
    isDaemon: 1,
  });

  // 5) Managed browser surface (`waiting` due to human verification).
  let closedBrowserId: string | null = null;
  (backend.browsers.live as Map<string, unknown>).set('br-verify-1', {
    project_id: projectA,
    origin: 'https://github.com',
    navigation_mode: 'public',
    interaction: {
      state: () => ({
        title: 'GitHub · Sign in verification',
        url: 'https://github.com/sessions/two-factor',
        display_url: 'https://github.com/sessions/two-factor',
        attention: { reason: 'human_attention_required' },
      }),
    },
  });
  backend.db
    .prepare(
      `INSERT INTO browser_instances(id, project_id, origin, status, created_at)
       VALUES('br-verify-1', ?, 'https://github.com', 'running', '2026-12-13T07:17:30.000Z')`,
    )
    .run(projectA);
  const origBrowserClose = backend.browsers.close.bind(backend.browsers);
  backend.browsers.close = async (h, bId) => {
    if (bId === 'br-verify-1') {
      closedBrowserId = bId;
      (backend.browsers.live as Map<string, unknown>).delete(bId);
      return { closed: true };
    }
    return origBrowserClose(h, bId);
  };

  // 6) Global connection probe (`agentTests`).
  let cancelledAgentTestId: string | null = null;
  const origListAgentTests = backend.agentTests.listActive.bind(backend.agentTests);
  const origCancelAgentTest = backend.agentTests.cancel.bind(backend.agentTests);
  let fakeAgentTestActive = true;
  backend.agentTests.listActive = () =>
    fakeAgentTestActive
      ? [
          {
            id: 'atest-1',
            provider: 'antigravity',
            node_id: 'local',
            mode: 'inference',
            model: 'gemini-3.1-pro',
            state: 'running',
            created_at: '2026-12-13T07:16:30.000Z',
          } as ReturnType<typeof origListAgentTests>[number],
        ]
      : origListAgentTests();
  backend.agentTests.cancel = (id: string) => {
    if (id === 'atest-1') {
      cancelledAgentTestId = id;
      fakeAgentTestActive = false;
      return { id, state: 'cancelled' } as ReturnType<typeof origCancelAgentTest>;
    }
    return origCancelAgentTest(id);
  };

  // Query ALL projects (`background_tasks.list` with `{}`).
  const all = await call<BackgroundTasksListResult>('background_tasks.list', {});
  const ids = all.tasks.map((task) => task.id);

  // Deduplication check: `sess-swarm-worker` appears ONLY as `swarm_member:swarm-1:verifier`, NEVER as `session:...`!
  assert.ok(ids.includes('swarm_member:swarm-1:verifier'));
  assert.ok(!ids.includes(`session:${projectA}:sess-swarm-worker`));
  // Service deduplication check: `svcOp` appears ONLY as `service:<projectA>:web-dev`, NEVER as `command:<projectA>:<svcOp>`!
  assert.ok(ids.includes(`service:${projectA}:web-dev`));
  assert.ok(!ids.includes(`command:${projectA}:${svcOp.operation.id}`));

  // Verify unwrapped command title & multi-project visibility (`projectA` + `projectB` + global `agent_test`).
  const cmdTask = all.tasks.find((task) => task.id === `command:${projectA}:${cmdOp.operation.id}`)!;
  assert.ok(cmdTask);
  assert.equal(cmdTask.title, 'npm run test:watch');
  assert.equal(cmdTask.can_stop, true);

  const betaCompact = all.tasks.find((task) => task.id === `session:${projectB}:sess-beta-compact`)!;
  assert.ok(betaCompact);
  assert.equal(betaCompact.kind, 'compact');
  assert.equal(betaCompact.project_id, projectB);
  assert.equal(betaCompact.project_name, 'Beta Service');
  assert.match(betaCompact.subtitle ?? '', /^Beta Service · /);

  const durableRemote = all.tasks.find((task) => task.id === `session:${projectA}:sess-durable-remote`)!;
  assert.ok(durableRemote);
  assert.equal(durableRemote.status, 'reconnecting');

  const subagentTask = all.tasks.find((task) => task.kind === 'subagent')!;
  assert.ok(subagentTask);
  assert.equal(subagentTask.title, '检索 coordinator 后台引用');

  const browserTask = all.tasks.find((task) => task.id === `browser:${projectA}:br-verify-1`)!;
  assert.ok(browserTask);
  assert.equal(browserTask.status, 'waiting');
  assert.equal(browserTask.browser?.hostname, 'github.com');

  const connTask = all.tasks.find((task) => task.id === 'agent_test:atest-1')!;
  assert.ok(connTask);
  assert.equal(connTask.kind, 'connection');

  // Verify deterministic sort order:
  // 1) All live tasks come before scheduled/paused tasks, sorted newest `started_at` first.
  // 2) Active `scheduled` timers come before `paused` timers, sorted soonest `next_run_at` first (`sch-soon` before `sch-later`, then `sch-paused`).
  const firstScheduleIdx = all.tasks.findIndex((task) => task.kind === 'schedule');
  assert.ok(firstScheduleIdx > 0);
  for (let i = 0; i < firstScheduleIdx; i++) {
    assert.notEqual(all.tasks[i]!.status, 'scheduled');
    assert.notEqual(all.tasks[i]!.status, 'paused');
    if (i > 0) {
      assert.ok(
        Date.parse(all.tasks[i - 1]!.started_at!) >= Date.parse(all.tasks[i]!.started_at!),
        `live tasks must sort newest started_at first (${all.tasks[i - 1]!.id} vs ${all.tasks[i]!.id})`,
      );
    }
  }
  const scheduleIds = all.tasks.slice(firstScheduleIdx).map((task) => task.id);
  assert.deepEqual(scheduleIds, [
    'schedule:swarm-1:sch-soon',
    'schedule:swarm-1:sch-later',
    'schedule:swarm-1:sch-paused',
  ]);

  // Project-scoped filter `{ project_id: projectB }` returns ONLY Project B tasks (no Project A tasks or global probes).
  const onlyBeta = await call<BackgroundTasksListResult>('background_tasks.list', {
    project_id: projectB,
  });
  assert.deepEqual(
    onlyBeta.tasks.map((task) => task.id),
    [`session:${projectB}:sess-beta-compact`],
  );

  // Safe unified stop / pause / resume dispatch checks:
  // a) Rejects `pause` on non-schedule task
  await assert.rejects(
    () =>
      call('background_tasks.stop', {
        task_id: cmdTask.id,
        action: 'pause',
      }),
    (err: { code?: string }) => err.code === 'INVALID_REQUEST',
  );

  // b) Stops running command
  const stoppedCmd = await call<BackgroundTaskStopResult>('background_tasks.stop', {
    task_id: cmdTask.id,
  });
  assert.equal(stoppedCmd.stopped, true);
  assert.equal(commandCancelled, true);

  // c) Closes waiting browser tab
  const stoppedBrowser = await call<BackgroundTaskStopResult>('background_tasks.stop', {
    task_id: browserTask.id,
  });
  assert.equal(stoppedBrowser.stopped, true);
  assert.equal(closedBrowserId, 'br-verify-1');

  // d) Cancels connection probe and active conversation turn
  const stoppedProbe = await call<BackgroundTaskStopResult>('background_tasks.stop', {
    task_id: 'agent_test:atest-1',
  });
  assert.equal(stoppedProbe.stopped, true);
  assert.equal(cancelledAgentTestId, 'atest-1');

  const stoppedTurn = await call<BackgroundTaskStopResult>('background_tasks.stop', {
    task_id: `session:${projectA}:sess-main-turn`,
  });
  assert.equal(stoppedTurn.stopped, true);
  assert.equal(cancelledConversationId, 'conv-main');

  // e) Schedule pause -> resume -> cancel via `swarmService.ownerInvoke`
  const pausedRes = await call<BackgroundTaskStopResult>('background_tasks.stop', {
    task_id: 'schedule:swarm-1:sch-soon',
    action: 'pause',
  });
  assert.equal(pausedRes.action, 'pause');
  assert.equal(pausedRes.stopped, false);
  assert.equal(
    (backend.db.prepare('SELECT status FROM swarm_schedules WHERE id=?').get('sch-soon') as { status: string }).status,
    'paused',
  );

  const resumedRes = await call<BackgroundTaskStopResult>('background_tasks.stop', {
    task_id: 'schedule:swarm-1:sch-soon',
    action: 'resume',
  });
  assert.equal(resumedRes.action, 'resume');
  assert.equal(
    (backend.db.prepare('SELECT status FROM swarm_schedules WHERE id=?').get('sch-soon') as { status: string }).status,
    'active',
  );

  const cancelledSched = await call<BackgroundTaskStopResult>('background_tasks.stop', {
    task_id: 'schedule:swarm-1:sch-soon',
    action: 'stop',
  });
  assert.equal(cancelledSched.stopped, true);
  assert.equal(
    (backend.db.prepare('SELECT status FROM swarm_schedules WHERE id=?').get('sch-soon') as { status: string }).status,
    'cancelled',
  );
  } finally {
    (backend.sessions.live as Map<string, unknown>).clear();
    (backend.browsers.live as Map<string, unknown>).clear();
    (hostA.commands.running as Map<string, unknown>).clear();
  }
});

test('UI helpers format pill counts, timers, glyphs, status badges, and zero-task empty state cleanly', () => {
  const zh = (zhText: string) => zhText;
  const en = (_zhText: string, enText: string) => enText;

  // 0 tasks -> empty label + 0 summary
  assert.equal(formatBackgroundTasksPillLabel([], zh), '');
  assert.deepEqual(summarizeBackgroundTasks([]), {
    total: 0,
    liveCount: 0,
    activelyRunningCount: 0,
    waitingCount: 0,
    scheduledCount: 0,
    pausedCount: 0,
  });

  const baseMs = Date.parse('2026-12-13T07:20:00.000Z');
  const sampleTasks: BackgroundTaskItem[] = [
    {
      id: 'command:p1:op1',
      kind: 'command',
      status: 'running',
      title: 'npm run dev',
      subtitle: 'web',
      project_id: 'p1',
      project_name: 'App',
      started_at: '2026-12-13T07:18:42.000Z', // 1m 18s ago
      can_stop: true,
      navigation: { kind: 'services', project_id: 'p1' },
    },
    {
      id: 'browser:p1:b1',
      kind: 'browser',
      status: 'waiting',
      title: 'GitHub Login',
      subtitle: 'github.com',
      project_id: 'p1',
      project_name: 'App',
      started_at: '2026-12-13T07:19:51.000Z', // 9s ago
      can_stop: true,
      navigation: { kind: 'browser', project_id: 'p1', browser_id: 'b1' },
    },
    {
      id: 'schedule:s1:sch1',
      kind: 'schedule',
      status: 'scheduled',
      title: '心跳巡检 → @verifier',
      subtitle: 'every 30s · 1/10',
      project_id: 'p1',
      project_name: 'App',
      started_at: '2026-12-13T07:00:00.000Z',
      next_run_at: '2026-12-13T07:20:25.000Z', // 25s in future
      can_pause: true,
      can_stop: true,
      navigation: { kind: 'swarm', project_id: 'p1', swarm_id: 's1' },
    },
  ];

  // 2 live tasks + 1 scheduled -> pill reports "2 个运行中的任务" (liveCount) and activelyRunningCount = 1
  const summary = summarizeBackgroundTasks(sampleTasks);
  assert.equal(summary.total, 3);
  assert.equal(summary.liveCount, 2);
  assert.equal(summary.activelyRunningCount, 1);
  assert.equal(summary.waitingCount, 1);
  assert.equal(summary.scheduledCount, 1);
  assert.equal(formatBackgroundTasksPillLabel(sampleTasks, zh), '2 个运行中的任务');
  assert.equal(formatBackgroundTasksPillLabel(sampleTasks, en), '2 running tasks');

  // Scheduled-only tasks -> pill reports "{count} 个后台任务"
  const scheduledOnly = [sampleTasks[2]!];
  assert.equal(formatBackgroundTasksPillLabel(scheduledOnly, zh), '1 个后台任务');
  assert.equal(formatBackgroundTasksPillLabel(scheduledOnly, en), '1 background task');

  // Elapsed & countdown timers
  assert.equal(formatTaskTimingLabel(sampleTasks[0]!, baseMs, zh), '1m 18s');
  assert.equal(formatTaskTimingLabel(sampleTasks[1]!, baseMs, zh), '9s');
  assert.equal(formatTaskTimingLabel(sampleTasks[2]!, baseMs, zh), '25s 后');
  assert.equal(formatTaskTimingLabel(sampleTasks[2]!, baseMs, en), 'in 25s');
  assert.equal(
    formatTaskTimingLabel({ status: 'scheduled', started_at: null, next_run_at: '2026-12-13T07:19:59.000Z' }, baseMs, zh),
    '即将触发',
  );
  assert.equal(
    formatTaskTimingLabel({ status: 'paused', started_at: '2026-12-13T07:00:00.000Z', next_run_at: '2026-12-13T07:25:00.000Z' }, baseMs, zh),
    '',
  );

  // Category summaries, glyphs, and status badges
  assert.equal(formatBackgroundTasksCategorySummary(sampleTasks, zh), '命令 1 · 浏览器 1 · 定时 1');
  assert.equal(categoryGlyphKind('command'), 'terminal');
  assert.equal(categoryGlyphKind('service'), 'terminal');
  assert.equal(categoryGlyphKind('model_turn'), 'spark');
  assert.equal(categoryGlyphKind('compact'), 'spark');
  assert.equal(categoryGlyphKind('swarm_member'), 'diamond');
  assert.equal(categoryGlyphKind('subagent'), 'diamond');
  assert.equal(categoryGlyphKind('schedule'), 'clock');
  assert.equal(categoryGlyphKind('browser'), 'globe');
  assert.equal(categoryGlyphKind('connection'), 'transfer');
  assert.equal(categoryGlyphKind('workflow'), 'transfer');

  assert.equal(formatTaskStatusBadge('running', zh), null);
  assert.equal(formatTaskStatusBadge('scheduled', zh), null);
  assert.equal(formatTaskStatusBadge('waiting', zh), '等待处理');
  assert.equal(formatTaskStatusBadge('paused', zh), '已暂停');
  assert.equal(formatTaskStatusBadge('reconnecting', zh), '重连中');
  assert.equal(formatTaskStatusBadge('cancelling', zh), '停止中');
});

test('workbench UI and exported contracts wire BackgroundTasksIndicator with zero-footprint idle behavior', () => {
  const uiSource = readFileSync(
    new URL('../packages/workbench/src/ui-background-tasks.tsx', import.meta.url),
    'utf8',
  );
  const cssSource = readFileSync(
    new URL('../packages/workbench/src/styles-background-tasks.css', import.meta.url),
    'utf8',
  );
  const convSource = readFileSync(
    new URL('../packages/workbench/src/sessions/ConversationDetail.tsx', import.meta.url),
    'utf8',
  );
  const teamSource = readFileSync(
    new URL('../packages/workbench/src/ui-team-chat.tsx', import.meta.url),
    'utf8',
  );
  const sidebarSource = readFileSync(
    new URL('../packages/workbench/src/sessions/ConversationSidebar.tsx', import.meta.url),
    'utf8',
  );
  const schemaJson = readFileSync(
    new URL('../packages/contracts/generated/management-api.schema.json', import.meta.url),
    'utf8',
  );
  const openapiJson = readFileSync(
    new URL('../packages/contracts/generated/openapi.json', import.meta.url),
    'utf8',
  );

  // Zero-task 0px footprint contract + Escape / click-outside + debounced SSE refresh
  assert.match(uiSource, /if \(tasks\.length === 0\) return null;/);
  assert.match(uiSource, /event\.key === 'Escape'/);
  assert.match(uiSource, /document\.addEventListener\('pointerdown', onPointerDown, true\)/);
  assert.match(uiSource, /}, 400\);/);
  assert.match(uiSource, /}, 10_000\);/);
  assert.match(cssSource, /\.chat-empty-bg-bar:empty\s*\{\s*display:\s*none;/);

  // Mounted in all 3 workspace surfaces
  assert.match(convSource, /<BackgroundTasksIndicator projectId=\{project\.id\} \/>/);
  assert.match(teamSource, /<BackgroundTasksIndicator projectId=\{projectId\} \/>/);
  assert.match(sidebarSource, /<BackgroundTasksIndicator projectId=\{project\.id\} \/>/);

  // Exported schemas & OpenAPI include background_tasks.list and background_tasks.stop
  assert.match(schemaJson, /"background_tasks\.list"/);
  assert.match(schemaJson, /"background_tasks\.stop"/);
  assert.match(openapiJson, /background_tasks\.list/);
  assert.match(openapiJson, /background_tasks\.stop/);
});
