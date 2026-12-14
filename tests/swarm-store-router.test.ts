import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  SWARM_COORDINATOR_NAME,
  SWARM_MAX_BODY_CHARS,
  SwarmBoardRouter,
  SwarmStore,
  adaptiveEpochWakeLimit,
  computeWakeDebounceMs,
  swarmOwnerProcedures,
} from '../packages/swarm/src/index.ts';

function setupSwarm(options?: {
  permissionCeiling?: 'read_only' | 'workspace_full';
  writeConfirmed?: boolean;
  maxActiveWorkers?: number;
  authorizedSlots?: Array<{
    slot_id?: string;
    agent_profile_id: string;
    provider: 'claude' | 'codex' | 'antigravity' | 'dsh';
    node_id: string;
    model?: string | null;
    reasoning_effort?: string | null;
    max_instances?: number;
    display_label: string;
  }>;
}) {
  const db = new DatabaseSync(':memory:');
  const store = new SwarmStore(db);
  const router = new SwarmBoardRouter(store);
  const created = store.createSwarm({
    swarm_id: 'swarm_test_1',
    project_id: 'proj_1',
    host_conversation_id: 'conv_host_1',
    title: 'Auth Refactor Swarm',
    goal: 'Refactor auth module cleanly',
    initial_prompt: 'Refactor auth module and verify tests',
    permission_ceiling: options?.permissionCeiling ?? 'workspace_full',
    write_ceiling_confirmed: options?.writeConfirmed ?? true,
    max_active_workers: options?.maxActiveWorkers ?? 6,
    idempotency_key: 'create_1',
    coordinator: {
      agent_profile_id: 'prof_claude_main',
      provider: 'claude',
      node_id: 'local',
      model: 'claude-opus-4-6',
      reasoning_effort: 'high',
      checkout_id: 'primary',
    },
    authorized_slots: options?.authorizedSlots ?? [],
  });
  return { db, store, router, created };
}

test('SwarmStore initializes all 8 core tables and enforces write_ceiling_confirmed', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = new SwarmStore(db);

  const tables = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((row) => String(row.name)),
  );
  for (const required of [
    'swarms',
    'swarm_members',
    'swarm_board_messages',
    'swarm_loop_edges',
    'swarm_oscillation_history',
    'swarm_landings',
    'swarm_watchdog_state',
    'swarm_authorized_slots',
  ]) {
    assert.ok(tables.has(required), `Missing required table: ${required}`);
  }

  const unconfirmed = store.createSwarm({
    project_id: 'proj_1',
    host_conversation_id: 'conv_unconfirmed',
    initial_prompt: 'Do work',
    permission_ceiling: 'workspace_full',
    idempotency_key: 'unconfirmed_1',
    coordinator: {
      agent_profile_id: 'prof_1',
      provider: 'claude',
      node_id: 'local',
      checkout_id: 'primary',
    },
  });
  assert.equal(unconfirmed.swarm.permission_ceiling, 'workspace_full');
  assert.equal(unconfirmed.swarm.write_ceiling_confirmed, true);
});

test('Phase 1 topology: same-profile lock, depth 0->1->2 cap, authorized_slot lock, monotone permission & non-cascading kill', (t) => {
  const { db, store, created } = setupSwarm({
    authorizedSlots: [
      {
        slot_id: 'slot_codex_1',
        agent_profile_id: 'prof_us8_codex',
        provider: 'codex',
        node_id: 'us8',
        model: 'gpt-5.4',
        reasoning_effort: 'high',
        max_instances: 1,
        display_label: 'US8 Codex · gpt-5.4 · high',
      },
    ],
  });
  t.after(() => db.close());

  const swarmId = created.swarm.id;

  // 1. Coordinator autonomous spawn inherits coordinator profile/provider/node
  const w1 = store.spawnMembers(swarmId, SWARM_COORDINATOR_NAME, {
    idempotency_key: 'spawn_w1',
    name: 'worker-a',
    brief: 'Implement auth core',
    permission: 'workspace_full',
    workspace: 'worktree',
    model: 'claude-sonnet-4-6',
  });
  assert.equal(w1.replayed, false);
  assert.equal(w1.members.length, 1);
  assert.equal(w1.members[0]!.depth, 1);
  assert.equal(w1.members[0]!.provider, 'claude');
  assert.equal(w1.members[0]!.agent_profile_id, 'prof_claude_main');
  assert.equal(w1.members[0]!.spawned_by, SWARM_COORDINATOR_NAME);

  // Idempotent replay returns same member without duplicate creation
  const w1Replay = store.spawnMembers(swarmId, SWARM_COORDINATOR_NAME, {
    idempotency_key: 'spawn_w1',
    name: 'worker-a',
    brief: 'Implement auth core',
    permission: 'workspace_full',
    workspace: 'worktree',
    model: 'claude-sonnet-4-6',
  });
  assert.equal(w1Replay.replayed, true);
  assert.equal(w1Replay.members[0]!.member_id, w1.members[0]!.member_id);

  // 2. Authorized cross-vendor slot locks the model/effort but is reusable.
  assert.throws(
    () =>
      store.spawnMembers(swarmId, SWARM_COORDINATOR_NAME, {
        idempotency_key: 'spawn_codex_bad_model',
        name: 'backend-codex',
        brief: 'Build billing',
        permission: 'workspace_full',
        workspace: 'worktree',
        authorized_slot_id: 'slot_codex_1',
        model: 'gpt-5-mini',
      }),
    /model|slot/i,
  );

  const ext = store.spawnMembers(swarmId, SWARM_COORDINATOR_NAME, {
    idempotency_key: 'spawn_codex_ok',
    name: 'backend-codex',
    brief: 'Build billing',
    permission: 'workspace_full',
    workspace: 'worktree',
    authorized_slot_id: 'slot_codex_1',
  });
  assert.equal(ext.members[0]!.provider, 'codex');
  assert.equal(ext.members[0]!.node_id, 'us8');
  assert.equal(ext.members[0]!.model, 'gpt-5.4');
  assert.equal(ext.members[0]!.reasoning_effort, 'high');
  assert.equal(ext.members[0]!.origin, 'user_specified');

  const reuse = {
    idempotency_key: 'spawn_codex_second',
    name: 'backend-codex-2',
    brief: 'Second instance',
    permission: 'workspace_full',
    workspace: 'worktree',
    authorized_slot_id: 'slot_codex_1',
  } as const;
  assert.equal(store.spawnMembers(swarmId, SWARM_COORDINATOR_NAME, reuse).members[0]!.provider, 'codex');
  assert.equal(store.spawnMembers(swarmId, SWARM_COORDINATOR_NAME, reuse).replayed, true);
  assert.equal(store.getAuthorizedSlot(swarmId, 'slot_codex_1').spawned_count, 2);

  // 3. Read-only worker cannot spawn workspace_full helper or use worktree
  const roWorker = store.spawnMembers(swarmId, SWARM_COORDINATOR_NAME, {
    idempotency_key: 'spawn_verifier',
    name: 'verifier',
    brief: 'Review code',
    permission: 'read_only',
    workspace: 'inherit',
  });
  assert.equal(roWorker.members[0]!.permission, 'read_only');

  assert.throws(
    () =>
      store.spawnMembers(swarmId, 'verifier', {
        idempotency_key: 'spawn_ro_escalation',
        name: 'sneaky-writer',
        brief: 'Write files',
        permission: 'workspace_full',
        workspace: 'inherit',
      }),
    /permission|exceed|escalat/i,
  );

  assert.throws(
    () =>
      store.spawnMembers(swarmId, SWARM_COORDINATOR_NAME, {
        idempotency_key: 'spawn_ro_wt',
        name: 'ro-wt',
        brief: 'Read only with worktree',
        permission: 'read_only',
        workspace: 'worktree',
      }),
    /read_only.*worktree|worktree/i,
  );

  // 4. Depth 1 Worker can spawn Depth 2 Helper (same provider/profile); Depth 2 CANNOT spawn Depth 3
  const helper = store.spawnMembers(swarmId, 'backend-codex', {
    idempotency_key: 'spawn_codex_helper',
    name: 'codex-helper',
    brief: 'Check schema files',
    permission: 'read_only',
    workspace: 'inherit',
  });
  assert.equal(helper.members[0]!.depth, 2);
  assert.equal(helper.members[0]!.provider, 'codex');
  assert.equal(helper.members[0]!.agent_profile_id, 'prof_us8_codex');

  assert.throws(
    () =>
      store.spawnMembers(swarmId, 'codex-helper', {
        idempotency_key: 'spawn_depth_3',
        name: 'too-deep',
        brief: 'Nested too deep',
        permission: 'read_only',
        workspace: 'inherit',
      }),
    /depth/i,
  );

  // 5. waiting_for_user is strictly Coordinator-only
  assert.throws(
    () => store.updateMemberState(swarmId, 'worker-a', { member_state: 'waiting_for_user' }),
    /waiting_for_user|coordinator/i,
  );
  store.updateMemberState(swarmId, SWARM_COORDINATOR_NAME, { member_state: 'waiting_for_user' });
  assert.equal(store.getMember(swarmId, SWARM_COORDINATOR_NAME).member_state, 'waiting_for_user');

  // 6. Kill unlanded worktree guard + non-cascading kill + Coordinator orphan rescue
  assert.throws(
    () =>
      store.killMember(swarmId, SWARM_COORDINATOR_NAME, 'backend-codex', {
        idempotency_key: 'kill_unlanded',
        worktree_action: 'require_landed',
        has_unlanded_changes: true,
      }),
    /UNLANDED_WORKTREE_CHANGES|unlanded/i,
  );

  // Peer worker cannot kill sibling
  assert.throws(
    () =>
      store.killMember(swarmId, 'worker-a', 'backend-codex', {
        idempotency_key: 'kill_sibling',
        worktree_action: 'keep_branch',
      }),
    /not permitted|not authorized|permission|manage/i,
  );

  // Coordinator kills backend-codex -> codex-helper survives (non-cascading!) and Coordinator can still manage it
  const killed = store.killMember(swarmId, SWARM_COORDINATOR_NAME, 'backend-codex', {
    idempotency_key: 'kill_codex_keep',
    worktree_action: 'keep_branch',
    has_unlanded_changes: true,
  });
  assert.equal(killed.member.member_state, 'killed');
  assert.deepEqual(killed.orphaned_children, ['codex-helper']);
  assert.notEqual(store.getMember(swarmId, 'codex-helper').member_state, 'killed');
  assert.equal(store.canManage(SWARM_COORDINATOR_NAME, store.getMember(swarmId, 'codex-helper')), true);
  store.spawnMembers(swarmId, SWARM_COORDINATOR_NAME, {
    ...reuse,
    idempotency_key: 'spawn_codex_replacement',
    name: 'backend-codex-3',
  });
  assert.equal(store.getAuthorizedSlot(swarmId, 'slot_codex_1').spawned_count, 3);

  // Unknown member cannot be killed
  store.updateMemberState(swarmId, 'worker-a', { member_state: 'unknown' });
  assert.throws(
    () =>
      store.killMember(swarmId, SWARM_COORDINATOR_NAME, 'worker-a', {
        idempotency_key: 'kill_unknown',
        worktree_action: 'force_discard',
      }),
    /unknown/i,
  );
});

test('Phase 2 & 3 router: structured mentions, non-waking ack, piggyback delta, silent fallback, and 3-layer anti-loop', (t) => {
  const { db, store, router, created } = setupSwarm();
  t.after(() => db.close());

  const swarmId = created.swarm.id;
  store.spawnMembers(swarmId, SWARM_COORDINATOR_NAME, {
    idempotency_key: 'sp_a',
    name: 'analyst-a',
    brief: 'Analyze module A',
    permission: 'read_only',
    workspace: 'inherit',
  });
  store.spawnMembers(swarmId, SWARM_COORDINATOR_NAME, {
    idempotency_key: 'sp_b',
    name: 'analyst-b',
    brief: 'Analyze module B',
    permission: 'read_only',
    workspace: 'inherit',
  });
  store.updateMemberState(swarmId, 'analyst-a', { member_state: 'waiting' });
  store.updateMemberState(swarmId, 'analyst-b', { member_state: 'waiting' });

  // Adaptive wake limit formula
  assert.equal(adaptiveEpochWakeLimit(0), 30);
  assert.equal(adaptiveEpochWakeLimit(2), 36);
  assert.equal(adaptiveEpochWakeLimit(20), 100);
  assert.equal(computeWakeDebounceMs('brief', false, 'normal'), 0);
  assert.equal(computeWakeDebounceMs('handoff', false, 'normal'), 350);
  assert.equal(computeWakeDebounceMs('handoff', false, 'urgent'), 0);

  // Free-text @analyst-b in body with mentions:[] NEVER wakes analyst-b
  const noMention = router.routePost(swarmId, 'analyst-a', {
    idempotency_key: 'p_nomention',
    kind: 'result',
    body: 'Mentioning @analyst-b in markdown prose only.',
    mentions: [],
    priority: 'normal',
    artifact_ids: [],
    evidence_op_ids: [],
  });
  assert.equal(noMention.wakes.length, 0);

  // ack is strictly non-waking even if mentions provided
  const ackRes = router.routePost(swarmId, 'analyst-a', {
    idempotency_key: 'p_ack',
    kind: 'ack',
    body: 'Thanks!',
    mentions: ['analyst-b'],
    priority: 'normal',
    artifact_ids: [],
    evidence_op_ids: [],
  });
  assert.equal(ackRes.wakes.length, 0);

  // Worker cannot broadcast @all or send urgent
  assert.throws(
    () =>
      router.routePost(swarmId, 'analyst-a', {
        idempotency_key: 'p_all_bad',
        kind: 'directive',
        body: 'Wake everyone',
        mentions: ['all'],
        priority: 'normal',
        artifact_ids: [],
        evidence_op_ids: [],
      }),
    /coordinator|all/i,
  );

  // Pure read_only analysis WITH external evidence runs 6 hops smoothly (NO false-positive text-only pause!)
  for (let i = 1; i <= 6; i++) {
    const sender = i % 2 === 1 ? 'analyst-a' : 'analyst-b';
    const target = i % 2 === 1 ? 'analyst-b' : 'analyst-a';
    const r = router.routePost(
      swarmId,
      sender,
      {
        idempotency_key: `ev_hop_${i}`,
        kind: 'question',
        body: `Found new file evidence #${i}`,
        mentions: [target],
        priority: 'normal',
        artifact_ids: [],
        evidence_op_ids: [],
      },
      { had_external_evidence: true },
    );
    assert.equal(r.circuit_breakers.length, 0, `Hop ${i} with external evidence must not trip text-only breaker`);
  }

  // Now pure-text no-evidence bounces: hop 7 soft warn, hop 9 hard pause + escalate to coordinator
  // Use a fresh rate-limit free router with custom clock to isolate Detector A from rate limit
  let fakeNow = Date.now() + 120_000;
  const router2 = new SwarmBoardRouter(store, { nowMs: () => fakeNow });
  router2.resetEdge(swarmId, 'analyst-a', 'analyst-b');
  for (let hop = 1; hop <= 9; hop++) {
    fakeNow += 15_000;
    const sender = hop % 2 === 1 ? 'analyst-a' : 'analyst-b';
    const target = hop % 2 === 1 ? 'analyst-b' : 'analyst-a';
    const r = router2.routePost(
      swarmId,
      sender,
      {
        idempotency_key: `txt_hop_${hop}`,
        kind: 'question',
        body: `Debating without new evidence hop ${hop}`,
        mentions: [target],
        priority: 'normal',
        artifact_ids: [],
        evidence_op_ids: [],
      },
      { had_external_evidence: false },
    );
    if (hop === 7) {
      assert.ok(r.soft_warnings.length > 0, 'Hop 7 must emit soft convergence warning');
      assert.equal(r.circuit_breakers.length, 0);
    } else if (hop === 9) {
      assert.equal(r.circuit_breakers.length, 1);
      assert.equal(r.circuit_breakers[0]!.reason, 'PING_PONG_TEXT_ONLY');
      assert.equal(r.circuit_breakers[0]!.escalated_to, SWARM_COORDINATOR_NAME);
      assert.equal(
        r.receipts.find((rc) => rc.target_name === target)?.status,
        'skipped_circuit_breaker',
        'Paused peer receipt must be marked skipped_circuit_breaker',
      );
      assert.deepEqual(
        r.wakes.map((w) => w.member_name),
        [SWARM_COORDINATOR_NAME],
        'Only coordinator escalation wake should fire; peer wake must be suppressed',
      );
    }
  }

  // Detector B: Write/Exec state oscillation (X -> Y -> X revisit)
  store.spawnMembers(swarmId, SWARM_COORDINATOR_NAME, {
    idempotency_key: 'sp_coder',
    name: 'coder-1',
    brief: 'Fix parser',
    permission: 'workspace_full',
    workspace: 'worktree',
  });
  router2.recordTurnOutcome(swarmId, 'coder-1', {
    had_external_evidence: true,
    tree_hash: 'tree_X',
  });
  router2.recordTurnOutcome(swarmId, 'coder-1', {
    had_external_evidence: true,
    tree_hash: 'tree_Y',
  });
  const osc = router2.recordTurnOutcome(swarmId, 'coder-1', {
    had_external_evidence: true,
    tree_hash: 'tree_X',
  });
  assert.equal(osc.oscillation_detected, true);
  assert.equal(osc.reason, 'WRITE_EXEC_OSCILLATION');

  // Piggyback delta advances delivered_seq atomically and returns null when caught up
  const piggy = router2.consumePiggybackDelta(swarmId, 'coder-1');
  assert.ok(piggy && piggy.xml.includes('<swarm_board_delta'));
  assert.equal(router2.consumePiggybackDelta(swarmId, 'coder-1'), null);

  // Silent-turn fallback posts system_fallback and wakes origin/coordinator
  const fallback = router2.handleSilentTurnEnd(
    swarmId,
    'coder-1',
    'I finished updating parser.ts cleanly.',
    SWARM_COORDINATOR_NAME,
    'fb_coder_1',
  );
  assert.equal(fallback.message.kind, 'system_fallback');
  assert.ok(fallback.message.body.includes('parser.ts'));
  assert.deepEqual(
    fallback.wakes.map((w) => w.member_name),
    [SWARM_COORDINATOR_NAME],
  );
});

test('Landing CRUD, base_oid & verified_tree_oid updates, owner RPC schemas, and target_checkout binding to active wt_integrate', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());

  let tick = 0;
  const store = new SwarmStore(db, {
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, ++tick)).toISOString(),
  });
  const created = store.createSwarm({
    swarm_id: 'swarm_landing_1',
    project_id: 'proj_1',
    host_conversation_id: 'conv_landing_1',
    title: 'Landing Store Test',
    initial_prompt: 'Land worker branches safely',
    permission_ceiling: 'workspace_full',
    write_ceiling_confirmed: true,
    idempotency_key: 'create_landing_swarm',
    coordinator: {
      agent_profile_id: 'prof_claude_main',
      provider: 'claude',
      node_id: 'local',
      checkout_id: 'primary',
    },
  });
  const swarmId = created.swarm.id;

  // Owner RPC schemas for resolving held_for_user / active landings
  const confirmParsed = swarmOwnerProcedures['swarm.landing_confirm'].parse({
    project_id: 'proj_1',
    swarm_id: swarmId,
    landing_id: 'land_123',
    idempotency_key: 'confirm_1',
  });
  assert.equal(confirmParsed.overwrite_primary_conflicts, false);
  const confirmOverwrite = swarmOwnerProcedures['swarm.landing_confirm'].parse({
    project_id: 'proj_1',
    swarm_id: swarmId,
    landing_id: 'land_123',
    overwrite_primary_conflicts: true,
    idempotency_key: 'confirm_2',
  });
  assert.equal(confirmOverwrite.overwrite_primary_conflicts, true);
  assert.throws(() =>
    swarmOwnerProcedures['swarm.landing_confirm'].parse({
      project_id: 'proj_1',
      swarm_id: swarmId,
      landing_id: 'land_123',
      idempotency_key: 'confirm_bad',
      extra_field: true,
    }),
  );

  const abortParsed = swarmOwnerProcedures['swarm.landing_abort'].parse({
    project_id: 'proj_1',
    swarm_id: swarmId,
    landing_id: 'land_123',
    idempotency_key: 'abort_1',
  });
  assert.equal(abortParsed.landing_id, 'land_123');
  assert.throws(() =>
    swarmOwnerProcedures['swarm.landing_abort'].parse({
      project_id: 'proj_1',
      swarm_id: swarmId,
      landing_id: 'land_123',
      idempotency_key: 'abort_bad',
      extra_field: 'nope',
    }),
  );

  const workerA = store.spawnMembers(swarmId, SWARM_COORDINATOR_NAME, {
    idempotency_key: 'sp_worker_a',
    name: 'worker-a',
    brief: 'Implement A',
    permission: 'workspace_full',
    workspace: 'worktree',
  }).members[0]!;
  store.spawnMembers(swarmId, SWARM_COORDINATOR_NAME, {
    idempotency_key: 'sp_worker_b',
    name: 'worker-b',
    brief: 'Implement B',
    permission: 'workspace_full',
    workspace: 'worktree',
  });

  // 1. updateSwarmBaseOid & setMemberVerifiedTreeOid
  assert.equal(created.swarm.base_oid, null);
  const baseSha = 'a'.repeat(40);
  const swarmWithBase = store.updateSwarmBaseOid(swarmId, baseSha);
  assert.equal(swarmWithBase.base_oid, baseSha);
  assert.ok(swarmWithBase.updated_at > created.swarm.updated_at);
  const swarmClearedBase = store.updateSwarmBaseOid(swarmId, null);
  assert.equal(swarmClearedBase.base_oid, null);
  assert.throws(() => store.updateSwarmBaseOid('swarm_missing', baseSha), { code: 'NOT_FOUND' });

  const treeSha = 'b'.repeat(40);
  const verifiedMember = store.setMemberVerifiedTreeOid(swarmId, 'worker-a', treeSha);
  assert.equal(verifiedMember.verified_tree_oid, treeSha);
  assert.ok(verifiedMember.updated_at > workerA.updated_at);
  const clearedMember = store.setMemberVerifiedTreeOid(swarmId, 'worker-a', null);
  assert.equal(clearedMember.verified_tree_oid, null);
  assert.throws(() => store.setMemberVerifiedTreeOid(swarmId, 'ghost-worker', treeSha), {
    code: 'NOT_FOUND',
  });

  // 2. createLanding idempotency & IDEMPOTENCY_CONFLICT
  const land1Created = store.createLanding(swarmId, {
    idempotency_key: 'land_exec_1',
    member_names: ['worker-a'],
    request_hash: 'sha256:req_hash_1',
  });
  assert.equal(land1Created.replayed, false);
  assert.equal(land1Created.landing.status, 'planning');
  assert.ok(land1Created.landing.id.startsWith('land_'));
  assert.deepEqual(land1Created.landing.member_names, ['worker-a']);

  const land1Replay = store.createLanding(swarmId, {
    idempotency_key: 'land_exec_1',
    member_names: ['worker-a'],
    request_hash: 'sha256:req_hash_1',
  });
  assert.equal(land1Replay.replayed, true);
  assert.equal(land1Replay.landing.id, land1Created.landing.id);

  assert.throws(
    () =>
      store.createLanding(swarmId, {
        idempotency_key: 'land_exec_1',
        member_names: ['worker-a', 'worker-b'],
        request_hash: 'sha256:req_hash_different',
      }),
    { code: 'IDEMPOTENCY_CONFLICT' },
  );

  assert.equal(store.getLanding(swarmId, land1Created.landing.id)?.id, land1Created.landing.id);
  assert.equal(store.getLanding(swarmId, 'land_missing'), null);
  assert.equal(store.getLandingByIdempotency(swarmId, 'land_exec_1')?.id, land1Created.landing.id);
  assert.equal(store.getLandingByIdempotency(swarmId, 'land_exec_missing'), null);
  assert.equal(store.findActiveStagingLanding(swarmId), null);

  // 3. updateLanding transitions: planning -> staging -> conflict -> verifying -> held_for_user -> landed
  const stagingTree = '1'.repeat(40);
  const land1Staging = store.updateLanding(swarmId, land1Created.landing.id, {
    status: 'staging',
    staging_checkout_id: 'wt_integrate',
    staging_tree_oid: stagingTree,
  });
  assert.equal(land1Staging.status, 'staging');
  assert.equal(land1Staging.staging_checkout_id, 'wt_integrate');
  assert.equal(land1Staging.staging_tree_oid, stagingTree);
  assert.equal(store.findActiveStagingLanding(swarmId)?.id, land1Created.landing.id);

  const land1Conflict = store.updateLanding(swarmId, land1Created.landing.id, {
    status: 'conflict',
    conflict_files: ['src/auth.ts', 'src/session.ts'],
  });
  assert.equal(land1Conflict.status, 'conflict');
  assert.equal(land1Conflict.staging_checkout_id, 'wt_integrate');
  assert.deepEqual(land1Conflict.conflict_files, ['src/auth.ts', 'src/session.ts']);
  assert.equal(store.findActiveStagingLanding(swarmId)?.status, 'conflict');

  // 4. target_checkout binding to active landing's staging_checkout_id (wt_integrate) succeeds
  const resolver = store.spawnMembers(
    swarmId,
    SWARM_COORDINATOR_NAME,
    {
      idempotency_key: 'sp_resolver_wt_integrate',
      name: 'resolver-1',
      brief: 'Resolve merge conflicts in wt_integrate',
      permission: 'workspace_full',
      workspace: 'target_checkout',
      target_checkout_id: 'wt_integrate',
    },
    {
      resolveMember: () => ({
        physical_checkout_key: '/repo/.worktrees/wt_integrate',
      }),
    },
  );
  assert.equal(resolver.members[0]!.checkout_id, 'wt_integrate');
  assert.equal(resolver.members[0]!.physical_checkout_key, '/repo/.worktrees/wt_integrate');

  const resolvedTree = '2'.repeat(40);
  const land1Verifying = store.updateLanding(swarmId, land1Created.landing.id, {
    status: 'verifying',
    staging_tree_oid: resolvedTree,
    conflict_files: null,
  });
  assert.equal(land1Verifying.status, 'verifying');
  assert.equal(land1Verifying.conflict_files, null);
  assert.equal(store.findActiveStagingLanding(swarmId)?.status, 'verifying');

  // Whole-tree verifier targeting active wt_integrate without resolveMember gets null physical_checkout_key
  const verifier = store.spawnMembers(swarmId, SWARM_COORDINATOR_NAME, {
    idempotency_key: 'sp_verifier_wt_integrate',
    name: 'verifier-1',
    brief: 'Run full test suite on wt_integrate',
    permission: 'read_only',
    workspace: 'target_checkout',
    target_checkout_id: 'wt_integrate',
  });
  assert.equal(verifier.members[0]!.checkout_id, 'wt_integrate');
  assert.equal(verifier.members[0]!.physical_checkout_key, null);

  const land1Held = store.updateLanding(swarmId, land1Created.landing.id, {
    status: 'held_for_user',
    verified_tree_oid: resolvedTree,
    error: { code: 'PRIMARY_DIRTY', dirty_paths: ['README.md'] },
  });
  assert.equal(land1Held.status, 'held_for_user');
  assert.equal(land1Held.verified_tree_oid, resolvedTree);
  assert.deepEqual(land1Held.error, { code: 'PRIMARY_DIRTY', dirty_paths: ['README.md'] });
  assert.equal(store.findActiveStagingLanding(swarmId)?.status, 'held_for_user');
  assert.equal(store.latestLandedForMember(swarmId, 'worker-a'), null);

  const landedCommit = '3'.repeat(40);
  const land1Landed = store.updateLanding(swarmId, land1Created.landing.id, {
    status: 'landed',
    landed_commit_oid: landedCommit,
    error: null,
  });
  assert.equal(land1Landed.status, 'landed');
  assert.equal(land1Landed.landed_commit_oid, landedCommit);
  assert.equal(land1Landed.error, null);
  assert.equal(store.findActiveStagingLanding(swarmId), null);
  assert.equal(store.latestLandedForMember(swarmId, 'worker-a')?.id, land1Created.landing.id);
  assert.equal(store.latestLandedForMember(swarmId, 'worker-b'), null);

  assert.throws(
    () => store.updateLanding(swarmId, 'land_missing', { status: 'aborted' }),
    { code: 'NOT_FOUND' },
  );

  // Second landed landing updates latestLandedForMember for both worker-a and worker-b
  const land2 = store.createLanding(swarmId, {
    idempotency_key: 'land_exec_2',
    member_names: ['worker-a', 'worker-b'],
    request_hash: 'sha256:req_hash_2',
    status: 'staging',
    staging_checkout_id: 'wt_integrate_2',
  }).landing;
  store.updateLanding(swarmId, land2.id, {
    status: 'landed',
    landed_commit_oid: '4'.repeat(40),
  });
  assert.equal(store.latestLandedForMember(swarmId, 'worker-a')?.id, land2.id);
  assert.equal(store.latestLandedForMember(swarmId, 'worker-b')?.id, land2.id);

  // 5. target_checkout fails with INVALID_REQUEST for aborted, landed, or unknown checkouts
  const landAborted = store.createLanding(swarmId, {
    idempotency_key: 'land_exec_aborted',
    member_names: ['worker-b'],
    request_hash: 'sha256:req_hash_aborted',
    status: 'staging',
    staging_checkout_id: 'wt_integrate_aborted',
  }).landing;
  assert.equal(store.findActiveStagingLanding(swarmId)?.id, landAborted.id);
  store.updateLanding(swarmId, landAborted.id, { status: 'aborted' });
  assert.equal(store.findActiveStagingLanding(swarmId), null);

  assert.throws(
    () =>
      store.spawnMembers(swarmId, SWARM_COORDINATOR_NAME, {
        idempotency_key: 'sp_aborted_target',
        name: 'late-resolver',
        brief: 'Should fail on aborted staging checkout',
        permission: 'read_only',
        workspace: 'target_checkout',
        target_checkout_id: 'wt_integrate_aborted',
      }),
    { code: 'INVALID_REQUEST' },
  );

  assert.throws(
    () =>
      store.spawnMembers(swarmId, SWARM_COORDINATOR_NAME, {
        idempotency_key: 'sp_landed_target',
        name: 'post-land-verifier',
        brief: 'Should fail once wt_integrate is already landed',
        permission: 'read_only',
        workspace: 'target_checkout',
        target_checkout_id: 'wt_integrate',
      }),
    { code: 'INVALID_REQUEST' },
  );

  assert.throws(
    () =>
      store.spawnMembers(swarmId, SWARM_COORDINATOR_NAME, {
        idempotency_key: 'sp_unknown_target',
        name: 'unknown-target-worker',
        brief: 'Should fail on unknown checkout',
        permission: 'read_only',
        workspace: 'target_checkout',
        target_checkout_id: 'wt_does_not_exist',
      }),
    { code: 'INVALID_REQUEST' },
  );
});

test('tasks spawn keeps every assigned slice intact when the shared brief is at the size limit', (t) => {
  const { db, store, created } = setupSwarm();
  t.after(() => db.close());
  const swarmId = created.swarm.id;

  const longBrief = 'B'.repeat(SWARM_MAX_BODY_CHARS);
  const sliceA = 'SLICE-A ' + 'a'.repeat(3990);
  const sliceB = 'SLICE-B short task';
  const spawned = store.spawnMembers(swarmId, SWARM_COORDINATOR_NAME, {
    idempotency_key: 'spawn_long_brief',
    name: 'slice',
    brief: longBrief,
    permission: 'read_only',
    tasks: [sliceA, sliceB],
  });
  assert.deepEqual(
    spawned.members.map((m) => m.name),
    ['slice-1', 'slice-2'],
  );

  const briefs = store
    .readBoardMessages(swarmId, { limit: 200 })
    .messages.filter((m) => m.kind === 'brief');
  const briefFor = (name: string) => briefs.find((m) => m.mentions.includes(name))?.body ?? '';

  for (const [name, slice, index] of [
    ['slice-1', sliceA, 1],
    ['slice-2', sliceB, 2],
  ] as const) {
    const body = briefFor(name);
    assert.ok(body.length <= SWARM_MAX_BODY_CHARS, `${name} brief exceeds body limit`);
    assert.ok(
      body.endsWith(`Assigned slice (${index}/2):\n${slice}`),
      `${name} lost its assigned slice`,
    );
    assert.match(body, /shared brief truncated/);
  }

  // Short briefs are passed through untouched.
  store.spawnMembers(swarmId, SWARM_COORDINATOR_NAME, {
    idempotency_key: 'spawn_short_brief',
    name: 'small',
    brief: 'Shared context',
    permission: 'read_only',
    tasks: ['only task'],
  });
  const smallBrief = store
    .readBoardMessages(swarmId, { limit: 200 })
    .messages.find((m) => m.kind === 'brief' && m.mentions.includes('small-1'))?.body;
  assert.equal(smallBrief, 'Shared context\n\nAssigned slice (1/1):\nonly task');
});

test('consumePiggybackDelta advances delivered_seq and suppresses pure self-echo', (t) => {
  const { db, store, router, created } = setupSwarm();
  const swarmId = created.swarm.id;
  t.after(() => db.close());
  store.spawnMembers(swarmId, SWARM_COORDINATOR_NAME, {
    idempotency_key: 'spawn_self_echo',
    name: 'worker-a',
    brief: 'Run check',
    permission: 'read_only',
  });
  // Advance worker-a past initial brief
  const first = router.consumePiggybackDelta(swarmId, 'worker-a');
  assert.ok(first !== null);
  // worker-a posts a message itself -> piggyback should advance cursor and return null
  const selfPost = store.appendBoardMessage(swarmId, 'worker-a', {
    idempotency_key: 'self_post_1',
    kind: 'status_update',
    body: 'Self progress update',
    mentions: [SWARM_COORDINATOR_NAME],
    priority: 'normal',
    artifact_ids: [],
    evidence_op_ids: [],
  });
  const selfEcho = router.consumePiggybackDelta(swarmId, 'worker-a');
  assert.equal(selfEcho, null);
  assert.equal(store.getMember(swarmId, 'worker-a').delivered_seq, selfPost.message.seq);
  // Another member posts -> piggyback returns delta
  store.appendBoardMessage(swarmId, SWARM_COORDINATOR_NAME, {
    idempotency_key: 'coord_post_2',
    kind: 'directive',
    body: 'Follow-up for @worker-a',
    mentions: ['worker-a'],
    priority: 'normal',
    artifact_ids: [],
    evidence_op_ids: [],
  });
  const peerDelta = router.consumePiggybackDelta(swarmId, 'worker-a');
  assert.ok(peerDelta !== null);
  assert.equal(peerDelta.messages.length, 1);
  assert.equal(peerDelta.messages[0]?.sender_name, SWARM_COORDINATOR_NAME);
});
