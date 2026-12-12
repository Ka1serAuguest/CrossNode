import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  buildScheduleCreateDirective,
  buildScheduleCreateSendParams,
  buildScheduleToolArgs,
  emptySwarmScheduleDraft,
  isValidCronExpression,
  parseSwarmSchedules,
  scheduleCountdownText,
  scheduleTargetOptions,
  scheduleTriggerBadgeText,
  sortSwarmSchedules,
  validateSwarmScheduleDraft,
  type SwarmScheduleDraft,
  type SwarmScheduleView,
} from '../packages/workbench/src/lib-swarm-view.ts';

/** D5: Antigravity-style Swarm scheduled wake-ups — parsing, live countdown and the quick creator. */

const draft = (overrides: Partial<SwarmScheduleDraft> = {}): SwarmScheduleDraft => ({
  ...emptySwarmScheduleDraft(),
  prompt: 'Check the build and report back',
  ...overrides,
});

const view = (overrides: Partial<SwarmScheduleView> = {}): SwarmScheduleView => ({
  id: 'sched-1',
  swarmId: 'swarm-1',
  name: null,
  prompt: 'Check the build',
  targetName: 'coordinator',
  trigger: 'delay',
  delaySeconds: 300,
  intervalSeconds: null,
  cron: null,
  status: 'active',
  runCount: 0,
  maxRuns: 1,
  nextRunAt: null,
  lastRunAt: null,
  createdBy: 'coordinator',
  cancelledBy: null,
  ...overrides,
});

test('the countdown ticks in real units and never shows a stale relative label', () => {
  const now = Date.parse('2026-12-12T10:00:00.000Z');
  const at = (deltaMs: number) => new Date(now + deltaMs).toISOString();
  assert.equal(scheduleCountdownText(view({ nextRunAt: at(65_000) }), now), '01:05');
  assert.equal(scheduleCountdownText(view({ nextRunAt: at(2 * 3600_000 + 61_000) }), now), '02:01:01');
  const multiDay = scheduleCountdownText(view({ nextRunAt: at(2 * 86400_000 + 3661_000) }), now);
  assert.ok(multiDay, 'a multi-day countdown still renders');
  assert.match(multiDay, /^(2 天 01:01:01|2d 01:01:01)$/);
  const overdue = scheduleCountdownText(view({ nextRunAt: at(-1000) }), now);
  assert.ok(overdue, 'an overdue schedule says so instead of showing a stale time');
  assert.match(overdue, /^(即将触发|Due now)$/);
  assert.equal(scheduleCountdownText(view({ nextRunAt: null }), now), null, 'a finished schedule has no countdown');
  assert.equal(scheduleCountdownText(view({ nextRunAt: 'not a date' }), now), null);
});

test('trigger badges name the kind of automation', () => {
  assert.match(scheduleTriggerBadgeText(view({ trigger: 'delay' })), /^(倒计时|Countdown)$/);
  assert.match(scheduleTriggerBadgeText(view({ trigger: 'interval' })), /^(周期|Interval)$/);
  assert.equal(scheduleTriggerBadgeText(view({ trigger: 'cron' })), 'Cron');
  assert.match(scheduleTriggerBadgeText(view({ trigger: 'unknown' })), /^(未知|Unknown)$/);
});

test('live schedules sort before finished ones, soonest first', () => {
  const soon = view({ id: 'soon', nextRunAt: '2026-12-12T10:01:00.000Z' });
  const later = view({ id: 'later', nextRunAt: '2026-12-12T11:00:00.000Z' });
  const done = view({ id: 'done', status: 'completed', nextRunAt: null });
  assert.deepEqual(sortSwarmSchedules([done, later, soon]).map(entry => entry.id), ['soon', 'later', 'done']);
  assert.deepEqual(parseSwarmSchedules('nonsense'), [], 'a malformed snapshot never crashes the pane');
});

test('cron validation mirrors the backend rules', () => {
  for (const expression of ['0 9 * * 1-5', '*/15 * * * *', '0 0 1 1 *', '30 8 * * 0,7']) {
    assert.equal(isValidCronExpression(expression), true, expression);
  }
  for (const expression of ['0 9 * *', '60 * * * *', '0 24 * * *', '0 0 32 * *', '0 0 * 13 *', 'a * * * *', '*/0 * * * *', '5-1 * * * *', '']) {
    assert.equal(isValidCronExpression(expression), false, expression);
  }
});

test('the creator refuses drafts the backend would reject', () => {
  assert.deepEqual(validateSwarmScheduleDraft(draft()), []);
  assert.deepEqual(
    validateSwarmScheduleDraft(draft({ prompt: '   ' })).map(issue => issue.field),
    ['prompt'],
  );
  assert.deepEqual(validateSwarmScheduleDraft(draft({ seconds: 4 })).map(issue => issue.field), ['seconds']);
  assert.deepEqual(validateSwarmScheduleDraft(draft({ seconds: 86_401 })).map(issue => issue.field), ['seconds']);
  assert.deepEqual(validateSwarmScheduleDraft(draft({ trigger: 'interval', seconds: 14 })).map(issue => issue.field), ['seconds']);
  assert.deepEqual(validateSwarmScheduleDraft(draft({ trigger: 'interval', seconds: 15 })), []);
  assert.deepEqual(validateSwarmScheduleDraft(draft({ maxRuns: 0 })).map(issue => issue.field), ['maxRuns']);
  assert.deepEqual(validateSwarmScheduleDraft(draft({ maxRuns: 101 })).map(issue => issue.field), ['maxRuns']);
  assert.deepEqual(validateSwarmScheduleDraft(draft({ trigger: 'cron', cron: '0 9 * *' })).map(issue => issue.field), ['cron']);
  assert.deepEqual(validateSwarmScheduleDraft(draft({ targetName: ' ' })).map(issue => issue.field), ['target']);
});

test('a draft compiles into one verbatim swarm_schedule create', () => {
  assert.deepEqual(buildScheduleToolArgs(draft({ seconds: 300, targetName: 'worker-a' })), {
    action: 'create',
    target_name: 'worker-a',
    delay_seconds: 300,
    prompt: 'Check the build and report back',
  });
  assert.deepEqual(
    buildScheduleToolArgs(draft({ trigger: 'interval', seconds: 900, maxRuns: 5, name: ' Nightly ' })),
    {
      action: 'create',
      target_name: 'coordinator',
      name: 'Nightly',
      interval_seconds: 900,
      max_runs: 5,
      prompt: 'Check the build and report back',
    },
  );
  assert.deepEqual(buildScheduleToolArgs(draft({ trigger: 'cron', cron: ' 0   9 * * 1-5 ' })), {
    action: 'create',
    target_name: 'coordinator',
    cron: '0 9 * * 1-5',
    prompt: 'Check the build and report back',
  });

  const directive = buildScheduleCreateDirective(draft({ seconds: 300 }));
  assert.match(directive, /swarm_schedule/);
  assert.match(directive, /<swarm_schedule_args>/);
  const payload = directive.slice(directive.indexOf('<swarm_schedule_args>') + '<swarm_schedule_args>'.length, directive.indexOf('</swarm_schedule_args>')).trim();
  assert.deepEqual(JSON.parse(payload), buildScheduleToolArgs(draft({ seconds: 300 })));

  assert.deepEqual(
    buildScheduleCreateSendParams({ swarmId: 'swarm-1', draft: draft(), idempotencyKey: 'swsch-1' }),
    { swarm_id: 'swarm-1', text: directive, idempotency_key: 'swsch-1' },
  );
});

test('Antigravity-style timer conditions only reach the triggers that accept them', () => {
  assert.deepEqual(
    buildScheduleToolArgs(draft({ trigger: 'delay', seconds: 300, cancelOnMessage: 'any' })),
    {
      action: 'create',
      target_name: 'coordinator',
      prompt: 'Check the build and report back',
      delay_seconds: 300,
      cancel_on_message: 'any',
    },
  );
  assert.deepEqual(
    buildScheduleToolArgs(draft({ trigger: 'delay', seconds: 300, cancelOnMessage: 'worker-a' })),
    {
      action: 'create',
      target_name: 'coordinator',
      prompt: 'Check the build and report back',
      delay_seconds: 300,
      cancel_on_message: 'worker-a',
    },
    'a one-shot timer can be cancelled by one specific member',
  );
  assert.deepEqual(
    buildScheduleToolArgs(draft({ trigger: 'delay', seconds: 300, daemon: true })),
    {
      action: 'create',
      target_name: 'coordinator',
      prompt: 'Check the build and report back',
      delay_seconds: 300,
    },
    'a one-shot timer never becomes a daemon — the backend rejects that combination',
  );
  assert.deepEqual(
    buildScheduleToolArgs(draft({ trigger: 'interval', seconds: 900, daemon: true })),
    {
      action: 'create',
      target_name: 'coordinator',
      prompt: 'Check the build and report back',
      interval_seconds: 900,
      is_daemon: true,
    },
    'a repeating job may stay resident, and never carries early cancellation',
  );
  assert.deepEqual(
    buildScheduleToolArgs(draft({ trigger: 'cron', cron: '0 9 * * 1-5', daemon: true })),
    {
      action: 'create',
      target_name: 'coordinator',
      prompt: 'Check the build and report back',
      cron: '0 9 * * 1-5',
      is_daemon: true,
    },
  );
});

test('the creator exposes the Antigravity-style timer conditions', async () => {
  const pane = await readFile(new URL('../packages/workbench/src/ui-swarm-pane.tsx', import.meta.url), 'utf8');
  assert.match(pane, /cancelOnMessage/, 'the one-shot form offers early cancellation');
  assert.match(pane, /draft\.daemon/, 'the repeating form offers the daemon flag');
  assert.match(pane, /提前收到消息取消/, 'labelled the Antigravity way');
  assert.match(pane, /跨回合持久常驻/);
});

test('wake-up targets list the coordinator first and never a killed member', () => {
  assert.deepEqual(
    scheduleTargetOptions([
      { name: 'coordinator', role: 'coordinator', member_state: 'idle' },
      { name: 'worker-a', role: 'worker', member_state: 'working' },
      { name: 'worker-b', role: 'worker', member_state: 'killed' },
      { name: 'worker-c', role: 'worker', member_state: 'killing' },
    ]).map(option => option.name),
    ['coordinator', 'worker-a'],
  );
  assert.deepEqual(scheduleTargetOptions([]).map(option => option.name), ['coordinator']);
});

test('state updaters never read event.currentTarget', async () => {
  // React clears `currentTarget` as soon as the event dispatch ends, so an updater that reads it
  // throws and unmounts the whole pane the moment a user types into a field.
  const files = ['ui-swarm-pane.tsx', 'ui-center-stage.tsx', 'ui-next-steps.tsx', 'ui-plan.tsx', 'ui-user-questions.tsx'];
  const sources = new Map<string, string>();
  for (const name of files) {
    sources.set(name, await readFile(new URL('../packages/workbench/src/' + name, import.meta.url), 'utf8'));
  }
  const creator = sources.get('ui-swarm-pane.tsx') ?? '';
  assert.ok(
    (creator.match(/setDraft\(\(previous\)\s*=>/g) ?? []).length >= 5,
    'the schedule creator still updates its draft through updater functions',
  );
  for (const [name, source] of sources) {
    for (const match of source.matchAll(/set[A-Z]\w*\(\([^)]*\)\s*=>/g)) {
      let depth = 1;
      let end = match.index + match[0].length;
      while (end < source.length && depth > 0) {
        if (source[end] === '(') depth += 1;
        else if (source[end] === ')') depth -= 1;
        end += 1;
      }
      const call = source.slice(match.index, end);
      assert.equal(
        call.includes('currentTarget'),
        false,
        `${name}: read the event value before the updater — ${call.replace(/\s+/g, ' ').slice(0, 160)}`,
      );
    }
  }
});
