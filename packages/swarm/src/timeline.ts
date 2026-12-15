import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { SwarmTimelineRun, SwarmTimelineLink, SwarmBoardMessage, SwarmMemberRecord } from './contracts.ts';

type SqlRow = Record<string, SQLOutputValue>;

function asString(value: SQLOutputValue | undefined): string {
  return typeof value === 'string' ? value : String(value ?? '');
}

function asNullableNumber(value: SQLOutputValue | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Read-only query over `swarm_member_sessions` for the Swarm Timeline HUD.
 * Gracefully returns `[]` when the optional runtime session table has not been initialized yet.
 */
export function listSwarmTimelineRuns(
  db: DatabaseSync,
  swarmId: string,
  limit = 500,
): SwarmTimelineRun[] {
  const safeLimit = Math.max(0, Math.min(1000, Math.trunc(limit)));
  if (safeLimit === 0) return [];
  let rows: SqlRow[];
  try {
    rows = db
      .prepare(
        `SELECT session_id, member_name, status, board_seq_at_settle, created_at, updated_at
           FROM (
             SELECT session_id, member_name, status, board_seq_at_settle, created_at, updated_at
               FROM swarm_member_sessions
              WHERE swarm_id = ?
              ORDER BY created_at DESC, rowid DESC
              LIMIT ?
           )
          ORDER BY created_at ASC`,
      )
      .all(swarmId, safeLimit) as SqlRow[];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table/i.test(message)) return [];
    throw error;
  }
  const turns = new Map<string, number>();
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_turns'").get()) {
      for (const turn of db.prepare(
        'SELECT t.id,t.sequence FROM conversation_turns t JOIN swarm_member_sessions s ON s.session_id=t.id WHERE s.swarm_id=?',
      ).all(swarmId)) turns.set(asString(turn.id), Number(turn.sequence));
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/no such (table|column)/i.test(message)) throw error;
  }
  return rows.map((row) => {
    const status = asString(row.status);
    const startedAt = asString(row.created_at);
    const updatedAt = asString(row.updated_at) || startedAt;
    return {
      lane_id: asString(row.member_name),
      parent_lane_id: null,
      target_turn_seq: turns.get(asString(row.session_id)) ?? null,
      elapsed_ms: Math.max(0, (status === 'active' ? Date.now() : Date.parse(updatedAt)) - Date.parse(startedAt)) || 0,
      failed: status === 'failed' || status === 'unknown',
      links: [],
      session_id: asString(row.session_id),
      member_name: asString(row.member_name),
      status,
      started_at: startedAt,
      ended_at: status === 'active' ? null : updatedAt,
      updated_at: updatedAt,
      board_seq_at_settle: asNullableNumber(row.board_seq_at_settle),
    };
  });
}

export function timelineLinks(runs: SwarmTimelineRun[], messages: SwarmBoardMessage[], members: SwarmMemberRecord[]) {
  const lanes = new Map(members.map(member => [member.name, member]));
  const links: SwarmTimelineLink[] = [];
  const unordered = new Set<string>();
  const runsByMember = new Map<string, SwarmTimelineRun[]>();
  for (const run of runs) {
    run.parent_lane_id = lanes.get(run.member_name)?.spawned_by ?? null;
    const group = runsByMember.get(run.member_name) ?? [];
    if (group.length && group[group.length - 1].started_at > run.started_at) unordered.add(run.member_name);
    group.push(run);
    runsByMember.set(run.member_name, group);
  }

  // Board rows arrive in sequence order. Once a run is too old it cannot match
  // a later query. Keep independent cursors because replies may arrive out of order
  // relative to their requests. Rewind for imported rows with a clock regression.
  const repliesBySeq = new Map<number, Map<string, SwarmBoardMessage[]>>();
  const replyRuns = new Map<SwarmBoardMessage, SwarmTimelineRun>();
  const replyCursor = new Map<string, number>();
  const requestCursor = new Map<string, number>();
  let previous = '';
  let sequence = 0;
  for (const reply of messages) {
    if (reply.reply_to_seq == null || !reply.sender_name) continue;
    const sender = reply.sender_name;
    const bySender = repliesBySeq.get(reply.reply_to_seq) ?? new Map<string, SwarmBoardMessage[]>();
    const group = bySender.get(sender) ?? [];
    group.push(reply);
    bySender.set(sender, group);
    repliesBySeq.set(reply.reply_to_seq, bySender);
    if (reply.created_at < previous) replyCursor.clear();
    previous = reply.created_at;
    const candidates = runsByMember.get(sender) ?? [];
    let cursor = replyCursor.get(sender) ?? 0;
    while (candidates[cursor]?.ended_at && candidates[cursor].ended_at! < reply.created_at) cursor++;
    replyCursor.set(sender, cursor);
    // A caller may supply runs in another order than the store's ascending starts.
    const candidate = unordered.has(sender)
      ? candidates.find(run => run.started_at <= reply.created_at && (!run.ended_at || run.ended_at >= reply.created_at))
      : candidates[cursor];
    if (candidate && candidate.started_at <= reply.created_at) replyRuns.set(reply, candidate);
  }
  previous = '';
  for (const request of messages) {
    if (request.created_at < previous || request.seq < sequence) requestCursor.clear();
    previous = request.created_at;
    sequence = request.seq;
    const replies = repliesBySeq.get(request.seq);
    const receipts = new Map<string, NonNullable<SwarmBoardMessage['delivery_receipts']>[number]>();
    for (const receipt of request.delivery_receipts ?? [])
      if (!receipts.has(receipt.target_name)) receipts.set(receipt.target_name, receipt);
    const targets = new Set([...request.mentions, ...receipts.keys(), ...(replies?.keys() ?? [])]);
    for (const to of targets) {
      const receipt = receipts.get(to);
      for (const reply of replies?.get(to) ?? [null]) {
        let run = reply ? replyRuns.get(reply) : undefined;
        if (!reply) {
          const candidates = runsByMember.get(to) ?? [];
          let cursor = requestCursor.get(to) ?? 0;
          while (cursor < candidates.length) {
            const candidate = candidates[cursor];
            if ((candidate.board_seq_at_settle ?? 0) >= request.seq ||
                (candidate.started_at >= request.created_at && (candidate.failed || !candidate.ended_at))) break;
            cursor++;
          }
          requestCursor.set(to, cursor);
          run = candidates[cursor];
        }
        const undelivered = !reply && (receipt?.status.startsWith('skipped_') ??
          (!lanes.has(to) || lanes.get(to)!.delivered_seq < request.seq));
        const failed = run?.failed ?? (!reply && lanes.get(to)?.member_state === 'failed');
        const until = reply?.created_at ?? (failed ? run?.ended_at : null);
        const link = {
          request_seq: request.seq, reply_seq: reply?.seq ?? null, from: request.sender_name, to,
          wait_ms: Math.max(0, (until ? Date.parse(until) : Date.now()) - Date.parse(request.created_at)) || 0,
          undelivered, failed, target_session_id: run?.session_id ?? null,
          target_message_seq: reply?.seq ?? request.seq,
        };
        links.push(link);
        run?.links.push(link);
      }
    }
  }
  return links;
}
