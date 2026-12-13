/**
 * Vertical metro-line Swarm conversation timeline.
 *
 * One clean trunk on the left carries the conversation (owner messages, agent replies, system
 * notices). Every cross-agent ask leaves the trunk on a smooth curve into that agent's own lane,
 * and the reply arcs back into the trunk with a wait-duration pill beside it. An undelivered or
 * failed ask breaks halfway with a red marker instead of returning.
 *
 * Pure layout + geometry: no React, no DOM and no API client, so `node --test` imports it directly
 * and the browser HUD and the unit tests share identical math.
 */
import { getLocale, t } from './lib-i18n.ts';

/** Rows kept in the model; older board messages fall off the top with a visible count. */
export const TIMELINE_MAX_NODES = 200;
export const TIMELINE_ROW_HEIGHT = 52;
export const TIMELINE_TRUNK_X = 22;
export const TIMELINE_LANE_GAP = 34;
export const TIMELINE_MAX_LANES = 4;
export const TIMELINE_OVERSCAN_ROWS = 6;
/** Where an undelivered / failed branch stops: the curve is drawn up to this ratio, then breaks. */
export const TIMELINE_BREAK_RATIO = 0.55;
/** Room kept right of the last lane so a wait pill never runs into the message rows. */
export const TIMELINE_PILL_ROOM = 56;

export type TimelineBranchState = 'replied' | 'pending' | 'undelivered' | 'failed';
export type TimelineTrackState = 'working' | 'done' | 'waiting' | 'failed' | 'retired';
export type TimelineNodeKind = 'owner' | 'agent' | 'system';

export interface TimelinePoint {
  x: number;
  y: number;
}

export interface TimelineCubic {
  p0: TimelinePoint;
  p1: TimelinePoint;
  p2: TimelinePoint;
  p3: TimelinePoint;
}

export interface TimelineLinkInput {
  request_seq: number;
  reply_seq: number | null;
  from: string | null;
  to: string;
  wait_ms: number;
  undelivered: boolean;
  failed: boolean;
  target_session_id?: string | null;
  target_message_seq?: number | null;
}

export interface TimelineRunInput {
  session_id: string;
  member_name: string;
  status: string;
  started_at: string;
  ended_at: string | null;
  target_turn_seq?: number | null;
  failed?: boolean;
  board_seq_at_settle?: number | null;
}

export interface TimelineMessageInput {
  seq: number;
  kind: string;
  sender_name: string | null;
  body: string;
  created_at: string;
  reply_to_seq?: number | null;
  delivery_receipts?: ReadonlyArray<{ target_name: string; status: string; reason?: string }> | null;
}

export interface TimelineMemberInput {
  name: string;
  member_state?: string;
  provider?: string | null;
  last_error?: unknown;
}

export interface SwarmTimelineInput {
  messages: ReadonlyArray<TimelineMessageInput>;
  links: ReadonlyArray<TimelineLinkInput>;
  runs: ReadonlyArray<TimelineRunInput>;
  members: ReadonlyArray<TimelineMemberInput>;
}

/** Everything a click needs to land on the exact message / turn / member. */
export interface TimelineJumpTarget {
  boardSeq: number;
  memberName: string | null;
  turnSeq: number | null;
  sessionId: string | null;
}

export interface TimelineTrunkNode {
  key: string;
  seq: number;
  index: number;
  kind: TimelineNodeKind;
  sender: string | null;
  title: string;
  tag: string;
  detail: string;
  atMs: number;
  time: string;
  jump: TimelineJumpTarget;
}

export interface TimelineBranch {
  key: string;
  agent: string;
  lane: number;
  laneX: number;
  state: TimelineBranchState;
  fromSeq: number;
  toSeq: number | null;
  rowStart: number;
  rowEnd: number;
  y0: number;
  ym: number;
  y1: number;
  outPath: string;
  backPath: string | null;
  breakPoint: TimelinePoint | null;
  waitMs: number;
  waitLabel: string | null;
  errorText: string | null;
  jump: TimelineJumpTarget;
}

export interface TimelineTrackNode {
  key: string;
  y: number;
  state: TimelineTrackState;
  label: string;
  jump: TimelineJumpTarget;
}

export interface TimelineTrack {
  key: string;
  agent: string;
  lane: number;
  laneX: number;
  rowStart: number;
  rowEnd: number;
  y1: number;
  y2: number;
  nodes: TimelineTrackNode[];
}

export interface TimelineLane {
  agent: string;
  index: number;
  x: number;
  overflow: boolean;
}

export interface SwarmTimelineModel {
  nodes: TimelineTrunkNode[];
  branches: TimelineBranch[];
  tracks: TimelineTrack[];
  lanes: TimelineLane[];
  graphWidth: number;
  height: number;
  /** Board messages dropped because the window is longer than `TIMELINE_MAX_NODES`. */
  truncated: number;
  empty: boolean;
}

const KIND_TAGS: Readonly<Record<string, [string, string]>> = {
  brief: ['任务说明', 'Brief'],
  directive: ['指令', 'Directive'],
  handoff: ['交接', 'Handoff'],
  question: ['提问', 'Question'],
  blocker: ['受阻', 'Blocker'],
  review_request: ['请求复核', 'Review request'],
  result: ['结果', 'Result'],
  ack: ['收到', 'Ack'],
  status_update: ['进度', 'Status'],
  system_notice: ['系统通知', 'System'],
  system_fallback: ['系统兜底', 'Fallback'],
  circuit_breaker: ['防循环暂停', 'Loop breaker'],
  member_event: ['成员变动', 'Member event'],
};

function kindTag(kind: string): string {
  const pair = KIND_TAGS[kind];
  return pair ? t(pair[0], pair[1]) : kind;
}

function excerpt(text: string, max = 96): string {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

/** `14s` / `1m 12s` / `6m` / `1h 2m`, localized for Chinese. */
export function formatTimelineDuration(ms: number): string {
  const total = Math.max(0, Math.round((Number.isFinite(ms) ? ms : 0) / 1000));
  if (total < 60) return t('{0}秒', '{0}s', { 0: total });
  if (total < 3600) {
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    return seconds
      ? t('{0}分{1}秒', '{0}m {1}s', { 0: minutes, 1: seconds })
      : t('{0}分钟', '{0}m', { 0: minutes });
  }
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return minutes
    ? t('{0}小时{1}分', '{0}h {1}m', { 0: hours, 1: minutes })
    : t('{0}小时', '{0}h', { 0: hours });
}

/** The pill beside a returning arc: how long the ask waited before the reply came back. */
export function formatWaitLabel(ms: number, state: TimelineBranchState): string {
  const duration = formatTimelineDuration(ms);
  if (state === 'replied') return t('等了 {0}', '{0}', { 0: duration });
  if (state === 'pending') return t('等待中 {0}', 'waiting {0}', { 0: duration });
  return duration;
}

/** A `last_error` / delivery receipt reason as one readable line, or null when there is none. */
export function timelineErrorText(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() || null;
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  for (const key of ['message', 'error', 'reason', 'detail', 'code'] as const) {
    const candidate = record[key];
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  try {
    const json = JSON.stringify(value);
    return json && json !== '{}' ? json.slice(0, 200) : null;
  } catch {
    return null;
  }
}

export function cubicPoint(curve: TimelineCubic, at: number): TimelinePoint {
  const u = 1 - at;
  const a = u * u * u;
  const b = 3 * u * u * at;
  const c = 3 * u * at * at;
  const d = at * at * at;
  return {
    x: a * curve.p0.x + b * curve.p1.x + c * curve.p2.x + d * curve.p3.x,
    y: a * curve.p0.y + b * curve.p1.y + c * curve.p2.y + d * curve.p3.y,
  };
}

export function pathOf(curve: TimelineCubic): string {
  return (
    'M ' + round(curve.p0.x) + ' ' + round(curve.p0.y) +
    ' C ' + round(curve.p1.x) + ' ' + round(curve.p1.y) +
    ', ' + round(curve.p2.x) + ' ' + round(curve.p2.y) +
    ', ' + round(curve.p3.x) + ' ' + round(curve.p3.y)
  );
}

/**
 * Out curve leaves the trunk horizontally and lands on the lane node from above; the return arc
 * leaves the lane node downwards and merges back into the trunk horizontally.
 */
export function branchGeometry(
  trunkX: number,
  y0: number,
  laneX: number,
  y1: number,
): { ym: number; out: TimelineCubic; back: TimelineCubic } {
  const dx = laneX - trunkX;
  const ym = y0 + Math.max(20, (y1 - y0) * 0.45);
  return {
    ym,
    out: {
      p0: { x: trunkX, y: y0 },
      p1: { x: trunkX + dx * 0.6, y: y0 },
      p2: { x: laneX, y: ym - (ym - y0) * 0.5 },
      p3: { x: laneX, y: ym },
    },
    back: {
      p0: { x: laneX, y: ym },
      p1: { x: laneX, y: ym + (y1 - ym) * 0.5 },
      p2: { x: trunkX + dx * 0.6, y: y1 },
      p3: { x: trunkX, y: y1 },
    },
  };
}

/** Rows intersecting the scroll window, with overscan so a fast scroll never shows a gap. */
export function visibleRowRange(
  scrollTop: number,
  viewportHeight: number,
  rowHeight: number,
  total: number,
  overscan = TIMELINE_OVERSCAN_ROWS,
): { start: number; end: number } {
  if (total <= 0 || rowHeight <= 0) return { start: 0, end: 0 };
  // An overscrolled pane must keep its last rows: never index past the final row.
  const first = Math.min(Math.max(0, Math.floor(Math.max(0, scrollTop) / rowHeight)), total - 1);
  const visible = Math.ceil(Math.max(0, viewportHeight) / rowHeight);
  const start = Math.max(0, first - overscan);
  const end = Math.min(total, Math.max(start, first + visible + overscan));
  return { start, end };
}

function clockLabel(ms: number): string {
  if (!Number.isFinite(ms)) return '';
  try {
    return new Date(ms).toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  } catch {
    return new Date(ms).toISOString().slice(11, 16);
  }
}

function trackState(status: string, failed: boolean): TimelineTrackState {
  if (failed || status === 'failed' || status === 'error') return 'failed';
  if (status === 'active' || status === 'working' || status === 'running' || status === 'spawning' || status === 'queued') {
    return 'working';
  }
  if (status === 'stopped' || status === 'cancelled' || status === 'killed' || status === 'killing' || status === 'aborted') {
    return 'retired';
  }
  if (status === 'unknown' || status === 'waiting_for_user' || status === 'blocked') return 'waiting';
  return 'done';
}

export function buildSwarmTimelineModel(input: SwarmTimelineInput): SwarmTimelineModel {
  const sorted = [...input.messages]
    .filter((message) => Number.isFinite(message.seq))
    .sort((left, right) => left.seq - right.seq);
  const truncated = Math.max(0, sorted.length - TIMELINE_MAX_NODES);
  const kept = truncated > 0 ? sorted.slice(-TIMELINE_MAX_NODES) : sorted;
  const membersByName = new Map(input.members.map((member) => [member.name, member]));
  const receiptsBySeq = new Map(kept.map((message) => [message.seq, message.delivery_receipts ?? null]));

  const nodes: TimelineTrunkNode[] = kept.map((message, index) => {
    const atMs = Date.parse(message.created_at);
    const isOwner = message.sender_name === null && message.kind === 'directive';
    const kind: TimelineNodeKind = isOwner ? 'owner' : message.sender_name === null ? 'system' : 'agent';
    return {
      key: 'seq-' + message.seq,
      seq: message.seq,
      index,
      kind,
      sender: message.sender_name,
      title: isOwner ? t('你', 'You') : message.sender_name ?? t('系统', 'System'),
      tag: message.reply_to_seq != null ? t('回复', 'Reply') : kindTag(message.kind),
      detail: excerpt(message.body),
      atMs: Number.isFinite(atMs) ? atMs : Number.NaN,
      time: clockLabel(atMs),
      jump: { boardSeq: message.seq, memberName: message.sender_name, turnSeq: null, sessionId: null },
    };
  });

  const rowBySeq = new Map(nodes.map((node) => [node.seq, node]));
  const rowY = (index: number) => index * TIMELINE_ROW_HEIGHT + TIMELINE_ROW_HEIGHT / 2;

  const laneOrder: string[] = [];
  const laneIndexOf = (agent: string): number => {
    const existing = laneOrder.indexOf(agent);
    if (existing >= 0) return Math.min(existing, TIMELINE_MAX_LANES - 1);
    laneOrder.push(agent);
    return Math.min(laneOrder.length - 1, TIMELINE_MAX_LANES - 1);
  };
  const laneXOf = (lane: number) => TIMELINE_TRUNK_X + TIMELINE_LANE_GAP * (lane + 1);

  const branches: TimelineBranch[] = [];
  const orderedLinks = [...input.links].sort((left, right) => left.request_seq - right.request_seq);
  for (const link of orderedLinks) {
    const request = rowBySeq.get(link.request_seq);
    if (!request) continue;
    const reply = link.reply_seq != null ? rowBySeq.get(link.reply_seq) ?? null : null;
    const lane = laneIndexOf(link.to);
    const laneX = laneXOf(lane);
    const y0 = rowY(request.index);
    const y1 = reply ? Math.max(rowY(reply.index), y0 + 24) : y0 + TIMELINE_ROW_HEIGHT * 0.9;
    const geometry = branchGeometry(TIMELINE_TRUNK_X, y0, laneX, y1);
    const state: TimelineBranchState = link.undelivered
      ? 'undelivered'
      : link.failed
        ? 'failed'
        : reply
          ? 'replied'
          : 'pending';
    const broken = state === 'undelivered' || state === 'failed';
    const receipt = (receiptsBySeq.get(link.request_seq) ?? []).find((item) => item.target_name === link.to);
    const member = membersByName.get(link.to);
    const errorText = broken
      ? timelineErrorText(member?.last_error) ??
        timelineErrorText(receipt?.reason) ??
        timelineErrorText(receipt?.status) ??
        t('没有送达', 'Not delivered')
      : null;
    const run = input.runs.find((candidate) => candidate.member_name === link.to);
    branches.push({
      key: 'link-' + link.request_seq + '-' + link.to + '-' + link.reply_seq,
      agent: link.to,
      lane,
      laneX,
      state,
      fromSeq: link.request_seq,
      toSeq: reply ? reply.seq : null,
      rowStart: request.index,
      rowEnd: reply ? reply.index : request.index,
      y0,
      ym: geometry.ym,
      y1,
      outPath: pathOf(geometry.out),
      backPath: broken ? null : pathOf(geometry.back),
      breakPoint: broken ? cubicPoint(geometry.out, TIMELINE_BREAK_RATIO) : null,
      waitMs: Math.max(0, link.wait_ms || 0),
      waitLabel: broken ? null : formatWaitLabel(link.wait_ms, state),
      errorText,
      jump: {
        boardSeq: link.target_message_seq ?? link.request_seq,
        memberName: link.to,
        turnSeq: run?.target_turn_seq ?? null,
        sessionId: link.target_session_id ?? null,
      },
    });
  }

  const rowIndexAt = (ms: number): number => {
    if (!Number.isFinite(ms) || nodes.length === 0) return 0;
    let found = 0;
    for (const node of nodes) {
      if (Number.isFinite(node.atMs) && node.atMs <= ms) found = node.index;
    }
    return found;
  };

  const tracks: TimelineTrack[] = [];
  const orderedRuns = [...input.runs].sort((left, right) => Date.parse(left.started_at) - Date.parse(right.started_at));
  for (const run of orderedRuns) {
    const lane = laneIndexOf(run.member_name);
    const laneX = laneXOf(lane);
    const startMs = Date.parse(run.started_at);
    const endMs = run.ended_at ? Date.parse(run.ended_at) : Number.NaN;
    const rowStart = rowIndexAt(startMs);
    const rowEnd = Number.isFinite(endMs) ? Math.max(rowStart, rowIndexAt(endMs)) : Math.max(rowStart, nodes.length - 1);
    const state = trackState(run.status, run.failed === true);
    const jump: TimelineJumpTarget = {
      boardSeq: run.board_seq_at_settle ?? nodes[rowStart]?.seq ?? 0,
      memberName: run.member_name,
      turnSeq: run.target_turn_seq ?? null,
      sessionId: run.session_id,
    };
    tracks.push({
      key: 'run-' + run.session_id,
      agent: run.member_name,
      lane,
      laneX,
      rowStart,
      rowEnd,
      y1: rowY(rowStart),
      y2: rowY(rowEnd),
      nodes: [
        { key: 'run-' + run.session_id + ':start', y: rowY(rowStart), state, label: '@' + run.member_name, jump },
        { key: 'run-' + run.session_id + ':end', y: rowY(rowEnd), state, label: '@' + run.member_name, jump },
      ],
    });
  }

  const laneCount = Math.max(1, Math.min(laneOrder.length, TIMELINE_MAX_LANES));
  const lanes: TimelineLane[] = laneOrder.map((agent, index) => ({
    agent,
    index: Math.min(index, TIMELINE_MAX_LANES - 1),
    x: laneXOf(Math.min(index, TIMELINE_MAX_LANES - 1)),
    overflow: index >= TIMELINE_MAX_LANES,
  }));

  return {
    nodes,
    branches,
    tracks,
    lanes,
    graphWidth: TIMELINE_TRUNK_X + TIMELINE_LANE_GAP * laneCount + TIMELINE_PILL_ROOM,
    height: nodes.length * TIMELINE_ROW_HEIGHT,
    truncated,
    empty: nodes.length === 0,
  };
}
