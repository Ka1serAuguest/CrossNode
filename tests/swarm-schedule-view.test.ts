import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inLocale } from '../packages/workbench/src/lib-i18n.ts';
import {
  buildScheduleCancelParams,
  formatDurationSeconds,
  parseSwarmSchedules,
  scheduleCanCancel,
  scheduleNextRunView,
  scheduleRunsText,
  scheduleStatusText,
  scheduleTriggerText,
  sortSwarmSchedules,
} from '../packages/workbench/src/lib-swarm-view.ts';

const record = (over: Record<string, unknown> = {}) => ({
  id: 's1',
  swarm_id: 'sw1',
  name: null,
  prompt: 'check the queue',
  target_name: 'worker-a',
  trigger: 'interval',
  delay_seconds: null,
  interval_seconds: 3600,
  cron: null,
  status: 'active',
  run_count: 2,
  max_runs: 20,
  next_run_at: '2026-12-12T10:00:00.000Z',
  last_run_at: '2026-12-12T09:00:00.000Z',
  created_by: 'coordinator',
  cancelled_by: null,
  ...over,
});

test('schedule parsing tolerates a missing or malformed snapshot field', () => {
  assert.deepEqual(parseSwarmSchedules(undefined), []);
  assert.deepEqual(parseSwarmSchedules('nope'), []);
  assert.deepEqual(parseSwarmSchedules([null, 5, { id: '  ' }]), []);
  const [view] = parseSwarmSchedules([record({ id: ' s1 ', trigger: 'weird', status: 'weird' })]);
  assert.ok(view);
  assert.equal(view.id, 's1');
  assert.equal(view.trigger, 'unknown');
  assert.equal(view.status, 'unknown');
  assert.equal(view.maxRuns, 20);
});

test('trigger, status, runs and cancel rules read correctly in both locales', () => {
  const interval = parseSwarmSchedules([record()])[0]!;
  const cron = parseSwarmSchedules([record({ trigger: 'cron', cron: '*/5 * * * *', interval_seconds: null })])[0]!;
  const delay = parseSwarmSchedules([record({ trigger: 'delay', delay_seconds: 90, interval_seconds: null })])[0]!;
  const cancelled = parseSwarmSchedules([record({ status: 'cancelled' })])[0]!;

  assert.equal(scheduleTriggerText(interval), '每 1 小时');
  assert.equal(scheduleTriggerText(cron), 'cron */5 * * * *');
  assert.equal(scheduleTriggerText(delay), '延迟 1 分 30 秒');
  assert.equal(formatDurationSeconds(3600), '1 小时');
  assert.equal(formatDurationSeconds(3725), '1 小时 2 分');
  assert.equal(formatDurationSeconds(45), '45 秒');
  assert.equal(scheduleStatusText(interval), '生效中');
  assert.equal(scheduleStatusText(cancelled), '已取消');
  assert.equal(scheduleCanCancel(interval), true);
  assert.equal(scheduleCanCancel(cancelled), false);
  assert.equal(scheduleRunsText(interval), '2 / 20');
  assert.equal(scheduleRunsText(parseSwarmSchedules([record({ max_runs: 0 })])[0]!), '2 / ∞');

  inLocale('en', () => {
    assert.equal(scheduleTriggerText(interval), 'every 1h');
    assert.equal(scheduleTriggerText(delay), 'after 1m 30s');
    assert.equal(scheduleStatusText(cancelled), 'Cancelled');
    assert.equal(formatDurationSeconds(null), 'not set');
  });
});

test('next run view is relative, absolute and flags an overdue schedule', () => {
  const view = parseSwarmSchedules([record()])[0]!;
  const now = Date.parse('2026-12-12T09:00:00.000Z');
  const upcoming = scheduleNextRunView(view, now);
  assert.equal(upcoming.overdue, false);
  assert.equal(upcoming.relative, '1 小时后');
  assert.ok(upcoming.absolute && upcoming.absolute.length > 0);

  const overdue = scheduleNextRunView(view, now + 2 * 3600_000);
  assert.equal(overdue.overdue, true);
  assert.equal(overdue.relative, '1 小时前');

  const done = parseSwarmSchedules([record({ status: 'completed', next_run_at: null })])[0]!;
  assert.deepEqual(scheduleNextRunView(done, now), { relative: null, absolute: null, overdue: false });
});

test('live schedules sort before finished ones, then by next fire time', () => {
  const sorted = sortSwarmSchedules(parseSwarmSchedules([
    record({ id: 'done', status: 'completed', next_run_at: null }),
    record({ id: 'late', next_run_at: '2026-12-12T12:00:00.000Z' }),
    record({ id: 'soon', next_run_at: '2026-12-12T10:30:00.000Z' }),
    record({ id: 'paused', status: 'paused' }),
  ]));
  assert.deepEqual(sorted.map((view) => view.id), ['soon', 'late', 'paused', 'done']);
});

test('cancel params match the swarm.schedule.cancel owner procedure', () => {
  assert.deepEqual(
    buildScheduleCancelParams({ swarmId: 'sw1', scheduleId: 's1', idempotencyKey: 'k1' }),
    { swarm_id: 'sw1', schedule_id: 's1', idempotency_key: 'k1' },
  );
});
