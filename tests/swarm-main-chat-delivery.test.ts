import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { dispatchManagementProcedure } from '../packages/coordinator/src/backend-dispatch.ts';
import {
  classifySwarmSnapshotDelivery,
  readSwarmMainChatDelivery,
  type SwarmMainChatDelivery,
} from '../packages/contracts/src/swarm-delivery.ts';
import { SwarmStore, SWARM_COORDINATOR_NAME } from '../packages/swarm/src/index.ts';
import { SwarmService } from '../packages/coordinator/src/swarm-service.ts';

type SendResponse = {
  conversation: { id: string };
  turn: { id: string };
  swarm_delivery?: SwarmMainChatDelivery;
};

function createDispatchHarness(options: {
  initialTurnIds?: string[];
  activePathLastTurnId?: string | null;
  onSwarmSend: (
    params: Record<string, unknown>,
    insertTurn: (turnId: string) => void,
  ) => Promise<unknown> | unknown;
}) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE conversations(id TEXT PRIMARY KEY, deleted_at TEXT, archived_at TEXT);
    CREATE TABLE conversation_turns(id TEXT PRIMARY KEY, conversation_id TEXT);
    INSERT INTO conversations(id, deleted_at, archived_at) VALUES('conv_main_1', NULL, NULL);
  `);
  const insertTurn = (turnId: string) => {
    db.prepare('INSERT OR IGNORE INTO conversation_turns(id, conversation_id) VALUES(?, ?)').run(
      turnId,
      'conv_main_1',
    );
  };
  for (const turnId of options.initialTurnIds ?? []) {
    insertTurn(turnId);
  }

  const ownerInvokeCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const mockBackend = {
    db,
    conversationGoals: { pauseForUser: () => {} },
    conversationPermissionChanges: new Set<string>(),
    conversationForksInFlight: new Set<string>(),
    refreshOwnerConversationConfiguration: async () => {},
    swarmService: {
      findOpenSwarmForConversation: (convId: string) =>
        convId === 'conv_main_1' ? { id: 'swarm_open_1' } : null,
      ownerInvoke: async (method: string, params: Record<string, unknown>) => {
        ownerInvokeCalls.push({ method, params });
        return await options.onSwarmSend(params, insertTurn);
      },
    },
    conversations: {
      get: (id: string) => ({ id }),
      getTurn: (id: string) => ({ id }),
      activePathLastTurnId: () =>
        options.activePathLastTurnId !== undefined
          ? options.activePathLastTurnId
          : (options.initialTurnIds?.at(-1) ?? null),
      send: async () => {
        throw new Error('Expected conversations.send to route to open Swarm');
      },
    },
  };

  return { db, mockBackend, ownerInvokeCalls };
}

test('conversations.send returns explicit dispatched swarm_delivery when preferred turn is created', async (t) => {
  const { db, mockBackend } = createDispatchHarness({
    initialTurnIds: ['turn_prev_1'],
    onSwarmSend: (params, insertTurn) => {
      insertTurn(String(params.preferred_session_id));
      return {
        swarm: { id: 'swarm_open_1', status: 'active', board_head_seq: 7 },
        members: [
          {
            name: SWARM_COORDINATOR_NAME,
            role: 'coordinator',
            member_state: 'working',
            active_session_id: params.preferred_session_id,
            delivered_seq: 7,
          },
        ],
        recent_messages: [
          { seq: 7, idempotency_key: params.idempotency_key },
        ],
      };
    },
  });
  t.after(() => db.close());

  const res = (await dispatchManagementProcedure(mockBackend as never, 'conversations.send', {
    id: 'turn_new_1',
    conversation_id: 'conv_main_1',
    expected_revision: 2,
    idempotency_key: 'k_dispatch',
    text: 'Continue with phase 2',
  })) as SendResponse;

  assert.equal(res.conversation.id, 'conv_main_1');
  assert.equal(res.turn.id, 'turn_new_1');
  assert.deepEqual(res.swarm_delivery, {
    status: 'dispatched',
    swarm_id: 'swarm_open_1',
    seq: 7,
    turn_id: 'turn_new_1',
    coordinator_state: 'working',
    swarm_status: 'active',
  });
});

test('conversations.send returns explicit queued_on_board swarm_delivery when coordinator is busy', async (t) => {
  const { db, mockBackend } = createDispatchHarness({
    initialTurnIds: ['turn_prev_1'],
    onSwarmSend: (params) => ({
      swarm: { id: 'swarm_open_1', status: 'active', board_head_seq: 8 },
      members: [
        {
          name: SWARM_COORDINATOR_NAME,
          role: 'coordinator',
          member_state: 'working',
          active_session_id: 'turn_prev_1',
          delivered_seq: 6,
        },
      ],
      recent_messages: [
        { seq: 6, idempotency_key: 'main_send_older' },
        { seq: 8, idempotency_key: params.idempotency_key },
      ],
    }),
  });
  t.after(() => db.close());

  const res = (await dispatchManagementProcedure(mockBackend as never, 'conversations.send', {
    id: 'turn_queued_1',
    conversation_id: 'conv_main_1',
    expected_revision: 3,
    idempotency_key: 'k_busy',
    text: 'Also verify edge cases',
  })) as SendResponse;

  assert.equal(res.conversation.id, 'conv_main_1');
  assert.equal(res.turn.id, 'turn_prev_1');
  assert.deepEqual(res.swarm_delivery, {
    status: 'queued_on_board',
    swarm_id: 'swarm_open_1',
    seq: 8,
    coordinator_state: 'working',
    swarm_status: 'active',
  });
});

test('conversations.send returns queued_on_board when coordinator is deferred in queued state', async (t) => {
  const { db, mockBackend } = createDispatchHarness({
    initialTurnIds: ['turn_prev_1'],
    onSwarmSend: (params) => ({
      swarm: { id: 'swarm_open_1', status: 'active', board_head_seq: 9 },
      members: [
        {
          name: SWARM_COORDINATOR_NAME,
          role: 'coordinator',
          member_state: 'queued',
          active_session_id: null,
          delivered_seq: 6,
        },
      ],
      recent_messages: [{ seq: 9, idempotency_key: params.idempotency_key }],
    }),
  });
  t.after(() => db.close());

  const res = (await dispatchManagementProcedure(mockBackend as never, 'conversations.send', {
    id: 'turn_cooldown_1',
    conversation_id: 'conv_main_1',
    expected_revision: 4,
    idempotency_key: 'k_cooldown',
    text: 'Retry after quota window',
  })) as SendResponse;

  assert.equal(res.turn.id, 'turn_prev_1');
  assert.deepEqual(res.swarm_delivery, {
    status: 'queued_on_board',
    swarm_id: 'swarm_open_1',
    seq: 9,
    coordinator_state: 'queued',
    swarm_status: 'active',
  });
});

test('conversations.send returns coordinator_unavailable when swarm needs_attention with unknown coordinator', async (t) => {
  const { db, mockBackend } = createDispatchHarness({
    initialTurnIds: ['turn_prev_1'],
    onSwarmSend: (params) => ({
      swarm: { id: 'swarm_open_1', status: 'needs_attention', board_head_seq: 10 },
      members: [
        {
          name: SWARM_COORDINATOR_NAME,
          role: 'coordinator',
          member_state: 'unknown',
          active_session_id: null,
          delivered_seq: 6,
        },
      ],
      recent_messages: [{ seq: 10, idempotency_key: params.idempotency_key }],
    }),
  });
  t.after(() => db.close());

  const res = (await dispatchManagementProcedure(mockBackend as never, 'conversations.send', {
    id: 'turn_unavail_1',
    conversation_id: 'conv_main_1',
    expected_revision: 5,
    idempotency_key: 'k_unknown',
    text: 'Are you still there?',
  })) as SendResponse;

  assert.equal(res.turn.id, 'turn_prev_1');
  assert.deepEqual(res.swarm_delivery, {
    status: 'coordinator_unavailable',
    swarm_id: 'swarm_open_1',
    seq: 10,
    coordinator_state: 'unknown',
    swarm_status: 'needs_attention',
  });
});

test('conversations.send resolves dispatched turn_id when coordinator dispatched under a different session id', async (t) => {
  const { db, mockBackend } = createDispatchHarness({
    initialTurnIds: ['turn_prev_1'],
    onSwarmSend: (params, insertTurn) => {
      insertTurn('sws_actual_1');
      return {
        swarm: { id: 'swarm_open_1', status: 'active', board_head_seq: 11 },
        members: [
          {
            name: SWARM_COORDINATOR_NAME,
            role: 'coordinator',
            member_state: 'working',
            active_session_id: 'sws_actual_1',
            delivered_seq: 11,
          },
        ],
        recent_messages: [{ seq: 11, idempotency_key: params.idempotency_key }],
      };
    },
  });
  t.after(() => db.close());

  const res = (await dispatchManagementProcedure(mockBackend as never, 'conversations.send', {
    id: 'turn_req_1',
    conversation_id: 'conv_main_1',
    expected_revision: 6,
    idempotency_key: 'k_replayed',
    text: 'Follow up',
  })) as SendResponse;

  assert.equal(res.turn.id, 'sws_actual_1');
  assert.deepEqual(res.swarm_delivery, {
    status: 'dispatched',
    swarm_id: 'swarm_open_1',
    seq: 11,
    turn_id: 'sws_actual_1',
    coordinator_state: 'working',
    swarm_status: 'active',
  });
});

test('conversations.send with real SwarmService reports queued_on_board when coordinator is already working', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE conversations(id TEXT PRIMARY KEY, deleted_at TEXT, archived_at TEXT);
    CREATE TABLE conversation_turns(id TEXT PRIMARY KEY, conversation_id TEXT, sequence INTEGER DEFAULT 1);
    INSERT INTO conversations(id, deleted_at, archived_at) VALUES('conv_real_1', NULL, NULL);
    INSERT INTO conversation_turns(id, conversation_id) VALUES('turn_coord_busy', 'conv_real_1');
  `);

  const store = new SwarmStore(db);
  const created = store.createSwarm({
    swarm_id: 'swarm_real_1',
    project_id: 'proj_real_1',
    host_conversation_id: 'conv_real_1',
    title: 'Delivery Test Swarm',
    goal: 'Test queued board delivery',
    initial_prompt: 'Initial task',
    permission_ceiling: 'workspace_full',
    write_ceiling_confirmed: true,
    max_active_workers: 4,
    idempotency_key: 'create_real_1',
    coordinator: {
      agent_profile_id: 'prof_coord',
      provider: 'claude',
      node_id: 'local',
      model: 'claude-opus-4-6',
      reasoning_effort: 'high',
      checkout_id: 'primary',
    },
    authorized_slots: [],
  });
  store.updateMemberState(created.swarm.id, SWARM_COORDINATOR_NAME, {
    member_state: 'working',
    runtime_state: 'active',
    active_session_id: 'turn_coord_busy',
    delivered_seq: 1,
  });

  const service = new SwarmService(db, store, {
    host: () => ({ store: { revoke: () => {} } }) as never,
    profiles: {
      get: () => ({ id: 'prof_coord', provider: 'claude', revision: 1 }) as never,
      list: () => [],
    } as never,
    sessions: {} as never,
    issueGrant: async () => {
      throw new Error('Coordinator is busy; should not dispatch a second turn');
    },
  });
  t.after(() => service.close());

  const mockBackend = {
    db,
    conversationGoals: { pauseForUser: () => {} },
    conversationPermissionChanges: new Set<string>(),
    conversationForksInFlight: new Set<string>(),
    refreshOwnerConversationConfiguration: async () => {},
    swarmService: service,
    conversations: {
      get: (id: string) => ({ id }),
      getTurn: (id: string) => ({ id }),
      activePathLastTurnId: () => 'turn_coord_busy',
      send: async () => {
        throw new Error('Should have routed to open Swarm');
      },
    },
  };

  const res = (await dispatchManagementProcedure(mockBackend as never, 'conversations.send', {
    id: 'turn_followup_queued',
    conversation_id: 'conv_real_1',
    expected_revision: 1,
    idempotency_key: 'k_real_busy',
    text: 'Please also check the tests',
  })) as SendResponse;

  assert.equal(res.turn.id, 'turn_coord_busy');
  assert.equal(res.swarm_delivery?.status, 'queued_on_board');
  assert.equal(res.swarm_delivery?.swarm_id, 'swarm_real_1');
  assert.equal(res.swarm_delivery?.seq, 2);
  assert.equal(res.swarm_delivery?.coordinator_state, 'working');
  assert.equal(res.swarm_delivery?.swarm_status, 'active');
  assert.equal(res.swarm_delivery?.turn_id, undefined);
});

test('conversations.send fails with BUSY when neither preferred turn nor fallback turn exists', async (t) => {
  const { db, mockBackend } = createDispatchHarness({
    initialTurnIds: [],
    activePathLastTurnId: null,
    onSwarmSend: (params) => ({
      swarm: { id: 'swarm_open_1', status: 'active', board_head_seq: 1 },
      members: [
        {
          name: SWARM_COORDINATOR_NAME,
          role: 'coordinator',
          member_state: 'queued',
          active_session_id: null,
          delivered_seq: 0,
        },
      ],
      recent_messages: [{ seq: 1, idempotency_key: params.idempotency_key }],
    }),
  });
  t.after(() => db.close());

  await assert.rejects(
    () =>
      dispatchManagementProcedure(mockBackend as never, 'conversations.send', {
        id: 'turn_missing_1',
        conversation_id: 'conv_main_1',
        expected_revision: 1,
        idempotency_key: 'k_no_turns',
        text: 'Hello',
      }),
    (error: unknown) =>
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { code?: unknown }).code === 'BUSY',
  );
});

test('classifySwarmSnapshotDelivery and readSwarmMainChatDelivery cover all UI delivery states', () => {
  const known = new Set(['turn_1']);

  assert.deepEqual(
    classifySwarmSnapshotDelivery({
      swarmId: 'sw_1',
      idempotencyKey: 'k1',
      knownTurnIds: known,
      snapshot: {
        swarm: { id: 'sw_1', status: 'active', board_head_seq: 5 },
        members: [
          {
            name: 'coordinator',
            role: 'coordinator',
            member_state: 'working',
            active_session_id: 'turn_2',
            delivered_seq: 5,
          },
        ],
        recent_messages: [{ seq: 5, idempotency_key: 'k1' }],
      },
    }),
    {
      status: 'dispatched',
      swarm_id: 'sw_1',
      seq: 5,
      turn_id: 'turn_2',
      coordinator_state: 'working',
      swarm_status: 'active',
    },
  );

  assert.deepEqual(
    classifySwarmSnapshotDelivery({
      swarmId: 'sw_1',
      idempotencyKey: 'k2',
      knownTurnIds: known,
      snapshot: {
        swarm: { id: 'sw_1', status: 'active', board_head_seq: 6 },
        members: [
          {
            name: 'coordinator',
            role: 'coordinator',
            member_state: 'working',
            active_session_id: 'turn_1',
            delivered_seq: 6,
          },
        ],
        recent_messages: [{ seq: 6, idempotency_key: 'k2' }],
      },
    }),
    {
      status: 'delivered_mid_turn',
      swarm_id: 'sw_1',
      seq: 6,
      turn_id: 'turn_1',
      coordinator_state: 'working',
      swarm_status: 'active',
    },
  );

  assert.deepEqual(
    classifySwarmSnapshotDelivery({
      swarmId: 'sw_1',
      idempotencyKey: 'k3',
      knownTurnIds: known,
      snapshot: {
        swarm: { id: 'sw_1', status: 'active', board_head_seq: 7 },
        members: [
          {
            name: 'coordinator',
            role: 'coordinator',
            member_state: 'working',
            active_session_id: 'turn_unloaded_old',
            delivered_seq: 5,
          },
        ],
        recent_messages: [{ seq: 7, idempotency_key: 'k3' }],
      },
    }),
    {
      status: 'queued_on_board',
      swarm_id: 'sw_1',
      seq: 7,
      coordinator_state: 'working',
      swarm_status: 'active',
    },
  );

  assert.deepEqual(
    classifySwarmSnapshotDelivery({
      swarmId: 'sw_1',
      idempotencyKey: 'k4',
      knownTurnIds: known,
      snapshot: {
        swarm: { id: 'sw_1', status: 'paused', board_head_seq: 8 },
        members: [
          {
            name: 'coordinator',
            role: 'coordinator',
            member_state: 'waiting',
            active_session_id: null,
            delivered_seq: 5,
          },
        ],
        recent_messages: [{ seq: 8, idempotency_key: 'k4' }],
      },
    }),
    {
      status: 'coordinator_unavailable',
      swarm_id: 'sw_1',
      seq: 8,
      coordinator_state: 'waiting',
      swarm_status: 'paused',
    },
  );

  assert.equal(readSwarmMainChatDelivery({ conversation: {}, turn: {} }), null);
  assert.equal(readSwarmMainChatDelivery({ swarm_delivery: { status: 'bogus', swarm_id: 'sw_1' } }), null);
  assert.deepEqual(
    readSwarmMainChatDelivery({
      swarm_delivery: {
        status: 'queued_on_board',
        swarm_id: 'sw_1',
        seq: 12,
        coordinator_state: 'working',
      },
    }),
    {
      status: 'queued_on_board',
      swarm_id: 'sw_1',
      seq: 12,
      coordinator_state: 'working',
    },
  );
});
