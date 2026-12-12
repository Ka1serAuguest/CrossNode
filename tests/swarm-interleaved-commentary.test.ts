import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { Grant } from '../packages/contracts/src/index.ts';
import { INTERLEAVED_COMMENTARY_POLICY } from '../packages/contracts/src/interleaved-commentary.ts';
import type { Host } from '../packages/p0-host/src/host.ts';
import { SWARM_COORDINATOR_NAME, SwarmStore } from '../packages/swarm/src/index.ts';
import {
  SwarmService,
  type SwarmTurnDispatchContext,
} from '../packages/coordinator/src/swarm-service.ts';

function createCommentaryHarness(options: {
  progressCommentary?: () => boolean;
  useRealSessionsCreate?: boolean;
} = {}) {
  const db = new DatabaseSync(':memory:');
  const store = new SwarmStore(db);
  const grants: Grant[] = [];
  const dispatched: SwarmTurnDispatchContext[] = [];
  const createdSessions: Array<{ id: string; prompt: string; resume_from?: string }> = [];
  let nowMs = Date.now() + 1_000;
  let grantSeq = 0;
  let failResumeOnce = false;

  const mockHost = {
    config: {
      workspace: { id: 'proj_commentary' },
      state_dir: 'D:/tmp/crossnode-swarm-commentary-test',
      grants,
    },
    store: {
      revoke: () => {},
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

  const service = new SwarmService(db, store, {
    host: () => mockHost,
    nowMs: () => nowMs,
    ...(options.progressCommentary !== undefined
      ? { progressCommentary: options.progressCommentary }
      : {}),
    watchdogThresholds: {
      quiescent_stall_ms: 10_000,
    },
    profiles: {
      get: (profileId: string) =>
        ({
          id: profileId,
          provider: 'claude' as const,
          node_id: 'local',
          model: 'claude-opus-4-6',
          reasoning_effort: 'high',
          revision: 1,
        }) as ReturnType<SwarmService['ports']['profiles']['get']>,
    },
    sessions: {
      create: ((input: { id: string; prompt: string; resume_from?: string }) => {
        if (failResumeOnce && input.resume_from) {
          failResumeOnce = false;
          const err = Object.assign(new Error('Extensions changed'), {
            code: 'EXTENSIONS_CHANGED',
          });
          throw err;
        }
        createdSessions.push(input);
        return { id: input.id, status: 'running' };
      }) as never,
      cancel: () => ({ id: 'cancelled', status: 'cancelled' }) as never,
      get: ((id: string) => ({ id, status: 'running' })) as never,
    },
    resolveHostConversation: () => ({
      agent_profile_id: 'prof_claude',
      checkout_id: 'primary',
      model: 'claude-opus-4-6',
      reasoning_effort: 'high',
    }),
    issueGrant: async (input) => {
      const id = `grant_ic_${++grantSeq}`;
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
    ...(options.useRealSessionsCreate
      ? {}
      : {
          dispatchTurn: async (ctx) => {
            dispatched.push(ctx);
            return {
              outcome: 'succeeded' as const,
              final_assistant_text: 'Turn done.',
              native_session_id: `native_${ctx.member.name}_${dispatched.length}`,
            };
          },
        }),
  });

  return {
    db,
    store,
    service,
    grants,
    dispatched,
    createdSessions,
    advanceClock: (deltaMs: number) => {
      nowMs += deltaMs;
    },
    setFailResumeOnce: (value: boolean) => {
      failResumeOnce = value;
    },
    getGrant: (id: string) => {
      const found = grants.find((g) => g.id === id);
      assert.ok(found);
      return found;
    },
  };
}

test('SwarmService injects interleaved progress commentary only for user-visible @coordinator turns (never workers or silent watchdog nudges)', async (t) => {
  let commentaryEnabled = true;
  const h = createCommentaryHarness({
    progressCommentary: () => commentaryEnabled,
  });
  t.after(async () => {
    await h.service.close();
    h.db.close();
  });

  const snap = (await h.service.ownerInvoke('swarm.start', {
    project_id: 'proj_commentary',
    host_conversation_id: 'conv_1',
    title: 'Commentary Test',
    goal: 'Verify interleaved progress commentary scoping',
    prompt: 'Coordinate worker-1 and report progress',
    permission_ceiling: 'workspace_full',
    write_ceiling_confirmed: true,
    idempotency_key: 'ic_start_1',
  })) as { swarm: { id: string } };
  const swarmId = snap.swarm.id;

  // 1. Coordinator user-dispatch turn includes [Crossnode progress guidance]
  let spawnWorkerDone = false;
  h.service.ports.dispatchTurn = async (ctx) => {
    h.dispatched.push(ctx);
    if (ctx.member.role === 'coordinator' && !spawnWorkerDone) {
      spawnWorkerDone = true;
      const grant = h.getGrant(ctx.grant_id);
      await h.service.invoke(grant, 'swarm_overview_update', {
        idempotency_key: 'ov_1',
        workstreams: [{ id: 'ws-1', title: 'Track 1', status: 'in_progress', owner: 'worker-1' }],
      });
      await h.service.invoke(grant, 'swarm_spawn', {
        idempotency_key: 'sp_1',
        name: 'worker-1',
        brief: 'Implement Track 1',
        permission: 'workspace_full',
        workspace: 'inherit',
      });
    } else if (ctx.member.name === 'worker-1') {
      const grant = h.getGrant(ctx.grant_id);
      await h.service.invoke(grant, 'swarm_post', {
        idempotency_key: 'post_w1',
        kind: 'result',
        mentions: ['coordinator'],
        body: 'Track 1 done.',
      });
    }
    return {
      outcome: 'succeeded' as const,
      final_assistant_text: 'Ok.',
      native_session_id: `native_${ctx.member.name}`,
    };
  };

  await h.service.dispatchMemberTurn(swarmId, SWARM_COORDINATOR_NAME);
  assert.equal(h.dispatched.length, 1);
  const coordTurn1 = h.dispatched[0]!;
  assert.equal(coordTurn1.member.role, 'coordinator');
  assert.ok(coordTurn1.prompt.includes('[Crossnode progress guidance]'));
  assert.ok(coordTurn1.prompt.includes(INTERLEAVED_COMMENTARY_POLICY));

  // 2. Background worker turn MUST NOT receive progress commentary guidance
  await h.service.dispatchMemberTurn(swarmId, 'worker-1');
  const workerTurn = h.dispatched.find((d) => d.member.name === 'worker-1')!;
  assert.equal(workerTurn.member.role, 'worker');
  assert.equal(workerTurn.prompt.includes('[Crossnode progress guidance]'), false);

  // 3. Coordinator follow-up report turn (woken by worker result) includes commentary when enabled
  await h.service.dispatchMemberTurn(swarmId, SWARM_COORDINATOR_NAME);
  const coordTurn2 = h.dispatched[2]!;
  assert.equal(coordTurn2.member.role, 'coordinator');
  assert.ok(coordTurn2.prompt.includes('[Crossnode progress guidance]'));

  // 4. Silent watchdog quiescent-stall nudge turn (suppressMainTurn === true) MUST NOT include commentary
  h.advanceClock(25_000);
  await h.service.runWatchdogTick();
  await h.service.dispatchMemberTurn(swarmId, SWARM_COORDINATOR_NAME);
  const nudgeTurn = h.dispatched[3]!;
  assert.equal(nudgeTurn.member.role, 'coordinator');
  assert.ok(nudgeTurn.prompt.includes('<host_watchdog_nudge'));
  assert.equal(
    nudgeTurn.prompt.includes('[Crossnode progress guidance]'),
    false,
    'Silent background watchdog nudge turn must not inject progress commentary',
  );

  // 5. Disabling preference dynamically omits commentary on new user-visible coordinator turns
  commentaryEnabled = false;
  await h.service.ownerInvoke('swarm.send', {
    swarm_id: swarmId,
    text: 'User follow-up with commentary disabled',
    idempotency_key: 'ic_user_off',
  });
  await h.service.dispatchMemberTurn(swarmId, SWARM_COORDINATOR_NAME);
  const coordOffTurn = h.dispatched[4]!;
  assert.equal(coordOffTurn.prompt.includes('[Crossnode progress guidance]'), false);

  // 6. Re-enabling preference dynamically restores commentary immediately
  commentaryEnabled = true;
  await h.service.ownerInvoke('swarm.send', {
    swarm_id: swarmId,
    text: 'User follow-up with commentary re-enabled',
    idempotency_key: 'ic_user_on',
  });
  await h.service.dispatchMemberTurn(swarmId, SWARM_COORDINATOR_NAME);
  const coordOnTurn = h.dispatched[5]!;
  assert.ok(coordOnTurn.prompt.includes('[Crossnode progress guidance]'));
});

test('SwarmService defaults progressCommentary to true and avoids duplicating guidance on Sessions.create resume fallback', async (t) => {
  const h = createCommentaryHarness({ useRealSessionsCreate: true });
  t.after(async () => {
    await h.service.close();
    h.db.close();
  });

  const snap = (await h.service.ownerInvoke('swarm.start', {
    project_id: 'proj_commentary',
    host_conversation_id: 'conv_real',
    title: 'Real Sessions Path',
    goal: 'Verify buildCreateInput and resume fallback',
    prompt: 'Run coordinator turn',
    permission_ceiling: 'workspace_full',
    write_ceiling_confirmed: true,
    idempotency_key: 'ic_real_1',
  })) as { swarm: { id: string } };
  const swarmId = snap.swarm.id;

  // Seed failed member with native_session_id so buildCreateInput exercises resume -> fallback path
  h.store.updateMemberState(swarmId, SWARM_COORDINATOR_NAME, {
    member_state: 'failed',
    native_session_id: 'stale_native_sess_1',
  });
  h.setFailResumeOnce(true);

  await h.service.dispatchMemberTurn(swarmId, SWARM_COORDINATOR_NAME);
  assert.equal(h.createdSessions.length, 1);
  const prompt = h.createdSessions[0]!.prompt;
  const occurrences = prompt.split('[Crossnode progress guidance]').length - 1;
  assert.equal(occurrences, 1, 'Guidance must appear exactly once after resume fallback');
  assert.ok(prompt.endsWith(INTERLEAVED_COMMENTARY_POLICY));
});

test('active Swarm CC boundary overrides last settled native session and keeps the board', async t => {
  const h = createCommentaryHarness();
  t.after(async () => { await h.service.close(); h.db.close(); });
  const started = await h.service.ownerInvoke('swarm.start', { project_id: 'proj_commentary',
    host_conversation_id: 'chat', prompt: 'Plan', permission_ceiling: 'read_only', idempotency_key: 'start' }) as { swarm: { id: string } };
  const swarm_id = started.swarm.id;
  await h.service.dispatchMemberTurn(swarm_id, SWARM_COORDINATOR_NAME);
  const previous = h.store.getMember(swarm_id, SWARM_COORDINATOR_NAME).native_session_id;
  assert.ok(previous);
  const board = h.store.snapshot(swarm_id).recent_messages;
  let reset = false;
  h.service.ports.pendingHandoff = () => '<crossnode_handoff>summary</crossnode_handoff>';
  h.service.ports.attachCoordinatorMainTurn = input => {
    reset = !!input.contextReset;
    assert.equal(input.resumeFrom, undefined);
    return { parentSessionId: 'compact' };
  };
  await h.service.ownerInvoke('swarm.send', { swarm_id, text: 'Continue', idempotency_key: 'after' });
  await h.service.dispatchMemberTurn(swarm_id, SWARM_COORDINATOR_NAME);
  assert.ok(reset);
  assert.equal(h.dispatched.at(-1)?.resume_from, undefined);
  assert.match(h.dispatched.at(-1)!.prompt, /<crossnode_handoff>summary/);
  assert.notEqual(h.store.getMember(swarm_id, SWARM_COORDINATOR_NAME).native_session_id, previous);
  assert.deepEqual(h.store.snapshot(swarm_id).recent_messages.slice(0, board.length), board);
});

test('failed startup refunds only the exact worker slot and retains last_error', async t => {
  const h = createCommentaryHarness();
  t.after(async () => { await h.service.close(); h.db.close(); });
  const started = await h.service.ownerInvoke('swarm.start', { project_id: 'proj_commentary',
    host_conversation_id: 'chat', prompt: 'Plan', permission_ceiling: 'read_only', idempotency_key: 'start',
    authorized_slots: [{ agent_profile_id: 'prof_claude', provider: 'claude', node_id: 'local',
      model: null, reasoning_effort: null, max_instances: 1, display_label: 'Reviewer' }],
  }) as { swarm: { id: string } };
  const id = started.swarm.id;
  const slot = () => h.store.listAuthorizedSlots(id)[0]!;
  h.service.ports.dispatchTurn = async ctx => {
    if (ctx.member.role === 'worker') throw new Error('Invalid startup configuration');
    await h.service.invoke(h.getGrant(ctx.grant_id), 'swarm_spawn', {
      name: 'reviewer', brief: 'Review', permission: 'read_only', workspace: 'inherit',
      authorized_slot_id: slot().slot_id, idempotency_key: 'spawn',
    });
    return { outcome: 'succeeded', final_assistant_text: 'Ready' };
  };
  await h.service.dispatchMemberTurn(id, SWARM_COORDINATOR_NAME);
  assert.equal(slot().spawned_count, 1);
  await h.service.dispatchMemberTurn(id, 'reviewer');
  const worker = h.store.getMember(id, 'reviewer');
  assert.equal(worker.member_state, 'failed');
  assert.ok(worker.last_error);
  assert.equal(slot().spawned_count, 0);
  h.store.setWorkerRefund(worker, true);
  assert.equal(slot().spawned_count, 0);
  const snapshot = h.store.snapshot(id);
  assert.ok(snapshot.timeline_runs?.some(run => run.failed && run.parent_lane_id === SWARM_COORDINATOR_NAME));
  assert.ok(snapshot.timeline_links?.some(link => link.to === 'reviewer' && link.failed));
});
