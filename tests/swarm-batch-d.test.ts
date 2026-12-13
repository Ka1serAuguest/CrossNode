import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import type { Grant } from '../packages/contracts/src/index.ts';
import type { Host } from '../packages/p0-host/src/host.ts';
import { CheckoutLeases } from '../packages/coordinator/src/checkout-leases.ts';
import { ExecutionScheduler } from '../packages/coordinator/src/execution-scheduler.ts';
import {
  SwarmService,
  type SwarmTurnDispatchContext,
} from '../packages/coordinator/src/swarm-service.ts';
import {
  SWARM_COORDINATOR_NAME,
  SwarmStore,
  type SwarmRestartLocalProcessProof,
} from '../packages/swarm/src/index.ts';

function createBatchDHarness(options: {
  initialNowMs?: number;
  verifyLocalStopped?: (input: {
    session_id: string;
    member: { name: string };
    runtime_directory: string | null;
  }) => Promise<SwarmRestartLocalProcessProof>;
  resolveAccountIdentity?: (profileId: string) => string | null;
} = {}) {
  let now = options.initialNowMs ?? Date.parse('2026-11-29T00:00:00.000Z');
  const db = new DatabaseSync(':memory:');
  // Minimal Coordinator tables for durable turn & session lookup during recovery tests.
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_sessions (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      runtime_directory TEXT
    );
    CREATE TABLE IF NOT EXISTS session_durable_turns (
      session_id TEXT PRIMARY KEY,
      state TEXT NOT NULL
    );
  `);
  const opsDb = new DatabaseSync(':memory:');
  opsDb.exec(`
    CREATE TABLE operations (
      id TEXT PRIMARY KEY,
      grant_id TEXT NOT NULL,
      tool TEXT NOT NULL,
      status TEXT NOT NULL,
      result_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  // The store must share the harness clock: real wall-clock timestamps drift past the fixed
  // start time and make the watchdog's idle maths negative.
  const store = new SwarmStore(db, { now: () => new Date(now).toISOString() });
  const checkoutLeases = new CheckoutLeases(db);
  const scheduler = new ExecutionScheduler(db, {
    now: () => now,
    monotonicNow: () => now,
    pumpIntervalMs: 60_000,
  });

  const grants: Grant[] = [];
  const grantsById = new Map<string, Grant>();
  const revokedGrants = new Set<string>();
  const reconciledOps = new Set<string>();
  const busyCheckouts = new Set<string>();
  const runningCmdsByGrant = new Map<string, number>();
  const runningCmdsByCheckout = new Map<string, number>();
  const dispatched: SwarmTurnDispatchContext[] = [];
  const events: Array<{ kind: string; payload: Record<string, unknown> }> = [];
  let grantSeq = 0;

  const mockHost = {
    config: {
      workspace: { id: 'proj_d', root: 'D:/tmp/swarm-batch-d' },
      state_dir: 'D:/tmp/swarm-batch-d-state',
      grants,
    },
    files: { root: 'D:/tmp/swarm-batch-d', rootIdentity: 'mock_d' },
    isCheckoutBusy: (checkoutId: string) => busyCheckouts.has(checkoutId),
    runningCommandActivity: (id: string) => ({ count: runningCmdsByGrant.get(id) ?? 0,
      lastOutputMs: runningCmdsByGrant.has(id) ? now : 0 }),
    runningCommandsForCheckout: (checkoutId: string) => runningCmdsByCheckout.get(checkoutId) ?? 0,
    store: {
      db: opsDb,
      revoke: (id: string) => {
        revokedGrants.add(id);
      },
      localGet: (id: string) => {
        const row = opsDb.prepare('SELECT * FROM operations WHERE id = ?').get(id) as
          | Record<string, unknown>
          | undefined;
        if (!row) throw new Error('NOT_FOUND');
        return {
          id: String(row.id),
          grant_id: String(row.grant_id),
          tool: String(row.tool),
          status: String(row.status),
          result: row.result_json ? JSON.parse(String(row.result_json)) : null,
          created_at: String(row.created_at),
          updated_at: String(row.updated_at),
        };
      },
      reconciliation: (id: string) => (reconciledOps.has(id) ? { operation_id: id } : null),
    },
    commands: { running: new Map() },
  } as unknown as Host;

  const profiles = new Map([
    [
      'prof_claude_1',
      {
        id: 'prof_claude_1',
        provider: 'claude' as const,
        node_id: 'local',
        model: 'claude-opus-4-6',
        reasoning_effort: 'high',
        revision: 1,
      },
    ],
    [
      'prof_claude_2',
      {
        id: 'prof_claude_2',
        provider: 'claude' as const,
        node_id: 'local',
        model: 'claude-sonnet-4-6',
        reasoning_effort: 'high',
        revision: 1,
      },
    ],
    [
      'prof_codex_remote',
      {
        id: 'prof_codex_remote',
        provider: 'codex' as const,
        node_id: 'ssh-us-8',
        model: 'gpt-5.4',
        reasoning_effort: 'high',
        revision: 1,
      },
    ],
  ]);

  const service = new SwarmService(db, store, {
    host: () => mockHost,
    profiles: {
      get: (id: string) => profiles.get(id) as ReturnType<SwarmService['ports']['profiles']['get']>,
    },
    sessions: {
      create: () => {
        throw new Error('Mock dispatchTurn intercepts sessions.create');
      },
      cancel: (sid: string) => ({ id: sid, status: 'cancelled' }) as never,
      get: () => ({ id: 's' }) as never,
    },
    checkoutLeases,
    scheduler,
    resolveHostConversation: () => ({
      agent_profile_id: 'prof_claude_1',
      checkout_id: 'primary',
      model: 'claude-opus-4-6',
      reasoning_effort: 'high',
    }),
    readWorkspaceSnapshot: async (_projectId, checkoutId) => ({
      checkout_id: checkoutId,
      is_git: true,
      branch: 'main',
      head_oid: 'a'.repeat(40),
      tree_oid: 'a'.repeat(40),
      dirty_files: [],
    }),
    issueGrant: async (input) => {
      const id = `grant_d_${++grantSeq}`;
      const grant: Grant = {
        id,
        token_hash: '0'.repeat(64),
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
      };
      grants.push(grant);
      grantsById.set(id, grant);
      return { id };
    },
    verifyLocalStopped: options.verifyLocalStopped,
    resolveAccountIdentity:
      options.resolveAccountIdentity ??
      ((profileId) =>
        profileId === 'prof_claude_1'
          ? 'acct-claude-1'
          : profileId === 'prof_claude_2'
            ? 'acct-claude-2'
            : 'acct-codex-us8'),
    nowMs: () => now,
    event: (kind, payload) => {
      events.push({ kind, payload });
    },
    dispatchTurn: async (ctx) => {
      dispatched.push(ctx);
      return undefined;
    },
  });

  return {
    db,
    opsDb,
    store,
    checkoutLeases,
    scheduler,
    service,
    dispatched,
    events,
    revokedGrants,
    reconciledOps,
    busyCheckouts,
    runningCmdsByGrant,
    runningCmdsByCheckout,
    getGrant: (id: string) => grantsById.get(id)!,
    getNow: () => now,
    advanceNow: (ms: number) => {
      now += ms;
    },
    close: async () => {
      await service.close();
      scheduler.close();
      db.close();
      opsDb.close();
    },
  };
}

test('Batch D Gate 1: SSH disconnect/reconnect preserves working state with zero duplicate wakes & restores durable checkout lease', async (t) => {
  const h = createBatchDHarness();
  t.after(h.close);

  const snap = (await h.service.ownerInvoke('swarm.start', {
    project_id: 'proj_d',
    host_conversation_id: 'conv_1',
    prompt: 'Coordinate remote US-8 worker',
    permission_ceiling: 'workspace_full',
    write_ceiling_confirmed: true,
    idempotency_key: 'start_d1',
    authorized_slots: [
      {
        slot_id: 'slot_us8',
        agent_profile_id: 'prof_codex_remote',
        provider: 'codex',
        node_id: 'ssh-us-8',
        model: 'gpt-5.4',
        reasoning_effort: 'high',
        max_instances: 1,
        display_label: 'Codex US-8',
      },
    ],
  })) as { swarm: { id: string } };
  const swarmId = snap.swarm.id;

  await h.service.dispatchMemberTurn(swarmId, SWARM_COORDINATOR_NAME);
  const coordCtx = h.dispatched[0]!;
  const coordGrant = h.getGrant(coordCtx.grant_id);
  assert.equal(coordCtx.scheduling_priority, 'P1', 'Coordinator must schedule at P1');

  await h.service.invoke(coordGrant, 'swarm_spawn', {
    idempotency_key: 'sp_us8',
    name: 'worker-us8',
    brief: 'Run heavy build on US-8',
    permission: 'workspace_full',
    workspace: 'worktree',
    authorized_slot_id: 'slot_us8',
  });
  h.service.settleTurn(swarmId, SWARM_COORDINATOR_NAME, coordCtx.session_id, coordCtx.grant_id, null, {
    outcome: 'succeeded',
  });
  await h.service.dispatchMemberTurn(swarmId, 'worker-us8');
  const us8Ctx = h.dispatched.find((d) => d.member.name === 'worker-us8')!;
  assert.equal(us8Ctx.scheduling_priority, 'P3', 'Regular worker must schedule at P3');
  const dispatchCountBefore = h.dispatched.filter((d) => d.member.name === 'worker-us8').length;

  // Simulate SSH transient disconnect -> runtime_state='reconnecting', member_state stays 'working'!
  h.service.handleDurableConnectionChanged(us8Ctx.session_id, false);
  const reconnecting = h.store.getMember(swarmId, 'worker-us8');
  assert.equal(reconnecting.member_state, 'working');
  assert.equal(reconnecting.runtime_state, 'reconnecting');

  // Even if another wake arrives or Watchdog ticks past 10 minutes, ZERO duplicate wake is dispatched!
  await h.service.dispatchMemberTurn(swarmId, 'worker-us8');
  h.advanceNow(600_000);
  const tickRes = await h.service.runWatchdogTick();
  assert.equal(tickRes[0]!.healthy_reasons.includes('reconnecting_durable_member'), true);
  assert.equal(
    tickRes[0]!.actions.some((a) => a.kind === 'report_silent_hang' && a.member_name === 'worker-us8'),
    false,
    'Reconnecting durable worker must NEVER trigger silent-hang alert',
  );
  assert.equal(
    h.dispatched.filter((d) => d.member.name === 'worker-us8').length,
    dispatchCountBefore,
    'SSH disconnect must NEVER trigger duplicate wake',
  );

  // Reconnect returns to active cleanly with zero duplicate turn.
  h.service.handleDurableConnectionChanged(us8Ctx.session_id, true);
  assert.equal(h.store.getMember(swarmId, 'worker-us8').runtime_state, 'active');
  assert.equal(h.dispatched.filter((d) => d.member.name === 'worker-us8').length, dispatchCountBefore);

  // Simulate Coordinator restart with surviving durable turn + checkout write lease!
  const physicalKey = 'phys_wt_us8';
  h.store.updateMemberState(swarmId, 'worker-us8', { physical_checkout_key: physicalKey });
  h.db
    .prepare("INSERT INTO session_durable_turns(session_id, state) VALUES(?, 'pending')")
    .run(us8Ctx.session_id);
  const leaseAcq = h.checkoutLeases.tryAcquire({
    physical_checkout_key: physicalKey,
    project_id: 'proj_d',
    checkout_id: reconnecting.checkout_id,
    checkout_generation: 1,
    owner_kind: 'session',
    owner_id: us8Ctx.session_id,
  });
  assert.equal(leaseAcq.ok, true);

  // Register recovered session in scheduler and attach checkout lease guardrail.
  const releaseRecovered = h.scheduler.trackRecovered({
    id: us8Ctx.session_id,
    project_id: 'proj_d',
    node_id: 'ssh-us-8',
    provider: 'codex',
    runtime: 'codex:remote',
    priority: 'P3',
    is_swarm_worker: true,
  });
  assert.equal(
    h.scheduler.attachRecoveredCheckoutLease(us8Ctx.session_id, {
      checkout_physical_key: physicalKey,
      checkout_access: 'write',
      lease_epoch: leaseAcq.ok ? leaseAcq.lease.lease_epoch : 1,
    }),
    true,
  );

  const recovery = await h.service.recoverProject('proj_d');
  assert.equal(recovery.durable_reconnecting.length, 1);
  assert.equal(recovery.durable_reconnecting[0]!.member_name, 'worker-us8');
  assert.equal(h.store.getMember(swarmId, 'worker-us8').runtime_state, 'reconnecting');
  assert.equal(h.checkoutLeases.byPhysicalKey(physicalKey)?.owner_id, us8Ctx.session_id);

  // A competing writer on the SAME physical checkout key is blocked while another worktree proceeds!
  const ac = new AbortController();
  let blockedReason = '';
  const blockedPromise = h.scheduler.acquire(
    {
      id: 'competing_writer',
      project_id: 'proj_d',
      node_id: 'local',
      provider: 'claude',
      runtime: 'claude:other',
      checkout_physical_key: physicalKey,
      checkout_access: 'write',
      priority: 'P1',
    },
    ac.signal,
    (reason) => {
      blockedReason = reason;
    },
  );
  const releaseOtherWt = await h.scheduler.acquire(
    {
      id: 'other_wt_writer',
      project_id: 'proj_d',
      node_id: 'local',
      provider: 'claude',
      runtime: 'claude:other2',
      checkout_physical_key: 'phys_wt_other',
      checkout_access: 'write',
      priority: 'P1',
    },
    new AbortController().signal,
  );
  assert.equal(blockedReason, 'CHECKOUT_WRITE_LEASE_BUSY');
  releaseOtherWt();
  ac.abort();
  await assert.rejects(() => blockedPromise);
  releaseRecovered();
});

test('Batch D Gate 2: Option 2.A dual-proof local restart auto-reconciliation & unknown blast-radius isolation', async (t) => {
  const h = createBatchDHarness({
    verifyLocalStopped: async () => ({
      checked: true,
      stopped: true,
      job_object_closed: true,
      evidence: 'OWNED_RUNTIME_STOPPED',
    }),
  });
  t.after(h.close);

  const snap = (await h.service.ownerInvoke('swarm.start', {
    project_id: 'proj_d',
    host_conversation_id: 'conv_2',
    prompt: 'Three workers for restart recovery proof',
    permission_ceiling: 'workspace_full',
    write_ceiling_confirmed: true,
    idempotency_key: 'start_d2',
  })) as { swarm: { id: string } };
  const swarmId = snap.swarm.id;
  await h.service.dispatchMemberTurn(swarmId, SWARM_COORDINATOR_NAME);
  const coordCtx = h.dispatched[0]!;
  const coordGrant = h.getGrant(coordCtx.grant_id);

  // Spawn 3 local workers on distinct worktrees while Coordinator turn is active.
  for (const name of ['clean-local', 'dirty-ops-local', 'healthy-peer']) {
    await h.service.invoke(coordGrant, 'swarm_spawn', {
      idempotency_key: `sp_${name}`,
      name,
      brief: `Work slice ${name}`,
      permission: 'workspace_full',
      workspace: 'worktree',
    });
  }
  h.service.settleTurn(swarmId, SWARM_COORDINATOR_NAME, coordCtx.session_id, coordCtx.grant_id, null, {
    outcome: 'succeeded',
  });

  // Dispatch clean-local & dirty-ops-local (simulating both in-flight at Host crash!).
  await h.service.dispatchMemberTurn(swarmId, 'clean-local');
  await h.service.dispatchMemberTurn(swarmId, 'dirty-ops-local');
  const cleanCtx = h.dispatched.find((d) => d.member.name === 'clean-local')!;
  const dirtyCtx = h.dispatched.find((d) => d.member.name === 'dirty-ops-local')!;

  // Give both physical checkout keys & active write leases.
  h.store.updateMemberState(swarmId, 'clean-local', { physical_checkout_key: 'phys_clean' });
  h.store.updateMemberState(swarmId, 'dirty-ops-local', { physical_checkout_key: 'phys_dirty' });
  h.store.updateMemberState(swarmId, 'healthy-peer', { physical_checkout_key: 'phys_healthy' });

  h.checkoutLeases.tryAcquire({
    physical_checkout_key: 'phys_clean',
    project_id: 'proj_d',
    checkout_id: cleanCtx.member.checkout_id,
    checkout_generation: 1,
    owner_kind: 'session',
    owner_id: cleanCtx.session_id,
  });
  h.checkoutLeases.tryAcquire({
    physical_checkout_key: 'phys_dirty',
    project_id: 'proj_d',
    checkout_id: dirtyCtx.member.checkout_id,
    checkout_generation: 1,
    owner_kind: 'session',
    owner_id: dirtyCtx.session_id,
  });

  // dirty-ops-local has an unreconciled 'unknown' write receipt in host.store after Host.store.recover()!
  const nowIso = new Date(h.getNow()).toISOString();
  h.opsDb
    .prepare(
      "INSERT INTO operations(id, grant_id, tool, status, result_json, created_at, updated_at) VALUES(?, ?, 'changes_apply', 'unknown', NULL, ?, ?)",
    )
    .run('op_uncertain_write_1', dirtyCtx.grant_id, nowIso, nowIso);

  // Run restart recovery!
  const rec = await h.service.recoverProject('proj_d');

  // 1) Coordinator (was waiting/warm) naturally downgraded to stopped/cold.
  assert.equal(h.store.getMember(swarmId, SWARM_COORDINATOR_NAME).member_state, 'stopped');
  assert.equal(h.store.getMember(swarmId, SWARM_COORDINATOR_NAME).runtime_state, 'cold');
  assert.equal(rec.downgraded_warm.some((x) => x.member_name === SWARM_COORDINATOR_NAME), true);

  // 2) clean-local satisfied Option 2.A dual proof -> auto-reconciled to 'stopped', grant revoked, lease released!
  assert.equal(rec.auto_reconciled.length, 1);
  assert.equal(rec.auto_reconciled[0]!.member_name, 'clean-local');
  assert.equal(rec.auto_reconciled[0]!.decision.reason, 'DUAL_PROOF_LOCAL_CLEAN');
  assert.equal(h.store.getMember(swarmId, 'clean-local').member_state, 'stopped');
  assert.equal(h.revokedGrants.has(cleanCtx.grant_id), true);
  assert.equal(h.checkoutLeases.byPhysicalKey('phys_clean'), null, 'Clean local lease must be released');

  // 3) dirty-ops-local has unreconciled unknown write op -> strictly fenced as 'unknown'!
  assert.equal(rec.fenced_unknown.length, 1);
  assert.equal(rec.fenced_unknown[0]!.member_name, 'dirty-ops-local');
  assert.equal(rec.fenced_unknown[0]!.decision.reason, 'HOST_UNRECONCILED_OPERATIONS');
  assert.deepEqual(rec.fenced_unknown[0]!.decision.unreconciled_op_ids, ['op_uncertain_write_1']);
  assert.equal(h.store.getMember(swarmId, 'dirty-ops-local').member_state, 'unknown');
  assert.ok(h.checkoutLeases.byPhysicalKey('phys_dirty'), 'Fenced unknown member lease remains held');

  // 4) BLAST-RADIUS ISOLATION: while dirty-ops-local is fenced unknown, healthy-peer runs unaffected!
  await h.service.dispatchMemberTurn(swarmId, 'healthy-peer');
  const peerCtx = h.dispatched.find((d) => d.member.name === 'healthy-peer')!;
  assert.ok(peerCtx, 'Healthy peer on distinct checkout must run unaffected by sibling unknown fence');
  h.service.settleTurn(swarmId, 'healthy-peer', peerCtx.session_id, peerCtx.grant_id, null, {
    outcome: 'succeeded',
    final_assistant_text: 'Healthy slice finished!',
    had_external_evidence: true,
  });
  assert.equal(h.store.getMember(swarmId, 'healthy-peer').member_state, 'waiting');

  // 5) Owner reconciles dirty-ops-local -> releases lease and wakes Coordinator!
  await h.service.ownerInvoke('swarm.reconcile_unknown', {
    swarm_id: swarmId,
    member_name: 'dirty-ops-local',
    resolution: 'stopped',
    note: 'Verified git diff manually.',
    idempotency_key: 'rec_dirty_1',
  });
  assert.equal(h.store.getMember(swarmId, 'dirty-ops-local').member_state, 'stopped');
  assert.equal(
    h.checkoutLeases.byPhysicalKey('phys_dirty'),
    null,
    'Owner reconciliation must release fenced checkout write lease',
  );
});

test('Batch D Gate 3: P0-P3 strict priority ordering, max_active_tasks=2 Coordinator never starved, and warm-pool depth eviction weights', async (t) => {
  const h = createBatchDHarness();
  t.after(h.close);

  // Set global max_active_tasks = 2!
  h.scheduler.setLimit(0, { max_active_tasks: 2 });

  // 1) Enqueue 2 P3 Swarm workers -> ONLY 1 worker runs; worker 2 MUST block on SWARM_CONTROL_PLANE_RESERVED!
  const releaseW1 = await h.scheduler.acquire(
    {
      id: 'w1',
      project_id: 'proj_d',
      node_id: 'local',
      provider: 'claude',
      runtime: 'claude:w1',
      priority: 'P3',
      swarm_id: 'sw_1',
      is_swarm_worker: true,
      swarm_max_active_workers: 4,
    },
    new AbortController().signal,
  );
  let w2BlockedReason: string | null = null;
  let w2Admitted = false;
  const w2Promise = h.scheduler
    .acquire(
      {
        id: 'w2',
        project_id: 'proj_d',
        node_id: 'local',
        provider: 'claude',
        runtime: 'claude:w2',
        priority: 'P3',
        swarm_id: 'sw_1',
        is_swarm_worker: true,
        swarm_max_active_workers: 4,
      },
      new AbortController().signal,
      (reason) => {
        w2BlockedReason = reason;
      },
    )
    .then((release) => {
      w2Admitted = true;
      return release;
    });

  // Yield a tick to ensure w2 stays queued while reserving slot 2 for control plane.
  await Promise.resolve();
  assert.equal(w2Admitted, false, 'Second P3 worker must not consume the reserved control-plane slot');
  assert.equal(w2BlockedReason, 'SWARM_CONTROL_PLANE_RESERVED');
  const w2State = h.scheduler.session('w2');
  assert.equal(w2State?.state, 'queued');
  if (w2State?.state === 'queued') {
    assert.equal(w2State.constraint_source, 'swarm_control_plane_reserved');
  }

  // 2) Coordinator (P1, not a worker) MUST be admitted IMMEDIATELY into slot 2 (never starved)!
  const releaseCoord = await h.scheduler.acquire(
    {
      id: 'coord_1',
      project_id: 'proj_d',
      node_id: 'local',
      provider: 'claude',
      runtime: 'claude:coord',
      priority: 'P1',
      swarm_id: 'sw_1',
      is_swarm_worker: false,
    },
    new AbortController().signal,
  );
  assert.equal(h.scheduler.status().active.length, 2);

  // 3) While both slots are full, enqueue P3, P2, P1, P0 in reverse order -> verify strict P0 -> P1 -> P2 -> P3 admission!
  const order: string[] = [];
  const p2Promise = h.scheduler
    .acquire(
      {
        id: 'ver_p2',
        project_id: 'proj_d',
        node_id: 'local',
        provider: 'claude',
        runtime: 'claude:ver',
        priority: 'P2',
        swarm_id: 'sw_1',
        is_swarm_worker: false,
      },
      new AbortController().signal,
    )
    .then((release) => {
      order.push('P2');
      return release;
    });
  const p1Promise = h.scheduler
    .acquire(
      {
        id: 'coord_p1',
        project_id: 'proj_d',
        node_id: 'local',
        provider: 'claude',
        runtime: 'claude:coord2',
        priority: 'P1',
        swarm_id: 'sw_1',
        is_swarm_worker: false,
      },
      new AbortController().signal,
    )
    .then((release) => {
      order.push('P1');
      return release;
    });
  const p0Promise = h.scheduler
    .acquire(
      {
        id: 'user_p0',
        project_id: 'proj_d',
        node_id: 'local',
        provider: 'claude',
        runtime: 'claude:user',
        priority: 'P0',
      },
      new AbortController().signal,
    )
    .then((release) => {
      order.push('P0');
      return release;
    });

  // Release coordSlot -> P0 MUST win!
  releaseCoord();
  const releaseP0 = await p0Promise;
  assert.deepEqual(order, ['P0']);

  // Release P0 -> P1 MUST win!
  releaseP0();
  const releaseP1 = await p1Promise;
  assert.deepEqual(order, ['P0', 'P1']);

  // Release P1 -> P2 MUST win!
  releaseP1();
  const releaseP2 = await p2Promise;
  assert.deepEqual(order, ['P0', 'P1', 'P2']);

  // Release both P2 and w1 -> w2 (P3) finally runs!
  releaseP2();
  releaseW1();
  const releaseW2 = await w2Promise;
  assert.equal(w2Admitted, true);
  releaseW2();

  // 4) Warm-pool eviction scores: active Coordinator (300) > Worker (200) > Helper (100) > idle single chat (0)!
  const snap = (await h.service.ownerInvoke('swarm.start', {
    project_id: 'proj_d',
    host_conversation_id: 'conv_pool',
    prompt: 'Warm pool priority test',
    permission_ceiling: 'workspace_full',
    write_ceiling_confirmed: true,
    idempotency_key: 'start_d3',
  })) as { swarm: { id: string } };
  await h.service.dispatchMemberTurn(snap.swarm.id, SWARM_COORDINATOR_NAME);
  const cGrant = h.getGrant(h.dispatched[0]!.grant_id);
  await h.service.invoke(cGrant, 'swarm_spawn', {
    idempotency_key: 'sp_w_pool',
    name: 'worker-1',
    brief: 'Worker level 1',
    permission: 'workspace_full',
    workspace: 'inherit',
  });
  await h.service.dispatchMemberTurn(snap.swarm.id, 'worker-1');
  const wGrant = h.getGrant(h.dispatched.find((d) => d.member.name === 'worker-1')!.grant_id);
  await h.service.invoke(wGrant, 'swarm_spawn', {
    idempotency_key: 'sp_h_pool',
    name: 'helper-2',
    brief: 'Helper level 2',
    permission: 'read_only',
    workspace: 'inherit',
  });

  const scoreCoord = h.service.warmPoolEvictionScore(
    h.store.getMember(snap.swarm.id, SWARM_COORDINATOR_NAME).conversation_id,
  );
  const scoreWorker = h.service.warmPoolEvictionScore(
    h.store.getMember(snap.swarm.id, 'worker-1').conversation_id,
  );
  const scoreHelper = h.service.warmPoolEvictionScore(
    h.store.getMember(snap.swarm.id, 'helper-2').conversation_id,
  );
  const scoreSingleChat = h.service.warmPoolEvictionScore('ordinary_single_chat');
  assert.ok(scoreCoord > scoreWorker && scoreWorker > scoreHelper && scoreHelper > scoreSingleChat);
});

test('Batch D Gate 4 & Quota Isolation: 0-Token Watchdog single-nudge/STALL_UNRESOLVED + silent-hang/queue-starvation + per-account 429 isolation', async (t) => {
  const h = createBatchDHarness();
  t.after(h.close);

  const snap = (await h.service.ownerInvoke('swarm.start', {
    project_id: 'proj_d',
    host_conversation_id: 'conv_4',
    prompt: 'Watchdog & quota isolation test',
    permission_ceiling: 'workspace_full',
    write_ceiling_confirmed: true,
    idempotency_key: 'start_d4',
    authorized_slots: [
      {
        slot_id: 'slot_claude_2',
        agent_profile_id: 'prof_claude_2',
        provider: 'claude',
        node_id: 'local',
        model: 'claude-sonnet-4-6',
        reasoning_effort: 'high',
        max_instances: 1,
        display_label: 'Claude Account 2',
      },
      {
        slot_id: 'slot_codex_4',
        agent_profile_id: 'prof_codex_remote',
        provider: 'codex',
        node_id: 'ssh-us-8',
        model: 'gpt-5.4',
        reasoning_effort: 'high',
        max_instances: 1,
        display_label: 'Codex US-8',
      },
    ],
  })) as { swarm: { id: string } };
  const swarmId = snap.swarm.id;

  await h.service.dispatchMemberTurn(swarmId, SWARM_COORDINATOR_NAME);
  const cCtx = h.dispatched[0]!;
  const cGrant = h.getGrant(cCtx.grant_id);

  // Register an unfinished workstream in overview.
  await h.service.invoke(cGrant, 'swarm_overview_update', {
    idempotency_key: 'ov_1',
    workstreams: [{ id: 'ws-auth', title: 'Auth module', status: 'in_progress' }],
  });
  // Settle Coordinator -> all members now quiescent while ws-auth is unfinished!
  h.service.settleTurn(swarmId, SWARM_COORDINATOR_NAME, cCtx.session_id, cCtx.grant_id, null, {
    outcome: 'succeeded',
  });

  // Before 15s -> healthy, 0 actions.
  h.advanceNow(10_000);
  const earlyTick = await h.service.runWatchdogTick();
  assert.equal(earlyTick[0]!.actions.length, 0);

  // At +20s (> 15s) -> Watchdog emits EXACTLY ONE nudge_quiescent_stall waking Coordinator!
  h.advanceNow(10_000);
  const nudgeTick = await h.service.runWatchdogTick();
  assert.equal(nudgeTick[0]!.actions.length, 1);
  assert.equal(nudgeTick[0]!.actions[0]!.kind, 'nudge_quiescent_stall');
  const wdState1 = h.store.getWatchdogState(swarmId)!;
  assert.ok(wdState1.last_stall_fingerprint);
  assert.equal(wdState1.unresolved_stall, false);

  // Coordinator wakes from the single nudge, does NOTHING (no posts, no workstream changes), and settles back to waiting!
  await h.service.dispatchMemberTurn(swarmId, SWARM_COORDINATOR_NAME);
  const nudgedCoordCtx = h.dispatched.filter((d) => d.member.name === SWARM_COORDINATOR_NAME).at(-1)!;
  h.service.settleTurn(
    swarmId,
    SWARM_COORDINATOR_NAME,
    nudgedCoordCtx.session_id,
    nudgedCoordCtx.grant_id,
    null,
    { outcome: 'succeeded' },
  );

  // Immediately after nudge (inside grace window) -> 0 actions!
  const graceTick = await h.service.runWatchdogTick();
  assert.equal(graceTick[0]!.actions.length, 0, 'Grace period immediately after nudge must not re-nudge');

  // After +20s with identical state fingerprint -> ZERO second nudge; escalates straight to STALL_UNRESOLVED!
  h.advanceNow(20_000);
  const unresolvedTick = await h.service.runWatchdogTick();
  assert.equal(unresolvedTick[0]!.actions.length, 1);
  assert.equal(unresolvedTick[0]!.actions[0]!.kind, 'mark_stall_unresolved');
  const swarmAfterStall = h.store.getSwarm(swarmId);
  assert.equal(swarmAfterStall.status, 'needs_attention');
  assert.equal(swarmAfterStall.attention_reason, 'STALL_UNRESOLVED');
  assert.equal(h.store.getWatchdogState(swarmId)?.unresolved_stall, true);

  // Subsequent ticks emit 0 spam while in needs_attention.
  h.advanceNow(60_000);
  const afterStallTick = await h.service.runWatchdogTick();
  assert.equal(afterStallTick.length, 0);

  // Resume Swarm for SILENT_WORKING_HANG, QUEUE_STARVATION, & Quota Isolation tests!
  await h.service.ownerInvoke('swarm.resume', {
    swarm_id: swarmId,
    open_new_epoch: false,
  });
  // Wake Coordinator to get an active Coordinator grant for spawning workers.
  await h.service.ownerInvoke('swarm.send', {
    swarm_id: swarmId,
    text: 'Spawn multi-account workers',
    priority: 'normal',
    idempotency_key: 'send_spawn_q',
  });
  await h.service.dispatchMemberTurn(swarmId, SWARM_COORDINATOR_NAME);
  const cCtx2 = h.dispatched.filter((d) => d.member.name === SWARM_COORDINATOR_NAME).at(-1)!;
  const cGrant2 = h.getGrant(cCtx2.grant_id);
  await h.service.invoke(cGrant2, 'swarm_spawn', {
    idempotency_key: 'sp_q_c1',
    name: 'claude-acct1-w',
    brief: 'Task on Claude acct 1',
    permission: 'read_only',
    workspace: 'inherit',
  });
  await h.service.invoke(cGrant2, 'swarm_spawn', {
    idempotency_key: 'sp_q_c2',
    name: 'claude-acct2-w',
    brief: 'Task on Claude acct 2',
    permission: 'read_only',
    workspace: 'inherit',
    authorized_slot_id: 'slot_claude_2',
  });
  await h.service.invoke(cGrant2, 'swarm_spawn', {
    idempotency_key: 'sp_q_codex',
    name: 'codex-w',
    brief: 'Task on Codex US-8',
    permission: 'read_only',
    workspace: 'inherit',
    authorized_slot_id: 'slot_codex_4',
  });
  h.service.settleTurn(swarmId, SWARM_COORDINATOR_NAME, cCtx2.session_id, cCtx2.grant_id, null, {
    outcome: 'succeeded',
  });

  // Verify SILENT_WORKING_HANG excludes running host commands, then fires when silent > 180s with 0 commands!
  await h.service.dispatchMemberTurn(swarmId, 'claude-acct1-w');
  const q1Ctx = h.dispatched.find((d) => d.member.name === 'claude-acct1-w')!;
  h.runningCmdsByCheckout.set('primary', 1);
  h.runningCmdsByGrant.set(q1Ctx.grant_id, 1);
  h.advanceNow(200_000);
  const busyCmdTick = await h.service.runWatchdogTick();
  assert.equal(busyCmdTick[0]!.healthy_reasons.includes('running_host_commands'), true);
  assert.equal(
    busyCmdTick[0]!.actions.some((a) => a.kind === 'report_silent_hang'),
    false,
    'Worker with active Host command must NOT be flagged as silent hang',
  );
  // Another member on the same checkout must not suppress this warning.
  h.runningCmdsByGrant.delete(q1Ctx.grant_id);
  h.runningCmdsByGrant.set('unrelated', 1);
  const hangTick = await h.service.runWatchdogTick();
  assert.equal(
    hangTick[0]!.actions.some(
      (a) => a.kind === 'report_silent_hang' && a.member_name === 'claude-acct1-w' && a.severity === 'soft',
    ),
    true,
    'Silent working member with 0 running commands past 180s must trigger SILENT_WORKING_HANG',
  );

  h.runningCmdsByGrant.set(q1Ctx.grant_id, 1);
  h.advanceNow(1_500_000);
  const outputTick = await h.service.runWatchdogTick();
  assert.equal(outputTick[0]!.actions.some(a => a.kind === 'report_silent_hang' &&
    a.member_name === 'claude-acct1-w'), false, 'ongoing command output is evidence of progress');
  h.runningCmdsByGrant.clear();
  h.runningCmdsByCheckout.set('primary', 0);

  // Now settle claude-acct1-w with HTTP 429 Quota Exhausted (Retry-After: 45s)!
  h.service.settleTurn(swarmId, 'claude-acct1-w', q1Ctx.session_id, q1Ctx.grant_id, null, {
    outcome: 'failed',
    error: { code: 'RATE_LIMITED', message: 'HTTP 429 Too Many Requests; retry-after: 45s' },
  });
  assert.equal(h.store.getMember(swarmId, 'claude-acct1-w').member_state, 'queued');
  assert.ok(h.service.quotaTracker.remainingCooldownMs('claude:acct-claude-1') > 0);

  // Attempting to dispatch claude-acct1-w immediately is deferred (still cooled down)!
  const countBeforeDefer = h.dispatched.filter((d) => d.member.name === 'claude-acct1-w').length;
  await h.service.dispatchMemberTurn(swarmId, 'claude-acct1-w');
  assert.equal(
    h.dispatched.filter((d) => d.member.name === 'claude-acct1-w').length,
    countBeforeDefer,
    'Cooled-down account must defer dispatch',
  );

  // Meanwhile, BOTH claude-acct2-w (different Claude account!) AND codex-w (different provider!) dispatch IMMEDIATELY!
  await h.service.dispatchMemberTurn(swarmId, 'claude-acct2-w');
  await h.service.dispatchMemberTurn(swarmId, 'codex-w');
  assert.ok(
    h.dispatched.some((d) => d.member.name === 'claude-acct2-w'),
    'Separate Claude account must NOT be affected by acct-claude-1 cooldown',
  );
  assert.ok(
    h.dispatched.some((d) => d.member.name === 'codex-w'),
    'Separate provider (Codex) must NOT be affected by Claude cooldown',
  );

  // After 46s, claude-acct1-w dispatches and succeeding clears its cooldown!
  h.advanceNow(46_000);
  await h.service.dispatchMemberTurn(swarmId, 'claude-acct1-w');
  assert.equal(
    h.dispatched.filter((d) => d.member.name === 'claude-acct1-w').length,
    countBeforeDefer + 1,
  );
  const q1RetryCtx = h.dispatched.filter((d) => d.member.name === 'claude-acct1-w').at(-1)!;
  h.service.settleTurn(swarmId, 'claude-acct1-w', q1RetryCtx.session_id, q1RetryCtx.grant_id, null, {
    outcome: 'succeeded',
    final_assistant_text: 'Recovered after 429!',
  });
  assert.equal(h.service.quotaTracker.remainingCooldownMs('claude:acct-claude-1'), 0);
});
