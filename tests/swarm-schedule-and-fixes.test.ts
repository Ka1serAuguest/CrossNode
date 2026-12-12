import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fail, type Grant } from '../packages/contracts/src/index.ts';
import { filterAgentToolNames, parseToolScope, type ToolScope } from '../packages/contracts/src/tool-scope.ts';
import type { Host } from '../packages/p0-host/src/host.ts';
import {
  SwarmStore,
  SWARM_COORDINATOR_NAME,
  computeNextCronTime,
  nextCronRun,
  parseCron,
  type SwarmScheduleRecord,
  type SwarmSnapshot,
} from '../packages/swarm/src/index.ts';
import {
  SwarmService,
  normalizeOverviewWorkstreamTitles,
  type SwarmTurnDispatchContext,
} from '../packages/coordinator/src/swarm-service.ts';
import {
  mainChatSwarmDelivery,
  routeOwnerMessageToOpenSwarm,
} from '../packages/coordinator/src/backend-dispatch.ts';
import { Dashboard } from '../packages/coordinator/src/dashboard.ts';

function createSwarmHarness(options: {
  initialNowMs?: number;
  useRealSessionsCreate?: boolean;
  onRefreshDsh?: (profileId: string) => Promise<void>;
  onSessionsCreate?: (input: Record<string, unknown>) => void;
} = {}) {
  const db = new DatabaseSync(':memory:');
  let nowMs = options.initialNowMs ?? Date.parse('2026-12-10T10:00:00.000Z');
  const store = new SwarmStore(db, { now: () => new Date(nowMs).toISOString() });
  const grants: Grant[] = [];
  const revokedGrants = new Set<string>();
  const dispatched: SwarmTurnDispatchContext[] = [];
  let grantSeq = 0;

  const mockHost = {
    config: {
      workspace: { id: 'proj_1' },
      state_dir: 'D:/tmp/crossnode-swarm-schedule-test-state',
      grants,
    },
    store: {
      revoke: (id: string) => {
        revokedGrants.add(id);
      },
      localGet: () => {
        throw new Error('NOT_FOUND');
      },
      reconciliation: () => null,
      db: new DatabaseSync(':memory:'),
    },
    commands: {
      running: new Map(),
    },
  } as unknown as Host;

  const profiles = new Map<
    string,
    {
      id: string;
      name: string;
      provider: 'claude' | 'dsh';
      node_id: string;
      model: string;
      reasoning_effort: string;
      revision: number;
    }
  >([
    [
      'prof_claude',
      {
        id: 'prof_claude',
        name: 'Claude Opus',
        provider: 'claude',
        node_id: 'local',
        model: 'claude-opus-4-6',
        reasoning_effort: 'high',
        revision: 1,
      },
    ],
    [
      'prof_dsh',
      {
        id: 'prof_dsh',
        name: 'DeepSeek DSH',
        provider: 'dsh',
        node_id: 'local',
        model: 'deepseek-reasoner',
        reasoning_effort: 'high',
        revision: 1,
      },
    ],
  ]);

  let hostOpen = true;
  const service = new SwarmService(db, store, {
    host: () => {
      if (!hostOpen) throw Object.assign(new Error('Project is closed'), { code: 'PROJECT_CLOSED' });
      return mockHost;
    },
    profiles: {
      get: (profileId: string) => {
        const p = profiles.get(profileId);
        if (!p) throw new Error('Profile not found: ' + profileId);
        return p as unknown as ReturnType<SwarmService['ports']['profiles']['get']>;
      },
    },
    refreshDshConfiguration: options.onRefreshDsh,
    sessions: {
      create: (input: unknown) => {
        options.onSessionsCreate?.(input as Record<string, unknown>);
        return { id: String((input as { id?: unknown }).id ?? 'sess_1'), status: 'running' } as never;
      },
      cancel: () => ({ id: 'cancelled', status: 'cancelled' }) as never,
      get: () => ({ id: 's' }) as never,
    },
    resolveHostConversation: (convId: string) => ({
      agent_profile_id: convId === 'conv_dsh' ? 'prof_dsh' : 'prof_claude',
      checkout_id: 'primary',
      model: convId === 'conv_dsh' ? 'deepseek-reasoner' : 'claude-opus-4-6',
      reasoning_effort: 'high',
    }),
    issueGrant: async (input) => {
      const id = `grant_sw_${++grantSeq}`;
      const grant: Grant = {
        id,
        token_hash: 'sha256:' + '0'.repeat(64),
        session_id: input.session_id,
        workspace_id: input.project_id,
        permission_mode: input.permission_mode,
        modes: input.modes,
        expires_at: new Date(nowMs + 3600_000).toISOString(),
        command_profiles: [],
        browser_ids: [],
        visual_origins: [],
        artifact_ids: [],
        approval_tools: [],
        workspace_jailed: input.workspace_jailed,
        swarm: input.swarm,
      };
      grants.push(grant);
      return { id };
    },
    nowMs: () => nowMs,
    ...(options.useRealSessionsCreate
      ? {}
      : {
          dispatchTurn: async (ctx: SwarmTurnDispatchContext) => {
            dispatched.push(ctx);
          },
        }),
  });

  return {
    db,
    store,
    service,
    grants,
    revokedGrants,
    dispatched,
    profiles,
    getNow: () => nowMs,
    setNow: (ms: number) => {
      nowMs = ms;
    },
    advanceMs: (delta: number) => {
      nowMs += delta;
    },
    setHostOpen: (open: boolean) => {
      hostOpen = open;
    },
    getGrant: (id: string) => {
      const found = grants.find((g) => g.id === id);
      if (!found) throw new Error('Grant not found: ' + id);
      return found;
    },
  };
}

// ============================================================================
// Task 1: backend.ts openNew() recovery ordering
// ============================================================================

test('Task 1: Backend.openNew registers host and binds resources BEFORE swarmService.recoverProject', async () => {
  const src = await fs.readFile(path.resolve('packages/coordinator/src/backend.ts'), 'utf8');
  const openNewStart = src.indexOf('async openNew(id: string)');
  assert.ok(openNewStart > 0, 'openNew method must exist in backend.ts');
  const openNewSlice = src.slice(openNewStart, openNewStart + 1400);
  const bindIdx = openNewSlice.indexOf('this.bindResources(host);');
  const setHostIdx = openNewSlice.indexOf('this.hosts.set(id, host);');
  const recoverIdx = openNewSlice.indexOf('this.swarmService.recoverProject(id)');
  assert.ok(bindIdx > 0, 'bindResources(host) must exist in openNew');
  assert.ok(setHostIdx > bindIdx, 'hosts.set(id, host) must run after bindResources(host)');
  assert.ok(
    recoverIdx > setHostIdx,
    'swarmService.recoverProject(id) must run AFTER bindResources(host) and hosts.set(id, host)',
  );
});

// ============================================================================
// Task 2: backend-dispatch.ts routeOwnerMessageToOpenSwarm explicit delivery
// ============================================================================

test('Task 2: mainChatSwarmDelivery & routeOwnerMessageToOpenSwarm return explicit swarm_delivery states without swallowing bubbles', async (t) => {
  // Unit assertions on mainChatSwarmDelivery for every state
  const dDispatched = mainChatSwarmDelivery('sw_1', true, {
    board_seq: 5,
    dispatched: true,
    coordinator_state: 'working',
    swarm_status: 'active',
  });
  assert.equal(dDispatched.status, 'dispatched');
  assert.equal(dDispatched.board_seq, 5);

  const dQueued = mainChatSwarmDelivery('sw_1', false, {
    board_seq: 6,
    dispatched: false,
    coordinator_state: 'working',
    swarm_status: 'active',
  });
  assert.equal(dQueued.status, 'queued_on_board');
  assert.equal(dQueued.board_seq, 6);
  assert.match(dQueued.message, /排队/);

  for (const badState of ['failed', 'stopped', 'unknown', 'waiting_for_user'] as const) {
    const dBad = mainChatSwarmDelivery('sw_1', false, {
      board_seq: 7,
      dispatched: false,
      coordinator_state: badState,
      swarm_status: 'active',
    });
    assert.equal(dBad.status, 'coordinator_unavailable', `expected coordinator_unavailable for ${badState}`);
    assert.equal(dBad.coordinator_state, badState);
    assert.equal(dBad.board_seq, 7);
  }

  const dPaused = mainChatSwarmDelivery('sw_1', false, {
    board_seq: 8,
    dispatched: false,
    coordinator_state: 'waiting',
    swarm_status: 'paused',
  });
  assert.equal(dPaused.status, 'coordinator_unavailable');
  assert.match(dPaused.message, /paused/);

  // Integration check with routeOwnerMessageToOpenSwarm when coordinator is already working
  const h = createSwarmHarness();
  t.after(async () => {
    await h.service.close();
    h.db.close();
  });
  h.db.exec(`
    CREATE TABLE conversations (id TEXT PRIMARY KEY, deleted_at TEXT, archived_at TEXT);
    CREATE TABLE conversation_turns (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      conversation_id TEXT NOT NULL
    );
  `);
  h.db.prepare('INSERT INTO conversations VALUES (?, NULL, NULL)').run('conv_main');
  h.db.prepare('INSERT INTO conversation_turns (id, conversation_id) VALUES (?, ?)').run('turn_old', 'conv_main');

  const started = (await h.service.ownerInvoke('swarm.start', {
    project_id: 'proj_1',
    host_conversation_id: 'conv_main',
    prompt: 'Start swarm',
    permission_ceiling: 'workspace_full',
    write_ceiling_confirmed: true,
    idempotency_key: 'start_delivery_1',
  })) as SwarmSnapshot;
  const swarmId = started.swarm.id;
  // Launch coordinator so it is actively 'working' (cannot immediately take another turn)
  await h.service.dispatchMemberTurn(swarmId, SWARM_COORDINATOR_NAME);
  assert.equal(h.store.getMember(swarmId, SWARM_COORDINATOR_NAME).member_state, 'working');

  const fakeBackend = {
    db: h.db,
    swarmService: h.service,
    conversations: {
      activePathLastTurnId: () => 'turn_old',
      get: (id: string) => ({ id }),
      getTurn: (id: string) => ({ id }),
    },
  } as never;

  const routed = await routeOwnerMessageToOpenSwarm(fakeBackend, {
    id: 'turn_new_1',
    conversation_id: 'conv_main',
    text: 'Follow-up while coordinator is busy',
    idempotency_key: 'msg_busy_1',
  });
  assert.ok(routed);
  assert.equal(routed.turn.id, 'turn_old');
  assert.equal(routed.swarm_delivery.status, 'queued_on_board');
  assert.equal(routed.swarm_delivery.swarm_id, swarmId);
  assert.equal(routed.swarm_delivery.coordinator_state, 'working');
  assert.ok(typeof routed.swarm_delivery.board_seq === 'number' && routed.swarm_delivery.board_seq > 0);

  // Replaying swarm.send with the same idempotency_key still returns delivery metadata
  const replay = (await h.service.ownerInvoke('swarm.send', {
    swarm_id: swarmId,
    text: 'Follow-up while coordinator is busy',
    attachments: [],
    from_main_chat: true,
    preferred_session_id: 'turn_new_1',
    await_dispatch: true,
    idempotency_key: 'main_send_msg_busy_1',
  })) as SwarmSnapshot & { delivery?: { board_seq: number; dispatched: boolean; coordinator_state: string } };
  assert.ok(replay.delivery, 'replayed swarm.send must still return delivery');
  assert.equal(replay.delivery.board_seq, routed.swarm_delivery.board_seq);
  assert.equal(replay.delivery.dispatched, false);
  assert.equal(replay.delivery.coordinator_state, 'working');

  // When coordinator is quarantined ('unknown') in an open Swarm, routeOwnerMessageToOpenSwarm reports coordinator_unavailable
  h.store.updateMemberState(swarmId, SWARM_COORDINATOR_NAME, {
    member_state: 'unknown',
    active_session_id: null,
    active_grant_id: null,
  });
  const routedUnavailable = await routeOwnerMessageToOpenSwarm(fakeBackend, {
    id: 'turn_new_2',
    conversation_id: 'conv_main',
    text: 'Message while coordinator quarantined',
    idempotency_key: 'msg_unknown_1',
  });
  assert.ok(routedUnavailable);
  assert.equal(routedUnavailable.swarm_delivery.status, 'coordinator_unavailable');
  assert.equal(routedUnavailable.swarm_delivery.coordinator_state, 'unknown');
  assert.ok(typeof routedUnavailable.swarm_delivery.board_seq === 'number');
});

// ============================================================================
// Task 3: dashboard.ts quotaProfile() & emptyProfileSnapshot() defensive fallback
// ============================================================================

test('Task 3: Dashboard quotaProfile and emptyProfileSnapshot never throw ZodError on active turns with auto_compact or unknown fields', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE agent_sessions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      status TEXT NOT NULL,
      native_session_id TEXT,
      agent_profile_json TEXT,
      request_json TEXT NOT NULL
    );
    CREATE TABLE conversation_turns (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      parent_session_id TEXT,
      context_reset INTEGER NOT NULL DEFAULT 0,
      context_json TEXT,
      kind TEXT NOT NULL DEFAULT 'message'
    );
  `);

  const liveProfile = {
    id: 'prof_1',
    name: 'Claude',
    node_id: 'local',
    provider: 'claude' as const,
    model: 'claude-opus-4-6',
    revision: 1,
    created_at: '2026-12-10T00:00:00.000Z',
    updated_at: '2026-12-10T00:00:00.000Z',
    archived_at: null,
  };

  const dashboard = new Dashboard(db, {
    project: () => ({ id: 'proj_1' }),
    profile: (id) => {
      if (id === 'prof_bad') {
        return { ...liveProfile, id: 'prof_bad', unknown_extra_key: 123 } as never;
      }
      return liveProfile as never;
    },
    conversation: () =>
      ({
        id: 'conv_1',
        project_id: 'proj_1',
        agent_profile_id: 'prof_1',
        last_session_id: 'sess_active',
        active_session_id: 'sess_active',
        runtime_options: {},
      }) as never,
    teamConversation: () => {
      throw new Error('unused');
    },
  });

  // Case A: Active session with auto_compact in frozen.runtime -> stripped cleanly, succeeds
  db.prepare(
    'INSERT INTO agent_sessions VALUES (?,?,?,?,?,?,?,?)',
  ).run(
    'sess_auto_compact',
    'proj_1',
    'local',
    'claude',
    'running',
    null,
    JSON.stringify({
      profile_id: 'prof_1',
      provider: 'claude',
      node_id: 'local',
      model: 'claude-opus-4-6',
      runtime: {
        auto_compact: { mode: 'window', window_tokens: 600000 },
        swarm: { mode: 'swarm', role: 'coordinator', depth: 0, unattended: true },
      },
    }),
    JSON.stringify({ model: 'claude-opus-4-6' }),
  );
  const snapA = dashboard.get({ project_id: 'proj_1', session_id: 'sess_auto_compact' });
  const qpA = dashboard.quotaProfile({ project_id: 'proj_1', session_id: 'sess_auto_compact' }, snapA);
  assert.ok(qpA);
  assert.equal(qpA.provider, 'claude');
  assert.equal(qpA.model, 'claude-opus-4-6');

  // Case B: Active session with unknown future runtime field -> safeParse fails on frozen, falls back to live profile!
  db.prepare(
    'INSERT INTO agent_sessions VALUES (?,?,?,?,?,?,?,?)',
  ).run(
    'sess_unknown_field',
    'proj_1',
    'local',
    'claude',
    'running',
    null,
    JSON.stringify({
      profile_id: 'prof_1',
      provider: 'claude',
      node_id: 'local',
      model: 'claude-opus-4-6',
      runtime: { future_unrecognized_flag: { enabled: true } },
    }),
    JSON.stringify({ model: 'claude-opus-4-6' }),
  );
  const snapB = dashboard.get({ project_id: 'proj_1', session_id: 'sess_unknown_field' });
  const qpB = dashboard.quotaProfile({ project_id: 'proj_1', session_id: 'sess_unknown_field' }, snapB);
  assert.ok(qpB, 'must fall back to live profile instead of throwing ZodError');
  assert.equal(qpB.provider, 'claude');

  // Case C: Malformed agent_profile_json -> falls back to live profile without throwing
  db.prepare(
    'INSERT INTO agent_sessions VALUES (?,?,?,?,?,?,?,?)',
  ).run('sess_corrupt', 'proj_1', 'local', 'claude', 'running', null, '{not-json', '{}');
  const snapC = dashboard.get({ project_id: 'proj_1', session_id: 'sess_corrupt' });
  const qpC = dashboard.quotaProfile({ project_id: 'proj_1', session_id: 'sess_corrupt' }, snapC);
  assert.equal(qpC, null); // no profile_id in corrupt row -> safely returns null

  // Case D: emptyProfileSnapshot with unparseable live profile returns profile: null instead of throwing
  const emptyBad = dashboard.emptyProfileSnapshot({
    project_id: 'proj_1',
    agent_profile_id: 'prof_bad',
    refresh: false,
  });
  assert.equal(emptyBad.profile, null);
  assert.equal(emptyBad.snapshot.agent_profile_id, 'prof_bad');
});

// ============================================================================
// Task 4: Swarm DSH refreshDshConfiguration before launch
// ============================================================================

test('Task 4: SwarmService refreshes DSH configuration before launching DSH members and uses updated profile revision', async (t) => {
  const refreshedIds: string[] = [];
  const createdSessions: Array<Record<string, unknown>> = [];
  let shouldFailRefresh = false;

  const h = createSwarmHarness({
    useRealSessionsCreate: true,
    onRefreshDsh: async (profileId) => {
      refreshedIds.push(profileId);
      if (shouldFailRefresh) {
        fail('NATIVE_CONFIG_CHANGED', 'DSH config tampered');
      }
      const p = h.profiles.get(profileId);
      if (p) p.revision += 1;
    },
    onSessionsCreate: (input) => {
      createdSessions.push(input);
    },
  });
  t.after(async () => {
    await h.service.close();
    h.db.close();
  });

  // Start Swarm with DSH coordinator
  const started = (await h.service.ownerInvoke('swarm.start', {
    project_id: 'proj_1',
    host_conversation_id: 'conv_dsh',
    prompt: 'Run with DSH',
    permission_ceiling: 'workspace_full',
    write_ceiling_confirmed: true,
    idempotency_key: 'start_dsh_1',
  })) as SwarmSnapshot;
  const swarmId = started.swarm.id;

  await h.service.dispatchMemberTurn(swarmId, SWARM_COORDINATOR_NAME);
  assert.deepEqual(refreshedIds, ['prof_dsh']);
  assert.equal(createdSessions.length, 1);
  assert.equal(
    createdSessions[0]!.expected_profile_revision,
    2,
    'sessions.create must use refreshed profile revision (2)',
  );

  // If refreshDshConfiguration rejects with real security error, turn fails visibly and revokes grant
  const coord = h.store.getMember(swarmId, SWARM_COORDINATOR_NAME);
  await h.service.settleTurn(
    swarmId,
    SWARM_COORDINATOR_NAME,
    coord.active_session_id!,
    coord.active_grant_id!,
    null,
    { outcome: 'succeeded' },
  );
  shouldFailRefresh = true;
  await h.service.ownerInvoke('swarm.send', {
    swarm_id: swarmId,
    text: 'Second turn after binding tamper',
    idempotency_key: 'send_dsh_fail',
  });
  await h.service.dispatchMemberTurn(swarmId, SWARM_COORDINATOR_NAME);
  const afterFail = h.store.getMember(swarmId, SWARM_COORDINATOR_NAME);
  assert.equal(afterFail.member_state, 'failed');
  assert.equal((afterFail.last_error as { code?: string } | null)?.code, 'NATIVE_CONFIG_CHANGED');
});

// ============================================================================
// Task 5: read_only member permissions & swarm_overview_update title fallback
// ============================================================================

test('Task 5: read_only worktree coercion, read_only tool scope, and swarm_overview_update summary/name/id title fallback', async (t) => {
  // Verify read_only depth-1 worker tool scope
  const roWorkerScope: ToolScope = parseToolScope({
    version: 1,
    permission_mode: 'read_only',
    modes: ['read'],
    command_execution_available: true,
    has_command_profiles: false,
    team_role: 'none',
    is_call_sidecar: false,
    has_calls: false,
    has_mcp_extensions: false,
    has_visual_origins: false,
    has_artifacts: true,
    swarm_role: 'worker',
    swarm_depth: 1,
  })!;
  const roTools = filterAgentToolNames(roWorkerScope);
  assert.ok(roTools.includes('files_read'));
  assert.ok(roTools.includes('files_search'));
  assert.ok(roTools.includes('swarm_status'));
  assert.ok(roTools.includes('swarm_post'));
  assert.ok(roTools.includes('swarm_read_board'));
  assert.ok(roTools.includes('swarm_inspect_evidence'));
  assert.ok(roTools.includes('swarm_schedule'));
  assert.equal(roTools.includes('changes_apply'), false);
  assert.equal(roTools.includes('commands_exec'), false);
  assert.equal(roTools.includes('swarm_overview_update'), false);
  assert.equal(roTools.includes('swarm_land_execute'), false);

  // Verify normalizeOverviewWorkstreamTitles fallback order: name -> summary(60 chars) -> id
  const longSummary = 'A'.repeat(80);
  const normalized = normalizeOverviewWorkstreamTitles({
    idempotency_key: 'ov_norm',
    workstreams: [
      { id: 'ws_1', summary: longSummary, status: 'in_progress' },
      { id: 'ws_2', name: 'Named Workstream', summary: 'Ignored when name present', status: 'pending' },
      { id: 'ws_3', status: 'verified' },
    ],
  }) as { workstreams: Array<{ id: string; title: string }> };
  assert.equal(normalized.workstreams[0]!.title, 'A'.repeat(60));
  assert.equal(normalized.workstreams[1]!.title, 'Named Workstream');
  assert.equal(normalized.workstreams[2]!.title, 'ws_3');
  assert.throws(
    () => normalizeOverviewWorkstreamTitles({ workstreams: [{ status: 'pending' }] }),
    { code: 'INVALID_REQUEST' },
  );

  // Integration: read_only worker spawn with workspace="worktree" coerces to inherit + notice,
  // and swarm_overview_update accepts workstreams missing title when summary is present.
  const h = createSwarmHarness();
  t.after(async () => {
    await h.service.close();
    h.db.close();
  });
  const started = (await h.service.ownerInvoke('swarm.start', {
    project_id: 'proj_1',
    host_conversation_id: 'conv_ro',
    prompt: 'Audit codebase',
    permission_ceiling: 'workspace_full',
    write_ceiling_confirmed: true,
    idempotency_key: 'start_ro_1',
  })) as SwarmSnapshot;
  const swarmId = started.swarm.id;
  await h.service.dispatchMemberTurn(swarmId, SWARM_COORDINATOR_NAME);
  const coordGrant = h.getGrant(h.dispatched[0]!.grant_id);

  const spawned = (await h.service.invoke(coordGrant, 'swarm_spawn', {
    idempotency_key: 'sp_scout',
    name: 'scout',
    brief: 'Read-only audit',
    permission: 'read_only',
    workspace: 'worktree',
  })) as { members: Array<{ workspace_mode: string; permission: string }>; notice?: string };
  assert.equal(spawned.members[0]!.permission, 'read_only');
  assert.equal(spawned.members[0]!.workspace_mode, 'inherit');
  assert.match(spawned.notice ?? '', /workspace="inherit"/);

  const overview = (await h.service.invoke(coordGrant, 'swarm_overview_update', {
    idempotency_key: 'ov_summary_fallback',
    workstreams: [
      { id: 'audit', summary: 'Audit all read-only subagent paths and report findings cleanly', status: 'in_progress' },
    ],
  })) as { overview: { workstreams: Array<{ id: string; title: string }> } };
  assert.equal(
    overview.overview.workstreams[0]!.title,
    'Audit all read-only subagent paths and report findings clean',
  );
});

// ============================================================================
// Task 6: Cross-provider Swarm autonomous scheduler (swarm_schedule)
// ============================================================================

test('Task 6a: Cron parser & computeNextCronTime handle steps, ranges, Sunday=7, Vixie OR, and invalid input', () => {
  // Base local time: 2026-12-10 10:07:30 (Thursday, DOW=4)
  const base = new Date(2026, 11, 10, 10, 7, 30, 0);
  const step15 = nextCronRun('*/15 * * * *', base);
  assert.ok(step15);
  assert.equal(step15.getHours(), 10);
  assert.equal(step15.getMinutes(), 15);
  assert.equal(step15.getSeconds(), 0);

  const nextMs = computeNextCronTime('*/15 * * * *', base.getTime());
  assert.equal(nextMs, step15.getTime());

  // Sunday as 7 (2026-12-13 is Sunday)
  const sunday = nextCronRun('0 12 * * 7', base);
  assert.ok(sunday);
  assert.equal(sunday.getDay(), 0);
  assert.equal(sunday.getDate(), 13);
  assert.equal(sunday.getHours(), 12);
  assert.equal(sunday.getMinutes(), 0);

  // Vixie OR semantics when both DOM and DOW are restricted: DOM=11 (Fri) OR DOW=0 (Sun) -> Dec 11
  const vixieOr = nextCronRun('0 9 11 * 0', base);
  assert.ok(vixieOr);
  assert.equal(vixieOr.getDate(), 11);
  assert.equal(vixieOr.getHours(), 9);

  // Invalid cron expressions fail with INVALID_REQUEST
  assert.throws(() => parseCron('* * * *'), { code: 'INVALID_REQUEST' });
  assert.throws(() => parseCron('60 * * * *'), { code: 'INVALID_REQUEST' });
  assert.throws(() => parseCron('*/0 * * * *'), { code: 'INVALID_REQUEST' });
});

test('Task 6b: swarm_schedule create/list/cancel, depth/target auth, due wake-ups, watchdog quiet exclusion, pause/resume/kill/shutdown & Owner RPC', async (t) => {
  const startMs = Date.parse('2026-12-10T10:00:00.000Z');
  const h = createSwarmHarness({ initialNowMs: startMs });
  t.after(async () => {
    await h.service.close();
    h.db.close();
  });

  const started = (await h.service.ownerInvoke('swarm.start', {
    project_id: 'proj_1',
    host_conversation_id: 'conv_sched',
    prompt: 'Coordinate scheduled monitoring',
    permission_ceiling: 'workspace_full',
    write_ceiling_confirmed: true,
    idempotency_key: 'start_sched_1',
  })) as SwarmSnapshot;
  const swarmId = started.swarm.id;
  assert.deepEqual(started.schedules, []);

  // Launch coordinator and verify <swarm_protocol> mentions swarm_schedule
  await h.service.dispatchMemberTurn(swarmId, SWARM_COORDINATOR_NAME);
  const coordCtx = h.dispatched[0]!;
  assert.match(coordCtx.prompt, /swarm_schedule/);
  const coordGrant = h.getGrant(coordCtx.grant_id);

  // Spawn a read_only depth-1 worker and another worker to test authorization boundaries
  await h.service.invoke(coordGrant, 'swarm_spawn', {
    idempotency_key: 'sp_w1',
    name: 'worker-a',
    brief: 'Monitor build',
    permission: 'read_only',
    workspace: 'inherit',
  });
  await h.service.invoke(coordGrant, 'swarm_spawn', {
    idempotency_key: 'sp_w2',
    name: 'worker-b',
    brief: 'Second worker',
    permission: 'read_only',
    workspace: 'inherit',
  });

  // Add an in-progress overview workstream to verify watchdog doesn't false-stall while a schedule is active
  await h.service.invoke(coordGrant, 'swarm_overview_update', {
    idempotency_key: 'ov_1',
    workstreams: [{ id: 'monitor', title: 'Monitor deployment', status: 'in_progress' }],
  });

  // Create a one-shot delay schedule for coordinator (default target)
  const delayRes = (await h.service.invoke(coordGrant, 'swarm_schedule', {
    action: 'create',
    idempotency_key: 'sched_delay_1',
    name: 'Check CI build',
    prompt: 'Inspect CI status and spawn a fixer worker if needed.',
    delay_seconds: 60,
  })) as { action: string; replayed: boolean; schedule: SwarmScheduleRecord };
  assert.equal(delayRes.action, 'create');
  assert.equal(delayRes.replayed, false);
  assert.equal(delayRes.schedule.target_name, SWARM_COORDINATOR_NAME);
  assert.equal(delayRes.schedule.trigger, 'delay');
  assert.equal(delayRes.schedule.max_runs, 1);
  assert.equal(delayRes.schedule.status, 'active');

  // Idempotent replay returns exact same schedule; mismatched payload throws IDEMPOTENCY_CONFLICT
  const delayReplay = (await h.service.invoke(coordGrant, 'swarm_schedule', {
    action: 'create',
    idempotency_key: 'sched_delay_1',
    name: 'Check CI build',
    prompt: 'Inspect CI status and spawn a fixer worker if needed.',
    delay_seconds: 60,
  })) as { replayed: boolean; schedule: SwarmScheduleRecord };
  assert.equal(delayReplay.replayed, true);
  assert.equal(delayReplay.schedule.id, delayRes.schedule.id);

  await assert.rejects(
    h.service.invoke(coordGrant, 'swarm_schedule', {
      action: 'create',
      idempotency_key: 'sched_delay_1',
      prompt: 'Different prompt with reused key',
      delay_seconds: 60,
    }),
    { code: 'IDEMPOTENCY_CONFLICT' },
  );

  // Create a repeating interval schedule (max_runs=2) targeting worker-a
  const intervalRes = (await h.service.invoke(coordGrant, 'swarm_schedule', {
    action: 'create',
    idempotency_key: 'sched_int_1',
    name: 'Heartbeat',
    prompt: 'Check status and report',
    target_name: 'worker-a',
    interval_seconds: 30,
    max_runs: 2,
  })) as { schedule: SwarmScheduleRecord };
  assert.equal(intervalRes.schedule.trigger, 'interval');
  assert.equal(intervalRes.schedule.max_runs, 2);

  // Verify swarm_status MCP tool AND swarm.snapshot Owner RPC expose schedules
  const statusRes = (await h.service.invoke(coordGrant, 'swarm_status', {})) as {
    schedules: SwarmScheduleRecord[];
  };
  assert.equal(statusRes.schedules.length, 2);
  const snapRes = (await h.service.ownerInvoke('swarm.snapshot', { swarm_id: swarmId })) as SwarmSnapshot;
  assert.equal(snapRes.schedules.length, 2);

  // Dispatch worker-a and test depth-1 worker permissions + <swarm_protocol>
  await h.service.dispatchMemberTurn(swarmId, 'worker-a');
  const w1Ctx = h.dispatched.find((d) => d.member.name === 'worker-a')!;
  assert.match(w1Ctx.prompt, /swarm_schedule/);
  const w1Grant = h.getGrant(w1Ctx.grant_id);

  // Depth-1 worker CAN schedule for itself or coordinator, CANNOT schedule for worker-b
  const selfSched = (await h.service.invoke(w1Grant, 'swarm_schedule', {
    action: 'create',
    idempotency_key: 'w1_self_1',
    prompt: 'Self follow-up',
    target_name: 'worker-a',
    delay_seconds: 120,
  })) as { schedule: SwarmScheduleRecord };
  assert.equal(selfSched.schedule.created_by, 'worker-a');

  await assert.rejects(
    h.service.invoke(w1Grant, 'swarm_schedule', {
      action: 'create',
      idempotency_key: 'w1_forbid_b',
      prompt: 'Cross-worker wake',
      target_name: 'worker-b',
      delay_seconds: 60,
    }),
    { code: 'SCOPE_DENIED' },
  );

  // Depth-1 worker CANNOT cancel coordinator's schedule targeting coordinator
  await assert.rejects(
    h.service.invoke(w1Grant, 'swarm_schedule', {
      action: 'cancel',
      idempotency_key: 'w1_cancel_coord',
      schedule_id: delayRes.schedule.id,
    }),
    { code: 'SCOPE_DENIED' },
  );

  // Depth-1 worker CAN cancel its own schedule
  const cancelledSelf = (await h.service.invoke(w1Grant, 'swarm_schedule', {
    action: 'cancel',
    idempotency_key: 'w1_cancel_self',
    schedule_id: selfSched.schedule.id,
  })) as { schedule: SwarmScheduleRecord };
  assert.equal(cancelledSelf.schedule.status, 'cancelled');
  assert.equal(cancelledSelf.schedule.cancelled_by, 'worker-a');

  // Depth-2 helper CANNOT call swarm_schedule
  await h.service.invoke(w1Grant, 'swarm_spawn', {
    idempotency_key: 'sp_h2',
    name: 'helper-2',
    brief: 'Helper',
    permission: 'read_only',
    workspace: 'inherit',
  });
  await h.service.dispatchMemberTurn(swarmId, 'helper-2');
  const h2Ctx = h.dispatched.find((d) => d.member.name === 'helper-2')!;
  const h2Grant = h.getGrant(h2Ctx.grant_id);
  await assert.rejects(
    h.service.invoke(h2Grant, 'swarm_schedule', { action: 'list' }),
    { code: 'SCOPE_DENIED' },
  );

  // Settle turns so coordinator enters waiting_for_user standby and workers enter waiting
  await h.service.settleTurn(swarmId, SWARM_COORDINATOR_NAME, coordCtx.session_id, coordCtx.grant_id, null, {
    outcome: 'succeeded',
  });
  await h.service.settleTurn(swarmId, 'worker-a', w1Ctx.session_id, w1Ctx.grant_id, null, {
    outcome: 'succeeded',
  });
  await h.service.settleTurn(swarmId, 'helper-2', h2Ctx.session_id, h2Ctx.grant_id, null, {
    outcome: 'succeeded',
  });
  h.store.updateMemberState(swarmId, SWARM_COORDINATOR_NAME, { member_state: 'waiting_for_user' });

  // Before schedules are due, watchdog must treat Swarm as healthy (awaiting_scheduled_wakeup), no stall nudge!
  h.setNow(startMs + 20_000);
  const earlyTick = await h.service.runWatchdogTick(h.getNow());
  assert.equal(earlyTick.length, 1);
  assert.equal(earlyTick[0]!.actions.length, 0);

  // Advance to +35s: interval schedule for worker-a fires run 1/2!
  h.setNow(startMs + 35_000);
  await h.service.runWatchdogTick(h.getNow());
  await new Promise((r) => setTimeout(r, 30));
  const afterRun1 = h.store.schedules.get(swarmId, intervalRes.schedule.id);
  assert.equal(afterRun1.run_count, 1);
  assert.equal(afterRun1.status, 'active');
  assert.ok(afterRun1.last_board_seq !== null);
  const workerATurns1 = h.dispatched.filter((d) => d.member.name === 'worker-a');
  assert.equal(workerATurns1.length, 2, 'worker-a must have been woken by scheduled directive');

  // Settle worker-a turn 2
  const w1Run2 = workerATurns1[1]!;
  await h.service.settleTurn(swarmId, 'worker-a', w1Run2.session_id, w1Run2.grant_id, null, {
    outcome: 'succeeded',
  });

  // Advance to +65s: delay schedule for waiting_for_user coordinator fires AND interval run 2/2 fires!
  const coordTurnsBefore = h.dispatched.filter((d) => d.member.name === SWARM_COORDINATOR_NAME).length;
  h.setNow(startMs + 65_000);
  await h.service.runWatchdogTick(h.getNow());
  await new Promise((r) => setTimeout(r, 30));

  const delayAfter = h.store.schedules.get(swarmId, delayRes.schedule.id);
  assert.equal(delayAfter.run_count, 1);
  assert.equal(delayAfter.status, 'completed');
  assert.equal(delayAfter.next_run_at, null);

  const intervalAfter = h.store.schedules.get(swarmId, intervalRes.schedule.id);
  assert.equal(intervalAfter.run_count, 2);
  assert.equal(intervalAfter.status, 'completed');
  assert.equal(intervalAfter.next_run_at, null);

  const coordTurnsAfter = h.dispatched.filter((d) => d.member.name === SWARM_COORDINATOR_NAME).length;
  assert.equal(
    coordTurnsAfter,
    coordTurnsBefore + 1,
    'delay schedule must unblock waiting_for_user coordinator and wake it',
  );

  // Settle coordinator and worker-a
  const latestCoord = h.dispatched.filter((d) => d.member.name === SWARM_COORDINATOR_NAME).at(-1)!;
  const latestCoordGrant = h.getGrant(latestCoord.grant_id);

  // Create two more schedules to test pause/resume, owner cancel, member kill, and shutdown
  const cronRes = (await h.service.invoke(latestCoordGrant, 'swarm_schedule', {
    action: 'create',
    idempotency_key: 'sched_cron_1',
    name: 'Every 5m cron',
    prompt: 'Cron check',
    cron: '*/5 * * * *',
  })) as { schedule: SwarmScheduleRecord };
  const targetW2 = (await h.service.invoke(latestCoordGrant, 'swarm_schedule', {
    action: 'create',
    idempotency_key: 'sched_w2_1',
    name: 'Worker B check',
    prompt: 'Ping worker-b',
    target_name: 'worker-b',
    delay_seconds: 600,
  })) as { schedule: SwarmScheduleRecord };
  const targetOwnerCancel = (await h.service.invoke(latestCoordGrant, 'swarm_schedule', {
    action: 'create',
    idempotency_key: 'sched_cancel_owner',
    name: 'To be cancelled by owner',
    prompt: 'Never run',
    delay_seconds: 600,
  })) as { schedule: SwarmScheduleRecord };

  // Owner RPC swarm.schedule.cancel cancels schedule & returns updated snapshot
  const ownerCancelled = (await h.service.ownerInvoke('swarm.schedule.cancel', {
    swarm_id: swarmId,
    schedule_id: targetOwnerCancel.schedule.id,
    idempotency_key: 'owner_cancel_1',
  })) as { schedule: SwarmScheduleRecord; snapshot: SwarmSnapshot };
  assert.equal(ownerCancelled.schedule.status, 'cancelled');
  assert.equal(ownerCancelled.schedule.cancelled_by, 'owner');
  assert.ok(
    ownerCancelled.snapshot.schedules.some(
      (s) => s.id === targetOwnerCancel.schedule.id && s.status === 'cancelled',
    ),
  );
  // Mismatched idempotency key conflicts
  await assert.rejects(
    h.service.ownerInvoke('swarm.schedule.cancel', {
      swarm_id: swarmId,
      schedule_id: cronRes.schedule.id,
      idempotency_key: 'owner_cancel_1',
    }),
    { code: 'IDEMPOTENCY_CONFLICT' },
  );

  // Pause Swarm -> active schedules pause and do NOT fire even past next_run_at
  await h.service.ownerInvoke('swarm.pause', { swarm_id: swarmId, reason: 'Maintenance' });
  assert.equal(h.store.schedules.get(swarmId, cronRes.schedule.id).status, 'paused');
  const cronDueMs = Date.parse(cronRes.schedule.next_run_at!);
  h.setNow(cronDueMs + 10_000);
  const firedWhilePaused = await h.service.runDueSchedules(h.getNow());
  assert.equal(firedWhilePaused.length, 0);
  assert.equal(h.store.schedules.get(swarmId, cronRes.schedule.id).run_count, 0);

  // Resume Swarm -> paused schedule becomes active and fires once on tick
  await h.service.ownerInvoke('swarm.resume', { swarm_id: swarmId });
  assert.equal(h.store.schedules.get(swarmId, cronRes.schedule.id).status, 'active');
  const firedAfterResume = await h.service.runDueSchedules(h.getNow());
  assert.equal(firedAfterResume.length, 1);
  assert.equal(firedAfterResume[0]!.id, cronRes.schedule.id);
  assert.equal(firedAfterResume[0]!.run_count, 1);

  // Killing worker-b cancels schedules targeting worker-b (while keeping cronRes active)
  await h.service.ownerInvoke('swarm.member_kill', {
    swarm_id: swarmId,
    target_name: 'worker-b',
    worktree_action: 'force_discard',
    idempotency_key: 'kill_w2',
  });
  assert.equal(h.store.schedules.get(swarmId, targetW2.schedule.id).status, 'cancelled');
  assert.equal(h.store.schedules.get(swarmId, cronRes.schedule.id).status, 'active');

  // Shutting down Swarm cancels all remaining active schedules
  await h.service.ownerInvoke('swarm.shutdown', {
    swarm_id: swarmId,
    force: true,
    idempotency_key: 'shutdown_sched_1',
  });
  assert.equal(h.store.schedules.get(swarmId, cronRes.schedule.id).status, 'cancelled');
});

test('Task 6c: precise scheduleTimer auto-fires due schedule on recoverProject without waiting for watchdog poll', async (t) => {
  const db = new DatabaseSync(':memory:');
  const store = new SwarmStore(db);
  const grants: Grant[] = [];
  const dispatched: SwarmTurnDispatchContext[] = [];
  let grantSeq = 0;

  const mockHost = {
    config: { workspace: { id: 'proj_timer' }, state_dir: 'D:/tmp/cn-timer-test', grants },
    store: {
      revoke: () => {},
      localGet: () => {
        throw new Error('NOT_FOUND');
      },
      reconciliation: () => null,
      db: new DatabaseSync(':memory:'),
    },
    commands: { running: new Map() },
  } as unknown as Host;

  const service = new SwarmService(db, store, {
    host: () => mockHost,
    profiles: {
      get: () =>
        ({
          id: 'prof_1',
          name: 'Claude',
          provider: 'claude',
          node_id: 'local',
          model: 'claude-opus-4-6',
          reasoning_effort: 'high',
          revision: 1,
        }) as never,
    },
    sessions: {
      create: () => {
        throw new Error('unused');
      },
      cancel: () => ({ id: 'c', status: 'cancelled' }) as never,
      get: () => ({ id: 's' }) as never,
    },
    resolveHostConversation: () => ({
      agent_profile_id: 'prof_1',
      checkout_id: 'primary',
      model: 'claude-opus-4-6',
      reasoning_effort: 'high',
    }),
    issueGrant: async (input) => {
      const id = `grant_t_${++grantSeq}`;
      grants.push({
        id,
        token_hash: 'sha256:' + '0'.repeat(64),
        session_id: input.session_id,
        workspace_id: input.project_id,
        permission_mode: input.permission_mode,
        modes: input.modes,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        command_profiles: [],
        browser_ids: [],
        visual_origins: [],
        artifact_ids: [],
        approval_tools: [],
        workspace_jailed: input.workspace_jailed,
        swarm: input.swarm,
      });
      return { id };
    },
    dispatchTurn: async (ctx) => {
      dispatched.push(ctx);
    },
  });
  t.after(async () => {
    await service.close();
    db.close();
  });

  const started = (await service.ownerInvoke('swarm.start', {
    project_id: 'proj_timer',
    host_conversation_id: 'conv_timer',
    prompt: 'Timer test',
    permission_ceiling: 'read_only',
    idempotency_key: 'start_timer_1',
  })) as SwarmSnapshot;
  const swarmId = started.swarm.id;
  await service.dispatchMemberTurn(swarmId, SWARM_COORDINATOR_NAME);
  const coordCtx = dispatched[0]!;
  const coordGrant = grants.find((g) => g.id === coordCtx.grant_id)!;

  const created = (await service.invoke(coordGrant, 'swarm_schedule', {
    action: 'create',
    idempotency_key: 'timer_auto_1',
    name: 'Fast timer',
    prompt: 'Auto-fired by precise timer',
    delay_seconds: 60,
  })) as { schedule: SwarmScheduleRecord };

  await service.settleTurn(swarmId, SWARM_COORDINATOR_NAME, coordCtx.session_id, coordCtx.grant_id, null, {
    outcome: 'succeeded',
  });
  // Simulate persisted schedule becoming due in 60ms upon project reopen (no watchdog started!)
  db.prepare('UPDATE swarm_schedules SET next_run_at = ? WHERE id = ?').run(
    new Date(Date.now() + 60).toISOString(),
    created.schedule.id,
  );
  await service.recoverProject('proj_timer');

  // Wait up to 600ms for the precise timer to fire automatically without calling runWatchdogTick
  const deadline = Date.now() + 600;
  while (Date.now() < deadline && store.schedules.get(swarmId, created.schedule.id).run_count < 1) {
    await new Promise((r) => setTimeout(r, 25));
  }
  const fired = store.schedules.get(swarmId, created.schedule.id);
  assert.equal(fired.run_count, 1, 'precise timer must fire automatically after recoverProject');
  assert.equal(fired.status, 'completed');
  assert.ok(fired.last_board_seq !== null);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(
    dispatched.filter((d) => d.member.name === SWARM_COORDINATOR_NAME).length,
    2,
    'coordinator must be woken automatically by the precise schedule timer',
  );
});
