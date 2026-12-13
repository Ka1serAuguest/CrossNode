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
  for (const run of runs) run.parent_lane_id = lanes.get(run.member_name)?.spawned_by ?? null;
  for (const request of messages) {
    const replies = messages.filter(message => message.reply_to_seq === request.seq);
    const targets = new Set([...request.mentions, ...(request.delivery_receipts ?? []).map(r => r.target_name)]);
    for (const reply of replies) if (reply.sender_name) targets.add(reply.sender_name);
    for (const to of targets) {
      const receipt = request.delivery_receipts?.find(item => item.target_name === to);
      const responses = replies.filter(reply => reply.sender_name === to);
      for (const reply of responses.length ? responses : [null]) {
        const run = runs.find(candidate => candidate.member_name === to &&
          (reply ? candidate.started_at <= reply.created_at && (!candidate.ended_at || candidate.ended_at >= reply.created_at)
            : (candidate.board_seq_at_settle ?? 0) >= request.seq ||
              (candidate.started_at >= request.created_at && (candidate.failed || !candidate.ended_at))));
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
