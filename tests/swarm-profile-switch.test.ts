import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import type { Grant } from '../packages/contracts/src/index.ts';
import type { Host } from '../packages/p0-host/src/host.ts';
import {
  SwarmStore,
  SWARM_COORDINATOR_NAME,
  type SwarmSnapshot,
} from '../packages/swarm/src/index.ts';
import {
  SwarmService,
  type SwarmTurnDispatchContext,
  type SwarmTurnSettlement,
} from '../packages/coordinator/src/swarm-service.ts';

function createProfileSwitchHarness() {
  const hooks: { snapshot?: () => Promise<void>; catalog?: () => Promise<void>; grant?: () => Promise<void> } = {};
  const db = new DatabaseSync(':memory:');
  const store = new SwarmStore(db);
  const grants: Grant[] = [];
  const revoked = new Set<string>();
  const cancelledSessions: string[] = [];
  const dispatched: SwarmTurnDispatchContext[] = [];
  const events: Array<{ kind: string; payload: Record<string, unknown> }> = [];
  const hostSyncCalls: Array<{
    conversationId: string;
    options: { model: string | null; reasoning_effort: string | null };
  }> = [];
  let grantSeq = 0;
  let nowCounter = Date.parse('2026-12-11T20:00:00.000Z');

  const mockHost = {
    config: {
      workspace: { id: 'proj_sw' },
      state_dir: os.tmpdir(),
      grants,
    },
    store: {
      revoke: (id: string) => { revoked.add(id); },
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

  const profiles = new Map<string, any>([
    [
      'prof_agy_mac',
      {
        id: 'prof_agy_mac',
        name: 'Gemini-Mac',
        provider: 'antigravity',
        node_id: 'node_mac',
        model: 'gemini-4-neon',
        reasoning_effort: 'high',
        revision: 1,
        archived_at: null,
      },
    ],
    [
      'prof_claude_local',
      {
        id: 'prof_claude_local',
        name: 'Claude-Local',
        provider: 'claude',
        node_id: 'local',
        model: 'claude-opus-4-6',
        reasoning_effort: 'high',
        revision: 1,
        archived_at: null,
      },
    ],
    [
      'prof_codex_local',
      {
        id: 'prof_codex_local',
        name: 'Codex-Local',
        provider: 'codex',
        node_id: 'local',
        model: 'gpt-6.3-astra',
        reasoning_effort: 'high',
        revision: 1,
        archived_at: null,
      },
    ],
    [
      'prof_dsh_local',
      {
        id: 'prof_dsh_local',
        name: 'DeepSeek-Local',
        provider: 'dsh',
        node_id: 'local',
        model: 'deepseek-reasoner',
        reasoning_effort: 'high',
        revision: 1,
        archived_at: null,
      },
    ],
    [
      'prof_minimax_local',
      {
        id: 'prof_minimax_local',
        name: 'MiniMax-Local',
        provider: 'minimax',
        node_id: 'local',
        model: 'MiniMax-M4',
        reasoning_effort: 'high',
        revision: 1,
        archived_at: null,
      },
    ],
    [
      'prof_archived',
      {
        id: 'prof_archived',
        name: 'Archived-Profile',
        provider: 'claude',
        node_id: 'local',
        model: 'claude-opus-4-6',
        revision: 1,
        archived_at: '2026-12-01T00:00:00.000Z',
      },
    ],
  ]);

  const catalogs = new Map<string, any>([
    [
      'prof_claude_local',
      {
        provider: 'claude',
        current_model: 'claude-opus-4-6',
        models: [
          {
            id: 'claude-opus-4-6',
            name: 'Claude Opus 4.6',
            is_default: true,
            default_reasoning_effort: 'high',
            reasoning_efforts: [
              { id: 'low', name: 'Low' },
              { id: 'medium', name: 'Medium' },
              { id: 'high', name: 'High' },
            ],
          },
          {
            id: 'claude-sonnet-4-6',
            name: 'Claude Sonnet 4.6',
            is_default: false,
            default_reasoning_effort: 'medium',
            reasoning_efforts: [
              { id: 'low', name: 'Low' },
              { id: 'medium', name: 'Medium' },
              { id: 'high', name: 'High' },
            ],
          },
        ],
      },
    ],
    [
      'prof_codex_local',
      {
        provider: 'codex',
        current_model: 'gpt-6.3-astra',
        models: [
          {
            id: 'gpt-6.3-astra',
            name: 'GPT 6.3 Astra',
            is_default: true,
            default_reasoning_effort: 'high',
            reasoning_efforts: [
              { id: 'medium', name: 'Medium' },
              { id: 'high', name: 'High' },
              { id: 'xhigh', name: 'XHigh' },
            ],
          },
        ],
      },
    ],
    [
      'prof_dsh_local',
      {
        provider: 'dsh',
        current_model: 'deepseek-reasoner',
        models: [
          {
            id: 'deepseek-reasoner',
            name: 'DeepSeek Reasoner',
            is_default: true,
            default_reasoning_effort: 'high',
            reasoning_efforts: [{ id: 'high', name: 'High' }],
          },
        ],
      },
    ],
  ]);

  let customDispatch:
    | ((ctx: SwarmTurnDispatchContext) => Promise<SwarmTurnSettlement | void>)
    | null = null;

  let hostProfileId = 'prof_agy_mac';
  const service = new SwarmService(db, store, {
    host: () => mockHost,
    profiles: {
      get: (profileId: string) => {
        const p = profiles.get(profileId);
        if (!p) throw new Error('Profile not found: ' + profileId);
        return p;
      },
    },
    sessions: {
      create: () => {
        throw new Error('Mock dispatchTurn intercepts session creation');
      },
      cancel: (sessionId: string) => {
        cancelledSessions.push(sessionId);
        return { id: sessionId, status: 'cancelled' } as never;
      },
      get: () => ({ id: 's' }) as never,
    },
    resolveHostConversation: () => ({
      agent_profile_id: hostProfileId,
      checkout_id: 'primary',
      model: 'gemini-4-neon',
      reasoning_effort: 'high',
    }),
    resolveHostConversationContext: () => ({
      agent_profile_id: hostProfileId,
      agent_profile_name: 'Gemini-Mac',
      provider: 'antigravity',
      node_id: 'node_mac',
      model: 'gemini-4-neon',
      reasoning_effort: 'high',
      cc_handoff_summary: '### 1. Primary Request and Intent\nCoordinate full-stack Crossnode upgrade.',
      last_session_id: 'sess_host_1',
    }),
    listModels: async (profileId: string) => {
      await hooks.catalog?.();
      return catalogs.get(profileId) ?? null;
    },
    syncCoordinatorRuntimeOptionsToHost: (conversationId, options) => {
      hostSyncCalls.push({ conversationId, options });
    },
    event: (kind, payload) => {
      events.push({ kind, payload });
    },
    nowMs: () => {
      nowCounter += 1000;
      return nowCounter;
    },
    readWorkspaceSnapshot: async () => {
      await hooks.snapshot?.();
      return {
        checkout_id: 'primary',
        is_git: true,
        branch: 'feat/vnext-workspace',
        head_oid: 'ad9acbc',
        tree_oid: 'ad9acbc',
        dirty_files: [],
      };
    },
    issueGrant: async (input) => {
      const id = `grant_sw_${++grantSeq}`;
      const grant: Grant = {
        id,
        token_hash: '0'.repeat(64),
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
      };
      grants.push(grant);
      await hooks.grant?.();
      return { id };
    },
    dispatchTurn: async (ctx) => {
      dispatched.push(ctx);
      if (customDispatch) return await customDispatch(ctx);
      return undefined;
    },
  });

  const waitForDispatch = async (count: number, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (dispatched.length < count && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(dispatched.length >= count, `Expected >= ${count} dispatches, got ${dispatched.length}`);
  };

  return {
    db,
    hooks,
    revoked,
    profiles,
    store,
    service,
    grants,
    dispatched,
    cancelledSessions,
    events,
    hostSyncCalls,
    waitForDispatch,
    setCustomDispatch: (
      fn: ((ctx: SwarmTurnDispatchContext) => Promise<SwarmTurnSettlement | void>) | null,
    ) => {
      customDispatch = fn;
    },
  };
}

test('swarm.member_switch_profile switches @coordinator across profiles independently of host conversation (decoupled foreground/background)', async (t) => {
  const h = createProfileSwitchHarness();
  t.after(async () => {
    await h.service.close();
    h.db.close();
  });

  const started = (await h.service.ownerInvoke('swarm.start', {
    project_id: 'proj_sw',
    host_conversation_id: 'conv_host_1',
    prompt: 'Start coordinating Epics 1-4.',
    permission_ceiling: 'workspace_full',
    write_ceiling_confirmed: true,
    idempotency_key: 'start_sw_1',
  })) as SwarmSnapshot;

  await h.waitForDispatch(1);
  const c0 = h.dispatched[0]!;
  await h.service.settleTurn(
    started.swarm.id,
    SWARM_COORDINATOR_NAME,
    c0.session_id,
    c0.grant_id,
    null,
    { outcome: 'succeeded', final_assistant_text: 'Initial coordinator turn done.' },
  );
  assert.equal(started.coordinator_decoupled, false);
  assert.equal(started.host_agent_profile?.agent_profile_id, 'prof_agy_mac');
  assert.equal(started.coordinator_profile?.agent_profile_id, 'prof_agy_mac');

  // Switch @coordinator from Gemini-Mac (antigravity/node_mac) -> Claude-Local (claude/local)
  const switched = (await h.service.ownerInvoke('swarm.member_switch_profile', {
    swarm_id: started.swarm.id,
    target_name: SWARM_COORDINATOR_NAME,
    agent_profile_id: 'prof_claude_local',
    model: 'claude-sonnet-4-6',
    reasoning_effort: 'high',
    reason: 'Switch coordinator to Claude while keeping Gemini-Mac on foreground chat',
    idempotency_key: 'switch_coord_1',
  })) as any;

  assert.equal(switched.applied, 'immediate');
  assert.equal(switched.agent_profile_id, 'prof_claude_local');
  assert.equal(switched.provider, 'claude');
  assert.equal(switched.node_id, 'local');
  assert.equal(switched.model, 'claude-sonnet-4-6');
  assert.equal(switched.reasoning_effort, 'high');
  assert.equal(switched.previous_agent_profile_id, 'prof_agy_mac');
  assert.equal(switched.previous_provider, 'antigravity');
  assert.equal(switched.decoupled_from_host, true);
  assert.equal(switched.context_continuity, 'handoff_reincarnated');
  assert.equal(switched.snapshot.coordinator_decoupled, true);
  assert.equal(switched.snapshot.host_agent_profile.agent_profile_id, 'prof_agy_mac');
  assert.equal(switched.snapshot.coordinator_profile.agent_profile_id, 'prof_claude_local');

  // Foreground host conversation runtime options must NOT be overwritten when @coordinator is decoupled!
  assert.equal(h.hostSyncCalls.length, 0);

  // Changing model on the foreground host toolbar must NOT clobber decoupled @coordinator either!
  await h.service.syncHostConversationRuntimeOptions('conv_host_1', {
    model: 'gemini-4-carbon',
    reasoning_effort: 'medium',
  });
  const afterToolbarChange = h.store.getMember(started.swarm.id, SWARM_COORDINATOR_NAME);
  assert.equal(afterToolbarChange.agent_profile_id, 'prof_claude_local');
  assert.equal(afterToolbarChange.model, 'claude-sonnet-4-6');

  // Idempotent replay with same idempotency_key returns exact result; mismatched payload throws IDEMPOTENCY_CONFLICT
  const replayed = (await h.service.ownerInvoke('swarm.member_switch_profile', {
    swarm_id: started.swarm.id,
    target_name: SWARM_COORDINATOR_NAME,
    agent_profile_id: 'prof_claude_local',
    model: 'claude-sonnet-4-6',
    reasoning_effort: 'high',
    reason: 'Switch coordinator to Claude while keeping Gemini-Mac on foreground chat',
    idempotency_key: 'switch_coord_1',
  })) as any;
  assert.equal(replayed.member_epoch, switched.member_epoch);

  await assert.rejects(
    () =>
      h.service.ownerInvoke('swarm.member_switch_profile', {
        swarm_id: started.swarm.id,
        target_name: SWARM_COORDINATOR_NAME,
        agent_profile_id: 'prof_codex_local',
        idempotency_key: 'switch_coord_1',
      }),
    { code: 'IDEMPOTENCY_CONFLICT' },
  );

  // Dispatching a new message wakes @coordinator on its new Claude profile with <swarm_self_handoff_pack> + <cc_handoff_summary>!
  await h.service.ownerInvoke('swarm.send', {
    swarm_id: started.swarm.id,
    text: 'Check worker progress.',
    idempotency_key: 'send_after_coord_switch',
  });
  await h.waitForDispatch(2);
  const secondTurn = h.dispatched[1]!;
  assert.equal(secondTurn.member.agent_profile_id, 'prof_claude_local');
  assert.equal(secondTurn.member.provider, 'claude');
  assert.equal(secondTurn.resume_from, undefined);
  assert.match(secondTurn.prompt, /<swarm_self_handoff_pack/);
  assert.match(secondTurn.prompt, /old_provider="antigravity"/);
  assert.match(secondTurn.prompt, /new_provider="claude"/);
  assert.match(secondTurn.prompt, /<cc_handoff_summary>/);
});

test('swarm.member_switch_profile supports ALL workers (immediate, deferred while working, DSH ephemeral home, model+effort validation)', async (t) => {
  const h = createProfileSwitchHarness();
  t.after(async () => {
    await h.service.close();
    h.db.close();
  });

  const started = (await h.service.ownerInvoke('swarm.start', {
    project_id: 'proj_sw',
    host_conversation_id: 'conv_host_2',
    prompt: 'Spawn worker and test cross-profile switching.',
    permission_ceiling: 'workspace_full',
    write_ceiling_confirmed: true,
    idempotency_key: 'start_sw_2',
  })) as SwarmSnapshot;
  await h.waitForDispatch(1);

  // Coordinator spawns a helper worker `worker-alpha`
  const coordGrant = h.grants[0]!;
  let releaseWorkerTurn!: () => void;
  const workerTurnGate = new Promise<void>((resolve) => {
    releaseWorkerTurn = resolve;
  });
  h.setCustomDispatch(async (ctx) => {
    if (ctx.member.name === 'worker-alpha' && h.dispatched.filter((d) => d.member.name === 'worker-alpha').length === 1) {
      await workerTurnGate;
    }
    return undefined;
  });

  await h.service.invoke(coordGrant, 'swarm_spawn', {
    idempotency_key: 'spawn_alpha_1',
    name: 'worker-alpha',
    brief: 'Implement backend module alpha.',
    permission: 'workspace_full',
    workspace: 'inherit',
  });
  await h.waitForDispatch(2);

  // Worker is currently `working` -> switching profile without cancel_active_turn schedules a DEFERRED cross-profile switch!
  const deferred = (await h.service.ownerInvoke('swarm.member_switch_profile', {
    swarm_id: started.swarm.id,
    target_name: 'worker-alpha',
    agent_profile_id: 'prof_codex_local',
    model: 'gpt-6.3-astra',
    reasoning_effort: 'xhigh',
    idempotency_key: 'switch_worker_deferred_1',
  })) as any;
  assert.equal(deferred.applied, 'deferred');
  assert.equal(deferred.context_continuity, 'deferred');
  assert.equal(deferred.pending_model_switch.agent_profile_id, 'prof_codex_local');
  assert.equal(deferred.pending_model_switch.model, 'gpt-6.3-astra');
  assert.equal(deferred.pending_model_switch.reasoning_effort, 'xhigh');

  // Release and settle the active turn -> deferred cross-profile switch applies automatically on turn settle!
  const wCtx = h.dispatched.find((d) => d.member.name === 'worker-alpha')!;
  releaseWorkerTurn();
  await h.service.settleTurn(
    started.swarm.id,
    'worker-alpha',
    wCtx.session_id,
    wCtx.grant_id,
    SWARM_COORDINATOR_NAME,
    { outcome: 'succeeded', final_assistant_text: 'Worker alpha turn 1 completed.' },
  );
  const settleDeadline = Date.now() + 2000;
  while (
    h.store.getMember(started.swarm.id, 'worker-alpha').agent_profile_id !== 'prof_codex_local' &&
    Date.now() < settleDeadline
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }

  const afterDeferred = h.store.getMember(started.swarm.id, 'worker-alpha');
  assert.equal(afterDeferred.agent_profile_id, 'prof_codex_local');
  assert.equal(afterDeferred.provider, 'codex');
  assert.equal(afterDeferred.model, 'gpt-6.3-astra');
  assert.equal(afterDeferred.reasoning_effort, 'xhigh');
  assert.equal(afterDeferred.pending_model_switch, null);

  // Invalid model for target profile must reject with INVALID_REQUEST
  await assert.rejects(
    () =>
      h.service.ownerInvoke('swarm.member_switch_profile', {
        swarm_id: started.swarm.id,
        target_name: 'worker-alpha',
        agent_profile_id: 'prof_dsh_local',
        model: 'non-existent-model',
        idempotency_key: 'switch_worker_bad_model',
      }),
    { code: 'INVALID_REQUEST' },
  );

  // Archived profile must reject with AGENT_PROFILE_ARCHIVED
  await assert.rejects(
    () =>
      h.service.ownerInvoke('swarm.member_switch_profile', {
        swarm_id: started.swarm.id,
        target_name: 'worker-alpha',
        agent_profile_id: 'prof_archived',
        idempotency_key: 'switch_worker_archived',
      }),
    { code: 'AGENT_PROFILE_ARCHIVED' },
  );

  // Switch worker to DSH -> allocates ephemeral_dsh_home; switch away from DSH -> clears ephemeral_dsh_home!
  const toDsh = (await h.service.ownerInvoke('swarm.member_switch_profile', {
    swarm_id: started.swarm.id,
    target_name: 'worker-alpha',
    agent_profile_id: 'prof_dsh_local',
    model: 'deepseek-reasoner',
    reasoning_effort: 'high',
    idempotency_key: 'switch_worker_to_dsh',
  })) as any;
  assert.equal(toDsh.provider, 'dsh');
  assert.ok(
    h.store.getMember(started.swarm.id, 'worker-alpha').ephemeral_dsh_home,
    'switching into DSH must allocate an isolated ephemeral_dsh_home',
  );

  const toMinimax = (await h.service.ownerInvoke('swarm.member_switch_model', {
    swarm_id: started.swarm.id,
    target_name: 'worker-alpha',
    agent_profile_id: 'prof_minimax_local',
    model: 'MiniMax-M4',
    reasoning_effort: 'high',
    idempotency_key: 'switch_worker_via_switch_model_compat',
  })) as any;
  assert.equal(toMinimax.provider, 'minimax');
  assert.equal(
    h.store.getMember(started.swarm.id, 'worker-alpha').ephemeral_dsh_home,
    null,
    'switching away from DSH must clear ephemeral_dsh_home',
  );
});

async function startSwitchFixture(t: import('node:test').TestContext) {
  const h = createProfileSwitchHarness();
  t.after(async () => { await h.service.close(); h.db.close(); });
  const started = await h.service.ownerInvoke('swarm.start', {
    project_id: 'proj_sw', host_conversation_id: 'chat', prompt: 'Coordinate work',
    permission_ceiling: 'workspace_full', write_ceiling_confirmed: true, idempotency_key: 'start',
  }) as SwarmSnapshot;
  await h.waitForDispatch(1);
  const swarm_id = started.swarm.id;
  const target_name = SWARM_COORDINATOR_NAME;
  const ctx = h.dispatched[0]!;
  const settle = () => h.service.settleTurn(swarm_id, target_name, ctx.session_id, ctx.grant_id, null,
    { outcome: 'succeeded', native_session_id: 'old_native', final_assistant_text: 'Done' });
  return { ...h, settle, member: () => h.store.getMember(swarm_id, target_name),
    change: { swarm_id, target_name, agent_profile_id: 'prof_claude_local', idempotency_key: 'switch' } };
}

test('a stale workspace snapshot cannot overwrite a competing profile switch', async t => {
  const h = await startSwitchFixture(t);
  await h.settle();
  h.hooks.snapshot = async () => {
    h.hooks.snapshot = undefined;
    await h.service.ownerInvoke('swarm.member_switch_profile', {
      ...h.change, agent_profile_id: 'prof_codex_local', idempotency_key: 'newer',
    });
  };
  await assert.rejects(h.service.ownerInvoke('swarm.member_switch_profile', h.change), { code: 'VERSION_CONFLICT' });
  assert.equal(h.member().agent_profile_id, 'prof_codex_local');
  assert.equal(h.member().native_session_id, null);
});

test('failed switch preparation cannot cancel the old active session or clear its grant', async t => {
  const h = await startSwitchFixture(t);
  const before = h.member();
  h.hooks.snapshot = async () => { throw new Error('Snapshot unavailable'); };
  await assert.rejects(h.service.ownerInvoke('swarm.member_switch_profile', { ...h.change, cancel_active_turn: true }));
  assert.deepEqual(h.cancelledSessions, []);
  assert.equal(h.member().active_session_id, before.active_session_id);
  assert.equal(h.member().active_grant_id, before.active_grant_id);
});

test('a stale model catalog cannot queue a switch after the previous turn settled', async t => {
  const h = await startSwitchFixture(t);
  h.hooks.catalog = h.settle;
  await assert.rejects(h.service.ownerInvoke('swarm.member_switch_profile', {
    ...h.change, model: 'claude-sonnet-4-6',
  }), { code: 'VERSION_CONFLICT' });
  assert.equal(h.member().pending_model_switch, null);
  assert.equal(h.member().native_session_id, 'old_native');
});

test('Grok and ZCode switches clear stale native IDs while retaining checkout and permission', async t => {
  const h = await startSwitchFixture(t);
  await h.settle();
  const before = h.member();
  for (const provider of ['grok', 'zcode']) {
    const id = 'prof_' + provider;
    h.profiles.set(id, { id, provider, revision: 2, name: provider, node_id: 'local', model: 'default', archived_at: null });
    await h.service.ownerInvoke('swarm.member_switch_profile', { ...h.change, agent_profile_id: id, idempotency_key: id });
    assert.equal(h.member().provider, provider);
    assert.equal(h.member().native_session_id, null);
    assert.equal(h.member().active_grant_id, null);
    assert.equal(h.member().checkout_id, before.checkout_id);
    assert.equal(h.member().permission, before.permission);
    assert.equal(h.member().reasoning_effort, null);
  }
});

test('a switch cannot replace the profile under a grant being issued for the old turn', async t => {
  const h = await startSwitchFixture(t);
  await h.settle();
  const before = h.member();
  let switchError: unknown;
  h.hooks.grant = async () => {
    try { await h.service.ownerInvoke('swarm.member_switch_profile', h.change); }
    catch (error) { switchError = error; }
  };
  await h.service.ownerInvoke('swarm.send', {
    swarm_id: before.swarm_id, text: 'Continue work', idempotency_key: 'next_turn',
  });
  await h.waitForDispatch(2);
  assert.equal(h.dispatched.length, 2);
  assert.equal(h.dispatched[1]!.member.agent_profile_id, before.agent_profile_id);
  assert.equal((switchError as { code?: string })?.code, 'BUSY');
  assert.equal(h.member().active_grant_id, h.grants[1]!.id);
});

test('a host toolbar change cannot replace a pending owner profile and model choice', async t => {
  const h = await startSwitchFixture(t);
  await h.service.ownerInvoke('swarm.member_switch_profile', { ...h.change, model: 'claude-sonnet-4-6' });
  const pending = h.member().pending_model_switch;
  assert.equal(pending?.agent_profile_id, h.change.agent_profile_id);
  await h.service.syncHostConversationRuntimeOptions('chat', { model: 'gemini-4-carbon' });
  assert.deepEqual(h.member().pending_model_switch, pending);
  await h.settle();
  assert.equal(h.member().agent_profile_id, h.change.agent_profile_id);
  assert.equal(h.member().model, 'claude-sonnet-4-6');
  assert.equal(h.member().native_session_id, null);
});

test('failed dispatch revokes the grant and keeps the profile handoff for the next launch', async t => {
  const h = await startSwitchFixture(t);
  await h.settle();
  await h.service.ownerInvoke('swarm.member_switch_profile', h.change);
  h.setCustomDispatch(async () => { throw new Error('Launch failed'); });
  const send = (id: string) => h.service.ownerInvoke('swarm.send', {
    swarm_id: h.change.swarm_id, text: 'Continue work', idempotency_key: id,
  });
  await send('first_attempt');
  await h.waitForDispatch(2);
  assert.equal(h.member().active_grant_id, null);
  assert.ok(h.revoked.has(h.dispatched[1]!.grant_id));
  h.setCustomDispatch(null);
  await send('retry');
  await h.waitForDispatch(3);
  assert.match(h.dispatched[2]!.prompt, /<swarm_self_handoff_pack/);
  assert.equal(h.dispatched[2]!.resume_from, undefined);
});
