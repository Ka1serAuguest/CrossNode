import assert from 'node:assert/strict';
import test from 'node:test';
import { timelineLinks } from '../packages/swarm/src/timeline.ts';
import type { SwarmBoardMessage, SwarmTimelineRun } from '../packages/swarm/src/contracts.ts';

test('timeline retains target, reply and first matching run order for 200 messages and runs', t => {
  const at = (i: number) => new Date(i * 1000).toISOString();
  t.mock.method(Date, 'now', () => 300000);
  const runs = Array.from({ length: 200 }, (_, i) => ({
    member_name: 'worker', session_id: 'run-' + i, started_at: at(i), ended_at: at(i + 1),
    board_seq_at_settle: i + 1, failed: false, links: [],
  } as unknown as SwarmTimelineRun));
  const messages = Array.from({ length: 200 }, (_, i) => ({
    seq: i + 1, created_at: at(i), sender_name: i < 100 ? 'lead' : 'worker',
    mentions: i < 100 ? ['worker', 'peer', 'worker'] : [],
    reply_to_seq: i < 100 ? null : (i % 50) + 1,
    delivery_receipts: i < 100 ? [{ target_name: 'peer', status: 'skipped_busy' }] : [],
  } as unknown as SwarmBoardMessage));
  const expected = messages.flatMap((m, i) => i >= 100 ? [] :
    [...(i < 50 ? [i + 100, i + 150] : [null]).map(reply => ({
      request_seq: m.seq, reply_seq: reply === null ? null : reply + 1, from: 'lead', to: 'worker',
      wait_ms: ((reply ?? 300) - i) * 1000, undelivered: reply === null, failed: false,
      target_session_id: 'run-' + (reply === null ? i : reply - 1), target_message_seq: reply === null ? m.seq : reply + 1,
    })), { request_seq: m.seq, reply_seq: null, from: 'lead', to: 'peer', wait_ms: (300 - i) * 1000,
      undelivered: true, failed: false, target_session_id: null, target_message_seq: m.seq }]);
  const start = performance.now();
  const actual = timelineLinks(runs, messages, []);
  const ms = performance.now() - start;
  assert.deepEqual(actual, expected);
  assert.deepEqual(runs[99].links, [actual[0], actual[actual.length - 2]]);
  t.diagnostic(ms.toFixed(2) + ' ms');
  assert.ok(ms < 50);
});
