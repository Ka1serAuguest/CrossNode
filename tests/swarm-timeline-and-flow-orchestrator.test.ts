import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { build } from 'esbuild';
import { getLocale, setLocale } from '../packages/workbench/src/lib-i18n.ts';
import {
  TIMELINE_BREAK_RATIO,
  TIMELINE_LANE_GAP,
  TIMELINE_MAX_LANES,
  TIMELINE_MAX_NODES,
  TIMELINE_OVERSCAN_ROWS,
  TIMELINE_PILL_ROOM,
  TIMELINE_ROW_HEIGHT,
  TIMELINE_TRUNK_X,
  branchGeometry,
  buildSwarmTimelineModel,
  cubicPoint,
  formatTimelineDuration,
  formatWaitLabel,
  pathOf,
  timelineErrorText,
  visibleRowRange,
  type SwarmTimelineInput,
} from '../packages/workbench/src/lib-swarm-timeline.ts';
import {
  SWARM_FLOW_EDGE_KINDS,
  SWARM_FLOW_TEMPLATES,
  autoLayoutSwarmFlow,
  blueprintFromSwarmMembers,
  buildSwarmWorkflowSendParams,
  clampFlowZoom,
  compileSwarmWorkflowPlan,
  createSwarmFlowState,
  isValidSwarmMemberName,
  loadSwarmFlowBlueprint,
  sanitizeSwarmFlowBlueprint,
  saveSwarmFlowBlueprint,
  swarmFlowEdgeAnchors,
  swarmFlowEdgePath,
  swarmFlowReducer,
  validateSwarmWorkflow,
  type SwarmFlowBlueprint,
  type SwarmFlowStorageLike,
} from '../packages/workbench/src/lib-swarm-flow.ts';

const T0 = Date.parse('2026-12-12T10:00:00.000Z');
const iso = (offsetSec: number) => new Date(T0 + offsetSec * 1000).toISOString();

/** The locale drives every label, so each assertion pins it and restores it afterwards. */
function withLocale<T>(locale: 'zh-CN' | 'en', run: () => T): T {
  const previous = getLocale();
  setLocale(locale);
  try {
    return run();
  } finally {
    setLocale(previous);
  }
}

/** One owner ask, one delivered ask with a reply, one undelivered ask, and two worker sessions. */
const fixture: SwarmTimelineInput = {
  messages: [
    { seq: 1, kind: 'directive', sender_name: null, body: '把前端拆成两个分片并行推进', created_at: iso(0) },
    {
      seq: 2,
      kind: 'directive',
      sender_name: 'coordinator',
      body: '@fe-worker 先做时间线',
      created_at: iso(4),
      delivery_receipts: [{ target_name: 'fe-worker', status: 'delivered' }],
    },
    { seq: 3, kind: 'result', sender_name: 'fe-worker', body: '时间线完成', created_at: iso(76), reply_to_seq: 2 },
    {
      seq: 4,
      kind: 'directive',
      sender_name: 'coordinator',
      body: '@be-worker 补齐接口',
      created_at: iso(80),
      delivery_receipts: [{ target_name: 'be-worker', status: 'undelivered', reason: 'slot not authorized' }],
    },
    { seq: 5, kind: 'system_notice', sender_name: null, body: 'be-worker 已停止', created_at: iso(90) },
  ],
  links: [
    {
      request_seq: 2,
      reply_seq: 3,
      from: 'coordinator',
      to: 'fe-worker',
      wait_ms: 72_000,
      undelivered: false,
      failed: false,
      target_session_id: 'sess-fe',
      target_message_seq: 3,
    },
    {
      request_seq: 4,
      reply_seq: null,
      from: 'coordinator',
      to: 'be-worker',
      wait_ms: 0,
      undelivered: true,
      failed: false,
    },
  ],
  runs: [
    {
      session_id: 'run-fe',
      member_name: 'fe-worker',
      status: 'settled',
      started_at: iso(4),
      ended_at: iso(76),
      target_turn_seq: 7,
      board_seq_at_settle: 3,
    },
    {
      session_id: 'run-be',
      member_name: 'be-worker',
      status: 'active',
      started_at: iso(80),
      ended_at: null,
    },
  ],
  members: [
    { name: 'coordinator', member_state: 'waiting', provider: 'antigravity' },
    { name: 'fe-worker', member_state: 'idle', provider: 'claude' },
    { name: 'be-worker', member_state: 'failed', provider: 'codex', last_error: { message: 'node offline' } },
  ],
};

function bigFixture(count: number): SwarmTimelineInput {
  const senders = ['coordinator', 'fe-worker', 'be-worker'];
  return {
    messages: Array.from({ length: count }, (_, index) => ({
      seq: index + 1,
      kind: index % 4 === 0 ? 'directive' : 'result',
      sender_name: index % 4 === 0 ? null : senders[index % 3]!,
      body: 'step ' + (index + 1),
      created_at: new Date(T0 + index * 1000).toISOString(),
    })),
    links: [],
    runs: [],
    members: senders.map((name) => ({ name })),
  };
}

test('vertical trunk: one row per board message, ordered by seq, with owner / agent / system kinds', () => {
  withLocale('zh-CN', () => {
    const model = buildSwarmTimelineModel(fixture);
    assert.equal(model.empty, false);
    assert.equal(model.truncated, 0);
    assert.equal(model.nodes.length, 5);
    assert.deepEqual(model.nodes.map((node) => node.seq), [1, 2, 3, 4, 5]);
    assert.deepEqual(model.nodes.map((node) => node.index), [0, 1, 2, 3, 4]);
    assert.deepEqual(model.nodes.map((node) => node.kind), ['owner', 'agent', 'agent', 'agent', 'system']);
    assert.deepEqual(model.nodes.map((node) => node.title), [
      '你',
      'coordinator',
      'fe-worker',
      'coordinator',
      '系统',
    ]);
    assert.deepEqual(model.nodes.map((node) => node.tag), ['指令', '指令', '回复', '指令', '系统通知']);
    assert.equal(model.height, 5 * TIMELINE_ROW_HEIGHT);
    assert.deepEqual(model.nodes[0]!.jump, {
      boardSeq: 1,
      memberName: null,
      turnSeq: null,
      sessionId: null,
    });
    assert.equal(model.nodes[2]!.jump.memberName, 'fe-worker');
    assert.equal(model.nodes[2]!.detail, '时间线完成');
    assert.deepEqual(model.lanes.map((lane) => lane.agent), ['fe-worker', 'be-worker']);
    assert.equal(model.graphWidth, TIMELINE_TRUNK_X + TIMELINE_LANE_GAP * 2 + TIMELINE_PILL_ROOM);
  });
});

test('a delivered ask leaves the trunk on a cubic curve and arcs back with a wait pill', () => {
  withLocale('zh-CN', () => {
    const branch = buildSwarmTimelineModel(fixture).branches.find((item) => item.agent === 'fe-worker')!;
    assert.equal(branch.state, 'replied');
    assert.equal(branch.lane, 0);
    assert.equal(branch.laneX, TIMELINE_TRUNK_X + TIMELINE_LANE_GAP);
    assert.equal(branch.fromSeq, 2);
    assert.equal(branch.toSeq, 3);
    assert.equal(branch.rowStart, 1);
    assert.equal(branch.rowEnd, 2);
    assert.equal(branch.y0, 1 * TIMELINE_ROW_HEIGHT + TIMELINE_ROW_HEIGHT / 2);
    assert.ok(branch.ym > branch.y0 && branch.ym < branch.y1);
    assert.match(branch.outPath, /^M 22 78 C /);
    assert.ok(branch.backPath, 'a delivered ask keeps its return arc');
    assert.match(branch.backPath!, /^M 56 /);
    assert.equal(branch.breakPoint, null);
    assert.equal(branch.waitMs, 72_000);
    assert.equal(branch.waitLabel, '等了 1分12秒');
    assert.equal(branch.errorText, null);
    assert.deepEqual(branch.jump, {
      boardSeq: 3,
      memberName: 'fe-worker',
      turnSeq: 7,
      sessionId: 'sess-fe',
    });
  });
  withLocale('en', () => {
    assert.equal(buildSwarmTimelineModel(fixture).branches[0]!.waitLabel, '1m 12s');
  });
});

test('an undelivered or failed ask breaks halfway with a red marker and a readable reason', () => {
  withLocale('zh-CN', () => {
    const model = buildSwarmTimelineModel(fixture);
    const branch = model.branches.find((item) => item.agent === 'be-worker')!;
    assert.equal(branch.state, 'undelivered');
    assert.equal(branch.toSeq, null);
    assert.equal(branch.backPath, null);
    assert.equal(branch.waitLabel, null);
    assert.equal(branch.errorText, 'node offline');
    const geometry = branchGeometry(TIMELINE_TRUNK_X, branch.y0, branch.laneX, branch.y1);
    assert.deepEqual(branch.breakPoint, cubicPoint(geometry.out, TIMELINE_BREAK_RATIO));
    assert.ok(branch.breakPoint!.x > TIMELINE_TRUNK_X && branch.breakPoint!.x < branch.laneX);

    // Without a member error the delivery receipt explains the break.
    const receiptOnly = buildSwarmTimelineModel({
      ...fixture,
      members: fixture.members.map((member) => (member.name === 'be-worker' ? { name: member.name } : member)),
    });
    assert.equal(
      receiptOnly.branches.find((item) => item.agent === 'be-worker')!.errorText,
      'slot not authorized',
    );

    // And with neither, the branch still says why it stopped.
    const bare = buildSwarmTimelineModel({
      ...fixture,
      members: [{ name: 'be-worker' }],
      messages: fixture.messages.map((message) => ({ ...message, delivery_receipts: null })),
    });
    assert.equal(bare.branches.find((item) => item.agent === 'be-worker')!.errorText, '没有送达');

    const failed = buildSwarmTimelineModel({
      messages: fixture.messages,
      links: [
        {
          request_seq: 2,
          reply_seq: null,
          from: 'coordinator',
          to: 'qa-worker',
          wait_ms: 5_000,
          undelivered: false,
          failed: true,
        },
      ],
      runs: [],
      members: [{ name: 'qa-worker', member_state: 'failed', last_error: { code: 'E_NODE_OFFLINE' } }],
    });
    const failedBranch = failed.branches[0]!;
    assert.equal(failedBranch.state, 'failed');
    assert.equal(failedBranch.backPath, null);
    assert.equal(failedBranch.waitLabel, null);
    assert.equal(failedBranch.errorText, 'E_NODE_OFFLINE');
  });
});

test('spawned worker sessions run as parallel vertical tracks beside the trunk', () => {
  const model = buildSwarmTimelineModel(fixture);
  const settled = model.tracks.find((track) => track.agent === 'fe-worker')!;
  assert.equal(settled.lane, 0);
  assert.equal(settled.rowStart, 1);
  assert.equal(settled.rowEnd, 2);
  assert.deepEqual(settled.nodes.map((node) => node.state), ['done', 'done']);
  assert.deepEqual(settled.nodes.map((node) => node.y), [78, 130]);
  assert.deepEqual(settled.nodes[0]!.jump, {
    boardSeq: 3,
    memberName: 'fe-worker',
    turnSeq: 7,
    sessionId: 'run-fe',
  });

  const live = model.tracks.find((track) => track.agent === 'be-worker')!;
  assert.equal(live.nodes[0]!.state, 'working');
  assert.equal(live.rowStart, 3);
  assert.equal(live.rowEnd, 4, 'a running session stretches to the newest row');
  assert.equal(live.nodes[0]!.jump.boardSeq, 4);
  assert.equal(live.nodes[0]!.jump.sessionId, 'run-be');
});

test('lanes stay capped so a wide Swarm cannot widen the graph without bound', () => {
  const agents = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'];
  const model = buildSwarmTimelineModel({
    messages: [{ seq: 1, kind: 'directive', sender_name: null, body: 'go', created_at: iso(0) }],
    links: agents.map((to, index) => ({
      request_seq: 1,
      reply_seq: null,
      from: null,
      to,
      wait_ms: index * 1_000,
      undelivered: false,
      failed: false,
    })),
    runs: [],
    members: agents.map((name) => ({ name })),
  });
  assert.equal(model.lanes.length, 6);
  assert.deepEqual(model.lanes.map((lane) => lane.index), [0, 1, 2, 3, 3, 3]);
  assert.deepEqual(model.lanes.map((lane) => lane.overflow), [false, false, false, false, true, true]);
  assert.equal(model.graphWidth, TIMELINE_TRUNK_X + TIMELINE_LANE_GAP * TIMELINE_MAX_LANES + TIMELINE_PILL_ROOM);
});

test('row culling keeps the scroll window plus overscan, and a long Swarm keeps 200 rows', () => {
  assert.deepEqual(visibleRowRange(0, 520, TIMELINE_ROW_HEIGHT, 200, TIMELINE_OVERSCAN_ROWS), { start: 0, end: 16 });
  assert.deepEqual(visibleRowRange(5_000, 520, TIMELINE_ROW_HEIGHT, 200, TIMELINE_OVERSCAN_ROWS), {
    start: 90,
    end: 112,
  });
  assert.deepEqual(visibleRowRange(0, 520, TIMELINE_ROW_HEIGHT, 0), { start: 0, end: 0 });
  assert.deepEqual(visibleRowRange(0, 520, 0, 10), { start: 0, end: 0 });
  // An overscrolled pane keeps its last rows instead of blanking the canvas.
  assert.deepEqual(visibleRowRange(999_999, 520, TIMELINE_ROW_HEIGHT, 200, TIMELINE_OVERSCAN_ROWS), {
    start: 193,
    end: 200,
  });

  const big = buildSwarmTimelineModel(bigFixture(260));
  assert.equal(big.nodes.length, TIMELINE_MAX_NODES);
  assert.equal(big.truncated, 60);
  assert.equal(big.nodes[0]!.seq, 61);
  assert.equal(big.height, TIMELINE_MAX_NODES * TIMELINE_ROW_HEIGHT);
});

test('duration and wait labels read naturally in both languages', () => {
  withLocale('zh-CN', () => {
    assert.equal(formatTimelineDuration(14_000), '14秒');
    assert.equal(formatTimelineDuration(72_000), '1分12秒');
    assert.equal(formatTimelineDuration(360_000), '6分钟');
    assert.equal(formatTimelineDuration(3_720_000), '1小时2分');
    assert.equal(formatTimelineDuration(3_600_000), '1小时');
    assert.equal(formatTimelineDuration(Number.NaN), '0秒');
    assert.equal(formatWaitLabel(72_000, 'replied'), '等了 1分12秒');
    assert.equal(formatWaitLabel(14_000, 'pending'), '等待中 14秒');
    assert.equal(formatWaitLabel(14_000, 'failed'), '14秒');
    assert.equal(formatWaitLabel(14_000, 'undelivered'), '14秒');
  });
  withLocale('en', () => {
    assert.equal(formatTimelineDuration(14_000), '14s');
    assert.equal(formatTimelineDuration(72_000), '1m 12s');
    assert.equal(formatTimelineDuration(360_000), '6m');
    assert.equal(formatTimelineDuration(3_720_000), '1h 2m');
    assert.equal(formatWaitLabel(72_000, 'replied'), '1m 12s');
    assert.equal(formatWaitLabel(14_000, 'pending'), 'waiting 14s');
  });
});

test('failure text is recovered from last_error shapes, receipts and raw JSON', () => {
  assert.equal(timelineErrorText('  node offline '), 'node offline');
  assert.equal(timelineErrorText(''), null);
  assert.equal(timelineErrorText(null), null);
  assert.equal(timelineErrorText(42), null);
  assert.equal(timelineErrorText({ message: ' m ' }), 'm');
  assert.equal(timelineErrorText({ error: 'e' }), 'e');
  assert.equal(timelineErrorText({ reason: 'r' }), 'r');
  assert.equal(timelineErrorText({ detail: 'd' }), 'd');
  assert.equal(timelineErrorText({ code: 'E_X' }), 'E_X');
  assert.equal(timelineErrorText({}), null);
  assert.equal(timelineErrorText({ nested: { a: 1 } }), '{"nested":{"a":1}}');
});

test('curve helpers: the out curve leaves the trunk flat and the return arc lands flat', () => {
  const geometry = branchGeometry(TIMELINE_TRUNK_X, 78, 56, 130);
  assert.deepEqual(geometry.out.p0, { x: 22, y: 78 });
  assert.deepEqual(geometry.out.p1, { x: 42.4, y: 78 });
  assert.deepEqual(geometry.out.p3, { x: 56, y: geometry.ym });
  assert.deepEqual(geometry.back.p0, { x: 56, y: geometry.ym });
  assert.deepEqual(geometry.back.p3, { x: 22, y: 130 });
  assert.ok(Math.abs(geometry.ym - 101.4) < 1e-6);
  assert.equal(pathOf(geometry.out), 'M 22 78 C 42.4 78, 56 89.7, 56 101.4');
  assert.deepEqual(cubicPoint(geometry.out, 0), geometry.out.p0);
  assert.deepEqual(cubicPoint(geometry.out, 1), geometry.out.p3);
});

test('orchestrator edges anchor to the side that keeps a top-down plan readable', () => {
  const half = { width: 56, height: 56 };
  const coordinator = { x: 320, y: 36 };
  const numbers = (anchors: ReturnType<typeof swarmFlowEdgeAnchors>) =>
    swarmFlowEdgePath(anchors).match(/-?\d+(?:\.\d+)?/g)!.map(Number);

  // A worker below and to the left: leave from the coordinator's left, enter the worker's right.
  const left = swarmFlowEdgeAnchors(coordinator, { x: 80, y: 200 }, half);
  assert.deepEqual(left, { sx: 264, sy: 36, tx: 136, ty: 200, vertical: false, flip: true });
  assert.deepEqual(numbers(left), [264, 36, 200, 36, 200, 200, 136, 200]);

  // Directly below: a straight top-down line, never a loop back over the coordinator.
  const below = swarmFlowEdgeAnchors(coordinator, { x: 320, y: 200 }, half);
  assert.deepEqual(below, { sx: 320, sy: 92, tx: 320, ty: 144, vertical: true, flip: false });
  assert.deepEqual(numbers(below), [320, 92, 320, 118, 320, 118, 320, 144]);

  // To the right: the default left-to-right port pair.
  const right = swarmFlowEdgeAnchors(coordinator, { x: 560, y: 200 }, half);
  assert.deepEqual(right, { sx: 376, sy: 36, tx: 504, ty: 200, vertical: false, flip: false });
  assert.deepEqual(numbers(right), [376, 36, 440, 36, 440, 200, 504, 200]);

  // A review edge climbing back up to the coordinator leaves the worker's top.
  const up = swarmFlowEdgeAnchors({ x: 320, y: 200 }, coordinator, half);
  assert.deepEqual(up, { sx: 320, sy: 144, tx: 320, ty: 92, vertical: true, flip: true });
  assert.deepEqual(numbers(up), [320, 144, 320, 118, 320, 118, 320, 92]);
});

test('orchestrator validation: DAG cycles, names, worker cap, self loops, dangling edges and slots', () => {
  assert.equal(isValidSwarmMemberName('fe-worker_1', 'worker'), true);
  assert.equal(isValidSwarmMemberName('all', 'worker'), false);
  assert.equal(isValidSwarmMemberName('coordinator-2', 'worker'), false);
  assert.equal(isValidSwarmMemberName('BadUpper', 'worker'), false);
  assert.equal(isValidSwarmMemberName('a'.repeat(25), 'worker'), false);
  assert.equal(isValidSwarmMemberName('coordinator', 'coordinator'), true);
  assert.equal(isValidSwarmMemberName('lead', 'coordinator'), false);
  assert.deepEqual([...SWARM_FLOW_EDGE_KINDS], ['supervise', 'report', 'review', 'handoff', 'parallel']);

  const cyclic: SwarmFlowBlueprint = {
    version: 1,
    viewport: { panX: 0, panY: 0, zoom: 1 },
    nodes: [
      {
        id: 'c',
        name: 'coordinator',
        role: 'coordinator',
        permission: 'workspace_full',
        workspace: 'inherit',
        responsibility: 'lead',
        ownedPaths: [],
        x: 0,
        y: 0,
      },
      {
        id: 'w1',
        name: 'dup-worker',
        role: 'worker',
        permission: 'workspace_full',
        workspace: 'inherit',
        provider: 'claude',
        responsibility: 'a',
        ownedPaths: [],
        x: 0,
        y: 100,
      },
      {
        id: 'w2',
        name: 'DUP-WORKER',
        role: 'worker',
        permission: 'workspace_full',
        workspace: 'inherit',
        responsibility: 'b',
        ownedPaths: [],
        x: 200,
        y: 100,
      },
      {
        id: 'w3',
        name: 'coordinator-bad',
        role: 'worker',
        permission: 'read_only',
        workspace: 'inherit',
        responsibility: 'c',
        ownedPaths: [],
        x: 400,
        y: 100,
      },
    ],
    edges: [
      { id: 'e1', sourceId: 'c', targetId: 'w1', kind: 'supervise' },
      { id: 'e2', sourceId: 'w1', targetId: 'w2', kind: 'handoff' },
      { id: 'e3', sourceId: 'w2', targetId: 'w1', kind: 'handoff' },
      { id: 'e4', sourceId: 'w3', targetId: 'w3', kind: 'parallel' },
      { id: 'e5', sourceId: 'c', targetId: 'ghost', kind: 'handoff' },
    ],
  };

  const result = validateSwarmWorkflow(cyclic, {
    maxActiveWorkers: 2,
    coordinatorProvider: 'antigravity',
    authorizedSlots: [],
  });
  assert.equal(result.valid, false);
  const errorCodes = new Set(result.errors.map((issue) => issue.code));
  assert.ok(errorCodes.has('DAG_CYCLE_DETECTED'));
  assert.ok(errorCodes.has('DUPLICATE_MEMBER_NAME'));
  assert.ok(errorCodes.has('INVALID_MEMBER_NAME'));
  assert.ok(errorCodes.has('MAX_WORKERS_EXCEEDED'));
  assert.ok(errorCodes.has('SELF_LOOP_EDGE'));
  assert.ok(errorCodes.has('DANGLING_EDGE'));
  assert.equal(result.workerCount, 3);
  assert.equal(result.maxActiveWorkers, 2);
  assert.deepEqual(result.unauthorizedProviders, ['claude']);
  assert.ok(result.warnings.some((issue) => issue.code === 'CROSS_VENDOR_SLOT_REQUIRED'));

  const noCoordinator: SwarmFlowBlueprint = {
    version: 1,
    viewport: { panX: 0, panY: 0, zoom: 1 },
    nodes: [
      {
        id: 'w1',
        name: 'solo-worker',
        role: 'worker',
        permission: 'workspace_full',
        workspace: 'inherit',
        responsibility: 'a',
        ownedPaths: [],
        x: 0,
        y: 0,
      },
    ],
    edges: [],
  };
  const noCoordinatorResult = validateSwarmWorkflow(noCoordinator);
  assert.equal(noCoordinatorResult.valid, false);
  assert.ok(noCoordinatorResult.errors.some((issue) => issue.code === 'COORDINATOR_COUNT_INVALID'));
  assert.ok(noCoordinatorResult.warnings.some((issue) => issue.code === 'ORPHAN_WORKER_NODE'));

  // Granting the @claude slot clears the cross-vendor warning; a reachable review loop stays a warning.
  const review: SwarmFlowBlueprint = {
    version: 1,
    viewport: { panX: 0, panY: 0, zoom: 1 },
    nodes: [
      {
        id: 'c',
        name: 'coordinator',
        role: 'coordinator',
        permission: 'workspace_full',
        workspace: 'inherit',
        responsibility: 'lead',
        ownedPaths: [],
        x: 0,
        y: 0,
      },
      {
        id: 'w1',
        name: 'builder',
        role: 'worker',
        permission: 'workspace_full',
        workspace: 'inherit',
        responsibility: 'build',
        ownedPaths: ['src/**'],
        x: 0,
        y: 120,
      },
      {
        id: 'w2',
        name: 'auditor',
        role: 'worker',
        permission: 'read_only',
        workspace: 'inherit',
        provider: 'claude',
        responsibility: 'review',
        ownedPaths: [],
        x: 220,
        y: 120,
      },
    ],
    edges: [
      { id: 'e1', sourceId: 'c', targetId: 'w1', kind: 'supervise' },
      { id: 'e2', sourceId: 'w1', targetId: 'w2', kind: 'handoff' },
      { id: 'e3', sourceId: 'w2', targetId: 'w1', kind: 'review' },
    ],
  };
  const authorized = validateSwarmWorkflow(review, {
    maxActiveWorkers: 6,
    coordinatorProvider: 'antigravity',
    authorizedSlots: [{ provider: 'claude', agent_profile_id: 'prof_claude' }],
  });
  assert.equal(authorized.valid, true);
  assert.equal(authorized.warnings.some((issue) => issue.code === 'CROSS_VENDOR_SLOT_REQUIRED'), false);
  assert.equal(authorized.warnings.some((issue) => issue.code === 'REVIEW_FEEDBACK_LOOP'), true);
  assert.deepEqual(authorized.topologicalOrder, ['c', 'w1', 'w2']);
});

test('orchestrator reducer: typed edges, undo / redo, templates and isolated persistence', () => {
  assert.equal(SWARM_FLOW_TEMPLATES.length, 3);
  for (const template of SWARM_FLOW_TEMPLATES) {
    const check = validateSwarmWorkflow(template.build(), { maxActiveWorkers: 6 });
    assert.equal(check.valid, true, 'template ' + template.id + ' must be a valid DAG');
  }

  let state = createSwarmFlowState(SWARM_FLOW_TEMPLATES[0]!.build());
  state = swarmFlowReducer(state, { type: 'add_node', node: { name: 'qa-worker' } });
  const baseEdges = state.present.edges.length;
  const sourceId = state.present.nodes[1]!.id;
  const targetId = state.present.nodes.find((node) => node.name === 'qa-worker')!.id;

  state = swarmFlowReducer(state, {
    type: 'add_edge',
    id: 'edge-custom',
    sourceId,
    targetId,
    kind: 'parallel',
  });
  assert.equal(state.present.edges.length, baseEdges + 1);
  assert.equal(state.selectedEdgeId, 'edge-custom');

  state = swarmFlowReducer(state, { type: 'select_edge', id: 'edge-custom' });
  assert.equal(state.selectedNodeId, null);
  assert.equal(state.selectedEdgeId, 'edge-custom');

  state = swarmFlowReducer(state, { type: 'update_edge', id: 'edge-custom', kind: 'handoff', label: 'API ready' });
  assert.equal(state.present.edges.find((edge) => edge.id === 'edge-custom')?.kind, 'handoff');

  state = swarmFlowReducer(state, { type: 'delete_selected' });
  assert.equal(state.present.edges.some((edge) => edge.id === 'edge-custom'), false);

  state = swarmFlowReducer(state, { type: 'undo' });
  assert.equal(state.present.edges.find((edge) => edge.id === 'edge-custom')?.label, 'API ready');

  state = swarmFlowReducer(state, { type: 'redo' });
  assert.equal(state.present.edges.some((edge) => edge.id === 'edge-custom'), false);

  // The coordinator node can never be deleted.
  const coordinatorId = state.present.nodes.find((node) => node.role === 'coordinator')!.id;
  state = swarmFlowReducer(state, { type: 'select_node', id: coordinatorId });
  state = swarmFlowReducer(state, { type: 'delete_selected' });
  assert.equal(state.present.nodes.some((node) => node.id === coordinatorId), true);

  // Every history step is kept, capped at 50.
  let deep = createSwarmFlowState(SWARM_FLOW_TEMPLATES[0]!.build());
  for (let index = 0; index < 60; index += 1) {
    deep = swarmFlowReducer(deep, { type: 'add_node', node: { name: 'worker-' + (index + 1) } });
  }
  assert.equal(deep.past.length, 50);

  const memory = new Map<string, string>();
  const storage: SwarmFlowStorageLike = {
    getItem: (key) => memory.get(key) ?? null,
    setItem: (key, value) => {
      memory.set(key, value);
    },
  };
  const custom = swarmFlowReducer(state, {
    type: 'set_viewport',
    viewport: { panX: 120, panY: -40, zoom: 9 },
  }).present;
  assert.equal(clampFlowZoom(9), 1.8);
  assert.equal(saveSwarmFlowBlueprint('proj_a', 'sw_1', custom, storage), true);
  assert.equal(loadSwarmFlowBlueprint('proj_a', 'sw_2', storage), null);

  const loaded = loadSwarmFlowBlueprint('proj_a', 'sw_1', storage);
  assert.ok(loaded);
  assert.equal(loaded.viewport.zoom, 1.8);
  assert.equal(loaded.nodes.length, custom.nodes.length);

  memory.set('crossnode:swarm-flow:v1:proj_a:bad', '{not-json');
  assert.equal(loadSwarmFlowBlueprint('proj_a', 'bad', storage), null);
});

test('blueprint sanitizer drops junk, clamps the viewport and never trusts stored edges', () => {
  assert.equal(sanitizeSwarmFlowBlueprint(null), null);
  assert.equal(sanitizeSwarmFlowBlueprint('nope'), null);
  assert.equal(sanitizeSwarmFlowBlueprint({ nodes: [], edges: [] }), null);

  const round = sanitizeSwarmFlowBlueprint(JSON.parse(JSON.stringify(SWARM_FLOW_TEMPLATES[0]!.build())));
  assert.ok(round);
  assert.equal(round.version, 1);
  assert.equal(round.nodes.length, 4);
  assert.equal(round.edges.length, 6);

  const junk = sanitizeSwarmFlowBlueprint({
    nodes: [{ id: 'n1', name: 'worker-1', role: 'worker' }, { id: '', name: 'x' }, null],
    edges: [
      { id: 'e1', sourceId: 'n1', targetId: 'missing', kind: 'supervise' },
      { id: 'e2', sourceId: 'n1', targetId: 'n1', kind: 'weird' },
    ],
    viewport: { zoom: 99 },
  });
  assert.ok(junk);
  assert.equal(junk.nodes.length, 1);
  assert.equal(junk.edges.length, 1);
  assert.equal(junk.edges[0]!.kind, 'handoff');
  assert.equal(junk.viewport.zoom, 1.8);
});

test('live members become an editable blueprint, and auto-layout keeps the coordinator on top', () => {
  const blueprint = blueprintFromSwarmMembers([
    { name: 'coordinator', role: 'coordinator', depth: 0, provider: 'antigravity', member_state: 'working' },
    {
      name: 'fe-worker',
      depth: 1,
      spawned_by: 'coordinator',
      provider: 'claude',
      agent_profile_id: 'prof_fe',
      model: 'sonnet',
      reasoning_effort: 'high',
      permission: 'read_only',
      workspace_mode: 'worktree',
      member_state: 'working',
    },
    { name: 'gone', depth: 1, member_state: 'killed' },
  ]);
  assert.deepEqual(blueprint.nodes.map((node) => node.name), ['coordinator', 'fe-worker']);
  const worker = blueprint.nodes.find((node) => node.name === 'fe-worker')!;
  assert.equal(worker.provider, 'claude');
  assert.equal(worker.profileId, 'prof_fe');
  assert.equal(worker.model, 'sonnet');
  assert.equal(worker.reasoningEffort, 'high');
  assert.equal(worker.permission, 'read_only');
  assert.equal(worker.workspace, 'worktree');
  assert.equal(blueprint.edges.length, 1);
  assert.equal(blueprint.edges[0]!.kind, 'supervise');
  assert.equal(validateSwarmWorkflow(blueprint, { maxActiveWorkers: 6 }).valid, true);

  const laid = autoLayoutSwarmFlow(blueprint);
  const coordinator = laid.nodes.find((node) => node.role === 'coordinator')!;
  const laidWorker = laid.nodes.find((node) => node.name === 'fe-worker')!;
  assert.ok(laidWorker.y > coordinator.y, 'a supervised worker sits below its coordinator');
});

test('workflow compiler emits escaped plan XML and swarm.send params', () => {
  const blueprint = SWARM_FLOW_TEMPLATES[2]!.build();
  blueprint.nodes[1]!.responsibility = 'Design & verify <contracts>';
  blueprint.nodes[1]!.reasoningEffort = 'high';
  const compiled = compileSwarmWorkflowPlan(blueprint, { maxActiveWorkers: 6 });

  assert.equal(compiled.valid, true);
  assert.match(compiled.xmlPlan, /^<swarm_workflow_plan version="1" max_active_workers="6">/);
  assert.match(compiled.xmlPlan, /Design &amp; verify &lt;contracts&gt;/);
  assert.match(compiled.xmlPlan, /effort="high"/);
  assert.match(compiled.xmlPlan, /<dependencies>[\s\S]*<edge kind="supervise"/);
  assert.match(compiled.xmlPlan, /<workstreams>[\s\S]*<workstream id="ws-1"/);
  assert.match(compiled.dispatchPrompt, /<swarm_workflow_plan/);

  const params = buildSwarmWorkflowSendParams({
    swarmId: 'sw_42',
    text: compiled.dispatchPrompt,
    idempotencyKey: 'swflow_key_1',
    authorizedSlots: [{ agent_profile_id: 'p_claude', provider: 'claude', display_label: '@Claude' }],
  });
  assert.equal(params.swarm_id, 'sw_42');
  assert.equal(params.idempotency_key, 'swflow_key_1');
  assert.equal(params.authorized_slots?.length, 1);
  assert.match(params.text, /<swarm_workflow_plan/);

  const withoutSlots = buildSwarmWorkflowSendParams({ swarmId: 'sw_42', text: 'hi', idempotencyKey: 'k' });
  assert.equal('authorized_slots' in withoutSlots, false);
  assert.throws(() => buildSwarmWorkflowSendParams({ swarmId: ' ', text: 'hi', idempotencyKey: 'k' }));
  assert.throws(() => buildSwarmWorkflowSendParams({ swarmId: 'sw_42', text: '   ', idempotencyKey: 'k' }));
});

test('the orchestrator lives on the existing topology graph, with the timeline tab and schedules', () => {
  const pane = readFileSync('packages/workbench/src/ui-swarm-pane.tsx', 'utf8');
  const hudCss = readFileSync('packages/workbench/src/styles-swarm-hud.css', 'utf8');
  const swarmCss = readFileSync('packages/workbench/src/styles-swarm.css', 'utf8');

  // One graph, two modes — no detached flow strip and no separate editor module.
  assert.match(pane, /type GraphMode = 'live' \| 'orchestrate'/);
  assert.match(pane, /className="swarm-seg"/);
  assert.match(pane, /实时/);
  assert.match(pane, /编排/);
  assert.match(pane, /function LiveTopology\(/);
  assert.match(pane, /function OrchestrateTopology\(/);
  assert.match(pane, /<OrchestrateTopology/);
  assert.match(pane, /className="swarm-graph swarm-orch-canvas"/);
  assert.doesNotMatch(pane, /ui-swarm-flow-editor/);
  assert.doesNotMatch(pane, /<SwarmFlowEditor/);
  assert.equal(existsSync('packages/workbench/src/ui-swarm-flow-editor.tsx'), false);

  // Typed edges, live validation, preview and dispatch.
  assert.match(pane, /SWARM_FLOW_EDGE_KINDS/);
  assert.match(pane, /compileSwarmWorkflowPlan\(/);
  assert.match(pane, /下发编排/);
  assert.match(pane, /mutate\(\s*'swarm\.send'/);
  assert.match(pane, /buildSwarmWorkflowSendParams<SwarmSendSlot>/);

  assert.doesNotMatch(pane, /swarm-orch-port|swarm-orch-zoom|startPan|onWheel/);
  assert.match(pane, /type: 'reparent'/);
  assert.match(pane, /type: 'reorder'/);
  assert.match(pane, /swarm-orch-add/);

  // Vertical timeline tab and the scheduled wake-ups section.
  assert.match(pane, /tab === 'timeline'/);
  assert.match(pane, /<SwarmTimeline/);
  assert.match(pane, /data\.timeline_links \?\? \[\]/);
  assert.match(pane, /onJumpToMessage=\{jumpToTimelineTarget\}/);
  assert.match(pane, /requestHistoryJump\(/);
  assert.match(pane, /function SchedulesSection\(/);
  assert.match(pane, /'swarm\.schedule\.cancel'/);

  // Styling: both themes, reduced motion, and the orchestrator / schedule surfaces.
  assert.match(hudCss, /:root\[data-theme='dark'\]/);
  assert.match(hudCss, /prefers-reduced-motion: reduce/);
  assert.match(hudCss, /\.swarm-tl-wait/);
  assert.match(hudCss, /\.swarm-tl-x/);
  assert.match(swarmCss, /\.swarm-seg/);
  assert.match(swarmCss, /\.swarm-orch-canvas/);
  assert.doesNotMatch(swarmCss, /\.swarm-orch-port/);
  assert.match(swarmCss, /\.swarm-schedules/);
});

/** Load ui-swarm-timeline.tsx in Node by stubbing CSS and sharing live React + i18n. */
let cachedTimelineModule: Promise<any> | null = null;
function loadTimelineModule() {
  if (cachedTimelineModule) return cachedTimelineModule;
  cachedTimelineModule = (async () => {
    const reactUrl = import.meta.resolve('react');
    const reactDomUrl = import.meta.resolve('react-dom');
    const jsxRuntimeUrl = import.meta.resolve('react/jsx-runtime');
    const i18nUrl = pathToFileURL(path.resolve('packages/workbench/src/lib-i18n.ts')).href;
    const result = await build({
      entryPoints: [path.resolve('packages/workbench/src/ui-swarm-timeline.tsx')],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      plugins: [
        {
          name: 'test-stubs',
          setup(builder) {
            builder.onResolve({ filter: /^react$/ }, () => ({ path: reactUrl, external: true }));
            builder.onResolve({ filter: /^react-dom$/ }, () => ({ path: reactDomUrl, external: true }));
            builder.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: jsxRuntimeUrl, external: true }));
            builder.onResolve({ filter: /lib-i18n\.ts$/ }, () => ({ path: i18nUrl, external: true }));
            builder.onResolve({ filter: /\.(css|mp4|jpg|jpeg|webp|png|svg)$/ }, (args) => ({
              path: args.path,
              namespace: 'stub-asset',
            }));
            builder.onLoad({ filter: /.*/, namespace: 'stub-asset' }, () => ({
              contents: 'export default "";',
              loader: 'js',
            }));
          },
        },
      ],
    });
    const code = result.outputFiles[0]!.text;
    const dataUrl = 'data:text/javascript;base64,' + Buffer.from(code, 'utf8').toString('base64');
    return import(dataUrl);
  })();
  return cachedTimelineModule;
}

/** useLayoutEffect is a no-op on the server; keep its warning out of the test output. */
function renderQuiet(node: ReactElement): string {
  const original = console.error;
  console.error = () => {};
  try {
    return renderToStaticMarkup(node);
  } finally {
    console.error = original;
  }
}

test('rendered timeline is a vertical metro line — trunk, curves, wait pill, red marker — never a Gantt bar', async () => {
  const timelineModule = await loadTimelineModule();
  const html = withLocale('zh-CN', () => renderQuiet(createElement(timelineModule.SwarmTimeline, fixture)));

  assert.match(html, /class="swarm-tl"/);
  assert.match(html, /class="swarm-tl-trunk"[^>]*x1="24"/);
  assert.match(html, /class="swarm-tl-out"/);
  assert.match(html, /class="swarm-tl-back"/);
  assert.match(html, /class="swarm-tl-agent"/);
  assert.match(html, /class="swarm-tl-row"/);
  assert.match(html, /class="swarm-tl-wait"[^>]*>1分12 秒</);
  assert.match(html, /class="swarm-tl-x"[^>]*>×</);
  assert.match(html, /没有送达：node offline/);
  assert.match(html, /已回复，用时 1分12 秒/);
  assert.match(html, /发给 fe-worker/);
  assert.match(html, /fe-worker 回复/);
  assert.match(html, /↳ 查看原消息/);
  assert.match(html, /把前端拆成两个分片并行推进/);
  assert.doesNotMatch(html, /class="swarm-tl-row"[^>]*style=/);
  assert.doesNotMatch(html, /gantt|swarm-tl-bar|swarm-tl-lane-bar|swarm-tl-segment/i);

  const rowCount = html.match(/class="swarm-tl-row"/g)?.length ?? 0;
  assert.equal(rowCount, fixture.messages.length + fixture.runs.length);
  assert.match(html, /data-state="done"/);
  assert.match(html, /data-state="working"/);

  const empty = withLocale('zh-CN', () =>
    renderQuiet(createElement(timelineModule.SwarmTimeline, { messages: [], links: [], runs: [], members: [] })),
  );
  assert.match(empty, /还没有对话记录。/);
});

test('a 260-message Swarm caps the fluid layout at the last 200 board messages', async () => {
  const timelineModule = await loadTimelineModule();
  const html = withLocale('zh-CN', () => renderQuiet(createElement(timelineModule.SwarmTimeline, bigFixture(260))));
  const rowCount = html.match(/class="swarm-tl-row"/g)?.length ?? 0;
  assert.equal(rowCount, TIMELINE_MAX_NODES);
  assert.match(html, /仅显示最近 200 条/);
});

test('adding a child, reparenting and reordering are atomic undoable changes', () => {
  let state = createSwarmFlowState(blueprintFromSwarmMembers([{ name: 'coordinator' }, { name: 'design' }, { name: 'build' }]));
  const [root, design, build] = state.present.nodes;
  state = swarmFlowReducer(state, { type: 'add_node', parentId: design!.id });
  const id = state.selectedNodeId!;
  assert.equal(state.present.edges.find(e => e.targetId === id)?.sourceId, design!.id);
  assert.equal(swarmFlowReducer(state, { type: 'reparent', id: root!.id, parentId: id }), state);
  assert.equal(swarmFlowReducer(state, { type: 'reparent', id: design!.id, parentId: id }), state);
  const before = state.present;
  state = swarmFlowReducer(state, { type: 'reparent', id, parentId: build!.id });
  assert.deepEqual(state.present.edges.filter(e => e.targetId === id).map(e => e.sourceId), [build!.id]);
  assert.deepEqual(swarmFlowReducer(state, { type: 'undo' }).present, before);
  state = swarmFlowReducer(state, { type: 'reorder', id: design!.id, targetId: build!.id });
  assert.equal(state.present.nodes[1]!.id, build!.id);
  state = swarmFlowReducer(state, { type: 'add_edge', sourceId: id, targetId: root!.id, kind: 'report' });
  state = swarmFlowReducer(state, { type: 'update_node', id, patch: { roleLabel: 'QA & test' } });
  const plan = compileSwarmWorkflowPlan(sanitizeSwarmFlowBlueprint(state.present)!);
  assert.equal(plan.valid, true);
  assert.match(plan.xmlPlan, /kind="report"/);
  assert.match(plan.xmlPlan, /role="QA &amp; test"/);
});
