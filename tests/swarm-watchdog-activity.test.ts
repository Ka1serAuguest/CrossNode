import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import type { Grant } from '../packages/contracts/src/index.ts';
import type { Host } from '../packages/p0-host/src/host.ts';
import {
  SwarmService,
  type SwarmTurnDispatchContext,
} from '../packages/coordinator/src/swarm-service.ts';
import {
  SWARM_COORDINATOR_NAME,
  SwarmBoardRouter,
  SwarmStore,
  evaluateSwarmWatchdogTick,
} from '../packages/swarm/src/index.ts';

function createActivityHarness(options: {
  initialNowMs?: number;
  useRealSessionsCreate?: boolean;
} = {}) {
  let now = options.initialNowMs ?? Date.parse('2026-11-30T00:00:00.000Z');
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_sessions (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      runtime_directory TEXT,
      last_activity_at TEXT
    );
  `);

  const store = new SwarmStore(db, { now: () => new Date(now).toISOString() });
  const grants: Grant[] = [];
  const grantsById = new Map<string, Grant>();
  const dispatched: SwarmTurnDispatchContext[] = [];
  const sessionCreateInputs: Array<Record<string, unknown>> = [];
  const events: Array<{ kind: string; payload: Record<string, unknown> }> = [];
  let grantSeq = 0;

  const mockHost = {
    config: {
      workspace: { id: 'proj_act', root: 'D:/tmp/swarm-activity-test' },
      state_dir: 'D:/tmp/swarm-activity-test-state',
      grants,
    },
    files: { root: 'D:/tmp/swarm-activity-test', rootIdentity: 'mock_act' },
    runningCommandsForCheckout: () => 0,
    store: {
      db: new DatabaseSync(':memory:'),
      revoke: () => {},
      localGet: () => {
        throw new Error('NOT_FOUND');
      },
      reconciliation: () => null,
    },
    commands: { running: new Map() },
  } as unknown as Host;

  const profiles = new Map([
    [
      'prof_claude',
      {
        id: 'prof_claude',
        provider: 'claude' as const,
        node_id: 'local',
        model: 'claude-opus-4-6',
        reasoning_effort: 'high',
        revision: 1,
      },
    ],
    [
      'prof_codex',
      {
        id: 'prof_codex',
        provider: 'codex' as const,
        node_id: 'local',
        model: 'gpt-5.4',
        reasoning_effort: 'high',
        revision: 1,
      },
    ],
  ]);

  const service = new SwarmService(db, store, {
    host: () => mockHost,
    profiles: {
      get: (profileId: string) => {
        const p = profiles.get(profileId);
        if (!p) throw new Error('Profile not found: ' + profileId);
        return p as ReturnType<SwarmService['ports']['profiles']['get']>;
      },
    },
    sessions: {
      create: (input: unknown) => {
        sessionCreateInputs.push(input as Record<string, unknown>);
        return { id: String((input as { id?: unknown }).id ?? 'sess') } as never;
      },
      cancel: () => ({ id: 'cancelled', status: 'cancelled' }) as never,
      get: () => ({ id: 's' }) as never,
      live: new Map(),
    } as unknown as SwarmService['ports']['sessions'],
    resolveHostConversation: () => ({
      agent_profile_id: 'prof_claude',
      checkout_id: 'primary',
      model: 'claude-opus-4-6',
      reasoning_effort: 'high',
    }),
    issueGrant: async (input) => {
      const id = `grant_act_${++grantSeq}`;
      const grant: Grant = {
        id,
        token_hash: 'sha256:' + '0'.repeat(64),
        session_id: input.session_id,
        workspace_id: input.project_id,
        permission_mode: input.permission_mode,
        modes: input.modes,
        expires_at: new Date(now + 3600_000).toISOString(),
        command_profiles: [],
        browser_ids: [],
        visual_origins: [],
        artifact_ids: [],
        approval_tools: [],
        workspace_jailed: input.workspace_jailed,
        swarm: input.swarm,
        ...(input.native_permissions ? { native_permissions: input.native_permissions } : {}),
      };
      grants.push(grant);
      grantsById.set(id, grant);
      return { id };
    },
    hasUnlandedChanges: () => false,
    ...(options.useRealSessionsCreate
      ? {}
      : {
          dispatchTurn: async (ctx) => {
            dispatched.push(ctx);
            // Leave turn in-flight so watchdog & activity tracking can be exercised.
            return undefined;
          },
        }),
    nowMs: () => now,
    event: (kind, payload) => {
      events.push({ kind, payload });
    },
  });

  return {
    db,
    store,
    service,
    grantsById,
    dispatched,
    sessionCreateInputs,
    events,
    getNow: () => now,
    advanceMs: (deltaMs: number) => {
      now += deltaMs;
    },
  };
}

test('evaluateSwarmWatchdogTick skips @coordinator for SILENT_WORKING_HANG even after >360s', () => {
  const startMs = Date.parse('2026-11-30T00:00:00.000Z');
  const db = new DatabaseSync(':memory:');
  const store = new SwarmStore(db, { now: () => new Date(startMs).toISOString() });
  const created = store.createSwarm({
    project_id: 'proj_1',
    host_conversation_id: 'conv_1',
    title: 'Coord hang skip test',
    goal: 'Verify @coordinator never triggers self-hang notice',
    initial_prompt: 'Coordinate implementation safely',
    permission_ceiling: 'workspace_full',
    write_ceiling_confirmed: true,
    coordinator: {
      agent_profile_id: 'prof_claude',
      provider: 'claude',
      node_id: 'local',
      model: 'claude-opus-4-6',
      reasoning_effort: 'high',
      checkout_id: 'primary',
    },
  });
  store.updateMemberState(created.swarm.id, SWARM_COORDINATOR_NAME, {
    member_state: 'working',
    runtime_state: 'active',
    active_session_id: 'sws_coord_1',
  });
  store.spawnMembers(created.swarm.id, SWARM_COORDINATOR_NAME, {
    idempotency_key: 'spawn_impl_w1',
    name: 'impl-worker',
    brief: 'Implement feature',
    permission: 'workspace_full',
    workspace: 'inherit',
  });
  store.updateMemberState(created.swarm.id, 'impl-worker', {
    member_state: 'working',
    runtime_state: 'active',
    active_session_id: 'sws_worker_1',
  });

  const swarm = store.getSwarm(created.swarm.id);
  const members = store.listMembers(created.swarm.id);

  // Advance 400s (>360s hard threshold): @coordinator must be skipped, impl-worker must fire.
  const tick = evaluateSwarmWatchdogTick({
    swarm,
    members: members.map((member) => ({
      member,
      last_activity_ms: startMs,
      running_commands_count: 0,
    })),
    watchdog_state: null,
    last_board_activity_ms: startMs,
    now_ms: startMs + 400_000,
  });

  const hangActions = tick.actions.filter((a) => a.kind === 'report_silent_hang');
  assert.equal(
    hangActions.some((a) => a.member_name === SWARM_COORDINATOR_NAME),
    false,
    '@coordinator must never emit a self SILENT_WORKING_HANG alert',
  );
  assert.equal(
    hangActions.some((a) => a.member_name === 'impl-worker' && a.severity === 'hard'),
    true,
    'Non-coordinator working member must still trigger SILENT_WORKING_HANG',
  );
});

test('SwarmService.recordSessionActivity and agent_sessions.last_activity_at prevent false SILENT_WORKING_HANG while genuinely silent workers still trigger soft hang', async () => {
  const h = createActivityHarness();
  try {
    const startRes = (await h.service.ownerInvoke('swarm.start', {
      project_id: 'proj_act',
      host_conversation_id: 'conv_act',
      title: 'Watchdog Activity Test',
      goal: 'Verify live streaming prevents false kills',
      permission_ceiling: 'workspace_full',
      write_ceiling_confirmed: true,
      prompt: 'Coordinate impl and silent workers',
      idempotency_key: 'start_act_1',
    })) as { swarm: { id: string } };
    const swarmId = startRes.swarm.id;

    if (!h.dispatched.some((d) => d.member.name === SWARM_COORDINATOR_NAME)) {
      await h.service.dispatchMemberTurn(swarmId, SWARM_COORDINATOR_NAME);
    }
    const coordDispatch = h.dispatched.find((d) => d.member.name === SWARM_COORDINATOR_NAME)!;
    assert.ok(coordDispatch, 'Coordinator initial turn should be dispatched');
    const coordGrant = h.grantsById.get(coordDispatch.grant_id)!;

    await h.service.invoke(coordGrant, 'swarm_spawn', {
      idempotency_key: 'spawn_active_stream',
      name: 'active-worker',
      permission: 'workspace_full',
      workspace: 'inherit',
      brief: 'Stream tokens continuously for >200s',
    });
    await h.service.invoke(coordGrant, 'swarm_spawn', {
      idempotency_key: 'spawn_db_active',
      name: 'db-active-worker',
      permission: 'workspace_full',
      workspace: 'inherit',
      brief: 'Update agent_sessions.last_activity_at',
    });
    await h.service.invoke(coordGrant, 'swarm_spawn', {
      idempotency_key: 'spawn_silent',
      name: 'silent-worker',
      permission: 'workspace_full',
      workspace: 'inherit',
      brief: 'Actually hang with no activity',
    });

    h.service.settleTurn(
      swarmId,
      SWARM_COORDINATOR_NAME,
      coordDispatch.session_id,
      coordDispatch.grant_id,
      null,
      { outcome: 'succeeded' },
    );

    // Dispatch all three workers at T=0.
    await h.service.dispatchMemberTurn(swarmId, 'active-worker');
    await h.service.dispatchMemberTurn(swarmId, 'db-active-worker');
    await h.service.dispatchMemberTurn(swarmId, 'silent-worker');

    const activeDispatch = h.dispatched.find((d) => d.member.name === 'active-worker')!;
    const dbActiveDispatch = h.dispatched.find((d) => d.member.name === 'db-active-worker')!;
    const silentDispatch = h.dispatched.find((d) => d.member.name === 'silent-worker')!;
    assert.ok(activeDispatch && dbActiveDispatch && silentDispatch);

    // Insert agent_sessions rows at T=0 for db-active-worker and silent-worker.
    h.db
      .prepare(
        'INSERT INTO agent_sessions(id, status, runtime_directory, last_activity_at) VALUES(?, ?, ?, ?)',
      )
      .run(dbActiveDispatch.session_id, 'running', null, new Date(h.getNow()).toISOString());
    h.db
      .prepare(
        'INSERT INTO agent_sessions(id, status, runtime_directory, last_activity_at) VALUES(?, ?, ?, ?)',
      )
      .run(silentDispatch.session_id, 'running', null, new Date(h.getNow()).toISOString());

    // Advance 190s: active-worker emits streaming activity via recordSessionActivity,
    // and db-active-worker has fresh agent_sessions.last_activity_at; silent-worker stays silent.
    h.advanceMs(190_000);
    h.service.recordSessionActivity(activeDispatch.session_id);
    // Roster writes such as a deferred mention are not output from the worker.
    h.store.updateMemberState(swarmId, 'silent-worker', { pending_wake_seq: 1 });
    h.db
      .prepare('UPDATE agent_sessions SET last_activity_at = ? WHERE id = ?')
      .run(new Date(h.getNow()).toISOString(), dbActiveDispatch.session_id);

    // Advance another 20s (total elapsed = 210s since turn start, but only 20s since last activity).
    h.advanceMs(20_000);
    const tickResults = await h.service.runWatchdogTick(h.getNow());
    assert.equal(tickResults.length, 1);
    const hangActions = tickResults[0]!.actions.filter((a) => a.kind === 'report_silent_hang');

    assert.equal(
      hangActions.some((a) => a.member_name === 'active-worker'),
      false,
      'Worker with recent recordSessionActivity (<30s ago) must NOT trigger SILENT_WORKING_HANG after 210s',
    );
    assert.equal(
      hangActions.some((a) => a.member_name === 'db-active-worker'),
      false,
      'Worker with recent agent_sessions.last_activity_at (<30s ago) must NOT trigger SILENT_WORKING_HANG after 210s',
    );
    assert.equal(
      hangActions.some((a) => a.member_name === 'silent-worker' && a.severity === 'soft'),
      true,
      'Genuinely silent worker (>180s without events) MUST still trigger SILENT_WORKING_HANG (soft)',
    );
  } finally {
    await h.service.close();
  }
});

test('Swarm MCP tool calls refresh memberActivityMs and prevent false SILENT_WORKING_HANG', async () => {
  const h = createActivityHarness();
  try {
    const startRes = (await h.service.ownerInvoke('swarm.start', {
      project_id: 'proj_act',
      host_conversation_id: 'conv_mcp_act',
      title: 'MCP Activity Refresh Test',
      goal: 'Verify MCP tool invocations refresh liveness',
      permission_ceiling: 'workspace_full',
      write_ceiling_confirmed: true,
      prompt: 'Spawn worker',
      idempotency_key: 'start_mcp_1',
    })) as { swarm: { id: string } };
    const swarmId = startRes.swarm.id;
    if (!h.dispatched.some((d) => d.member.name === SWARM_COORDINATOR_NAME)) {
      await h.service.dispatchMemberTurn(swarmId, SWARM_COORDINATOR_NAME);
    }
    const coordDispatch = h.dispatched.find((d) => d.member.name === SWARM_COORDINATOR_NAME)!;
    const coordGrant = h.grantsById.get(coordDispatch.grant_id)!;

    await h.service.invoke(coordGrant, 'swarm_spawn', {
      idempotency_key: 'spawn_mcp_worker',
      name: 'mcp-worker',
      permission: 'workspace_full',
      workspace: 'inherit',
      brief: 'Read board periodically',
    });
    h.service.settleTurn(
      swarmId,
      SWARM_COORDINATOR_NAME,
      coordDispatch.session_id,
      coordDispatch.grant_id,
      null,
      { outcome: 'succeeded' },
    );

    await h.service.dispatchMemberTurn(swarmId, 'mcp-worker');
    const workerDispatch = h.dispatched.find((d) => d.member.name === 'mcp-worker')!;
    const workerGrant = h.grantsById.get(workerDispatch.grant_id)!;

    // Advance 190s, then call swarm_read_board (a non-posting MCP tool).
    h.advanceMs(190_000);
    await h.service.invoke(workerGrant, 'swarm_read_board', { limit: 10 });

    // Advance 20s more (210s since turn start, 20s since MCP tool call).
    h.advanceMs(20_000);
    const tickResults = await h.service.runWatchdogTick(h.getNow());
    const hangActions = tickResults[0]!.actions.filter((a) => a.kind === 'report_silent_hang');
    assert.equal(
      hangActions.some((a) => a.member_name === 'mcp-worker'),
      false,
      'Worker calling Swarm MCP tools must refresh liveness and avoid false SILENT_WORKING_HANG',
    );
  } finally {
    await h.service.close();
  }
});

test('handleSilentTurnEnd routes depth-2 helper back to spawned_by when wakeOriginMember is null, and settleTurn emits swarm.board.posted', async () => {
  const h = createActivityHarness();
  try {
    const startRes = (await h.service.ownerInvoke('swarm.start', {
      project_id: 'proj_act',
      host_conversation_id: 'conv_silent_route',
      title: 'Depth-2 Silent Fallback Test',
      goal: 'Verify depth-2 helper silent turn routes to spawned_by',
      permission_ceiling: 'workspace_full',
      write_ceiling_confirmed: true,
      prompt: 'Spawn worker and depth-2 helper',
      idempotency_key: 'start_silent_1',
    })) as { swarm: { id: string } };
    const swarmId = startRes.swarm.id;
    if (!h.dispatched.some((d) => d.member.name === SWARM_COORDINATOR_NAME)) {
      await h.service.dispatchMemberTurn(swarmId, SWARM_COORDINATOR_NAME);
    }
    const coordDispatch = h.dispatched.find((d) => d.member.name === SWARM_COORDINATOR_NAME)!;
    const coordGrant = h.grantsById.get(coordDispatch.grant_id)!;

    await h.service.invoke(coordGrant, 'swarm_spawn', {
      idempotency_key: 'spawn_parent_worker',
      name: 'parent-worker',
      permission: 'workspace_full',
      workspace: 'inherit',
      brief: 'Parent worker that spawns helper',
    });
    h.service.settleTurn(
      swarmId,
      SWARM_COORDINATOR_NAME,
      coordDispatch.session_id,
      coordDispatch.grant_id,
      null,
      { outcome: 'succeeded' },
    );

    // Spawn depth-2 helper from parent-worker.
    h.store.spawnMembers(swarmId, 'parent-worker', {
      idempotency_key: 'spawn_helper_1',
      name: 'helper-1',
      brief: 'Inspect files for parent-worker',
      permission: 'read_only',
      workspace: 'inherit',
    });

    // Direct router test: wakeOriginMember=null must route to member.spawned_by ('parent-worker').
    const router = new SwarmBoardRouter(h.store);
    const directFallback = router.handleSilentTurnEnd(
      swarmId,
      'helper-1',
      'Finished checking files without calling swarm_post',
      null,
      'direct_silent_helper_1',
    );
    assert.deepEqual(
      directFallback.message.mentions,
      ['parent-worker'],
      'Depth-2 helper silent fallback with null wakeOriginMember must mention spawned_by parent',
    );

    // Also verify SwarmService.settleTurn emits swarm.board.posted with kind=system_fallback.
    await h.service.dispatchMemberTurn(swarmId, 'helper-1');
    const helperDispatch = h.dispatched.find((d) => d.member.name === 'helper-1')!;
    h.events.length = 0;
    h.service.settleTurn(
      swarmId,
      'helper-1',
      helperDispatch.session_id,
      helperDispatch.grant_id,
      null,
      {
        outcome: 'succeeded',
        final_assistant_text: 'Silent follow-up answer from helper',
      },
    );

    const postedEvt = h.events.find(
      (e) => e.kind === 'swarm.board.posted' && e.payload.kind === 'system_fallback',
    );
    assert.ok(postedEvt, 'settleTurn must emit swarm.board.posted for system_fallback');
    assert.equal(postedEvt.payload.sender, null);
    assert.equal(postedEvt.payload.priority, 'normal');
    assert.equal(typeof postedEvt.payload.epoch, 'number');
  } finally {
    await h.service.close();
  }
});

test('read_only Claude Swarm worker omits native_controls to avoid interactive plan mode', async () => {
  const h = createActivityHarness({ useRealSessionsCreate: true });
  try {
    const startRes = (await h.service.ownerInvoke('swarm.start', {
      project_id: 'proj_act',
      host_conversation_id: 'conv_ro_claude',
      title: 'Read-only Claude Mode Test',
      goal: 'Verify read_only Claude worker omits native_controls',
      permission_ceiling: 'workspace_full',
      write_ceiling_confirmed: true,
      prompt: 'Spawn read-only Claude reviewer',
      idempotency_key: 'start_ro_claude_1',
    })) as { swarm: { id: string } };
    const swarmId = startRes.swarm.id;

    // Spawn a read_only Claude worker and dispatch its turn through sessions.create.
    h.store.spawnMembers(swarmId, SWARM_COORDINATOR_NAME, {
      idempotency_key: 'spawn_ro_claude_rev',
      name: 'claude-reviewer',
      brief: 'Review code in read_only mode without interactive plan mode',
      permission: 'read_only',
      workspace: 'inherit',
    });

    const beforeCount = h.sessionCreateInputs.length;
    await h.service.dispatchMemberTurn(swarmId, 'claude-reviewer');
    assert.equal(h.sessionCreateInputs.length, beforeCount + 1);
    const createdInput = h.sessionCreateInputs.at(-1)!;
    assert.equal(
      'native_controls' in createdInput,
      false,
      'read_only Claude Swarm worker must omit native_controls so Claude does not enter interactive plan mode',
    );
    const grant = h.grantsById.get(String(createdInput.grant_id))!;
    assert.equal(grant.permission_mode, 'read_only');
    assert.equal(grant.native_permissions, undefined);
  } finally {
    await h.service.close();
  }
});
