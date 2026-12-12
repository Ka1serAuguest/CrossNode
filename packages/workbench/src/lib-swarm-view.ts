import { getLocale, t } from './lib-i18n.ts';

/**
 * Owner-facing view of a Swarm self-scheduled wake-up (`swarm_schedules`).
 * The snapshot already types `schedules`, but the parser stays tolerant so an older
 * or partially populated snapshot can never crash the Swarm pane.
 */

export type SwarmScheduleTriggerKind = 'delay' | 'interval' | 'cron' | 'unknown';
export type SwarmScheduleStatusKind = 'active' | 'paused' | 'completed' | 'cancelled' | 'unknown';

export interface SwarmScheduleView {
  id: string;
  swarmId: string;
  name: string | null;
  prompt: string;
  targetName: string;
  trigger: SwarmScheduleTriggerKind;
  delaySeconds: number | null;
  intervalSeconds: number | null;
  cron: string | null;
  status: SwarmScheduleStatusKind;
  runCount: number;
  maxRuns: number;
  nextRunAt: string | null;
  lastRunAt: string | null;
  createdBy: string;
  cancelledBy: string | null;
}

type Rec = Record<string, unknown>;
const asRecord = (value: unknown): Rec | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : null;
const trimmed = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;
const finite = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

function parseSchedule(value: unknown): SwarmScheduleView | null {
  const raw = asRecord(value);
  const id = raw ? trimmed(raw.id) : null;
  if (!raw || !id) return null;
  const trigger = trimmed(raw.trigger);
  const status = trimmed(raw.status);
  return {
    id,
    swarmId: trimmed(raw.swarm_id) ?? '',
    name: trimmed(raw.name),
    prompt: typeof raw.prompt === 'string' ? raw.prompt : '',
    targetName: trimmed(raw.target_name) ?? '',
    trigger: trigger === 'delay' || trigger === 'interval' || trigger === 'cron' ? trigger : 'unknown',
    delaySeconds: finite(raw.delay_seconds),
    intervalSeconds: finite(raw.interval_seconds),
    cron: trimmed(raw.cron),
    status:
      status === 'active' || status === 'paused' || status === 'completed' || status === 'cancelled'
        ? status
        : 'unknown',
    runCount: finite(raw.run_count) ?? 0,
    maxRuns: finite(raw.max_runs) ?? 0,
    nextRunAt: trimmed(raw.next_run_at),
    lastRunAt: trimmed(raw.last_run_at),
    createdBy: trimmed(raw.created_by) ?? '',
    cancelledBy: trimmed(raw.cancelled_by),
  };
}

/** Tolerant read of `snapshot.schedules`; a missing or malformed field yields an empty list. */
export function parseSwarmSchedules(value: unknown): SwarmScheduleView[] {
  if (!Array.isArray(value)) return [];
  const parsed: SwarmScheduleView[] = [];
  for (const entry of value) {
    const schedule = parseSchedule(entry);
    if (schedule) parsed.push(schedule);
  }
  return parsed;
}

/** Live first, then by next fire time; finished schedules keep their last order. */
export function sortSwarmSchedules(schedules: readonly SwarmScheduleView[]): SwarmScheduleView[] {
  const rank = (view: SwarmScheduleView) => (view.status === 'active' ? 0 : view.status === 'paused' ? 1 : 2);
  return [...schedules].sort((a, b) => {
    const byRank = rank(a) - rank(b);
    if (byRank) return byRank;
    const left = a.nextRunAt ? Date.parse(a.nextRunAt) : Number.POSITIVE_INFINITY;
    const right = b.nextRunAt ? Date.parse(b.nextRunAt) : Number.POSITIVE_INFINITY;
    return left === right ? a.id.localeCompare(b.id) : left - right;
  });
}

export function formatDurationSeconds(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return t('未设置', 'not set');
  const total = Math.round(seconds);
  if (total < 60) return t('{0} 秒', '{0}s', { 0: total });
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const parts: string[] = [];
  if (days) parts.push(t('{0} 天', '{0}d', { 0: days }));
  if (hours) parts.push(t('{0} 小时', '{0}h', { 0: hours }));
  if (minutes) parts.push(t('{0} 分', '{0}m', { 0: minutes }));
  // Under an hour the leftover seconds still matter ("延迟 1 分 30 秒"); above it they are noise.
  const rest = total % 60;
  if (rest && total < 3600) parts.push(t('{0} 秒', '{0}s', { 0: rest }));
  if (!parts.length) parts.push(t('{0} 秒', '{0}s', { 0: total }));
  return parts.join(' ');
}

/** Readable trigger rule: `cron …`, `每 …` or `延迟 …`. */
export function scheduleTriggerText(view: SwarmScheduleView): string {
  if (view.trigger === 'cron') {
    return view.cron ? `cron ${view.cron}` : t('cron 未设置', 'cron not set');
  }
  if (view.trigger === 'interval') {
    return t('每 {0}', 'every {0}', { 0: formatDurationSeconds(view.intervalSeconds) });
  }
  if (view.trigger === 'delay') {
    return t('延迟 {0}', 'after {0}', { 0: formatDurationSeconds(view.delaySeconds) });
  }
  return t('未知规则', 'Unknown rule');
}

export function scheduleStatusText(view: SwarmScheduleView): string {
  switch (view.status) {
    case 'active':
      return t('生效中', 'Active');
    case 'paused':
      return t('已暂停', 'Paused');
    case 'completed':
      return t('已完成', 'Completed');
    case 'cancelled':
      return t('已取消', 'Cancelled');
    default:
      return t('未知', 'Unknown');
  }
}

/** Only a live schedule can still be cancelled by the owner. */
export function scheduleCanCancel(view: SwarmScheduleView): boolean {
  return view.status === 'active' || view.status === 'paused';
}

export function scheduleRunsText(view: SwarmScheduleView): string {
  return view.maxRuns > 0 ? `${view.runCount} / ${view.maxRuns}` : `${view.runCount} / ∞`;
}

export function formatRelativeMs(deltaMs: number): string {
  const seconds = Math.round(Math.abs(deltaMs) / 1000);
  if (seconds < 5) return t('即将', 'any moment');
  const text = formatDurationSeconds(seconds);
  return deltaMs >= 0 ? t('{0}后', 'in {0}', { 0: text }) : t('{0}前', '{0} ago', { 0: text });
}

export function formatAbsoluteMs(ms: number): string | null {
  if (!Number.isFinite(ms)) return null;
  try {
    return new Date(ms).toLocaleString(getLocale());
  } catch {
    return new Date(ms).toISOString();
  }
}

export interface ScheduleNextRunView {
  relative: string | null;
  absolute: string | null;
  overdue: boolean;
}

/** Next fire time as relative + absolute text; all null when the schedule has no next run. */
export function scheduleNextRunView(view: SwarmScheduleView, nowMs: number): ScheduleNextRunView {
  if (!view.nextRunAt) return { relative: null, absolute: null, overdue: false };
  const ms = Date.parse(view.nextRunAt);
  if (!Number.isFinite(ms)) return { relative: null, absolute: null, overdue: false };
  const delta = ms - nowMs;
  return { relative: formatRelativeMs(delta), absolute: formatAbsoluteMs(ms), overdue: delta < 0 };
}

export interface ScheduleCancelParams {
  swarm_id: string;
  schedule_id: string;
  idempotency_key: string;
}

/** Params for the `swarm.schedule.cancel` owner procedure. */
export function buildScheduleCancelParams(input: {
  swarmId: string;
  scheduleId: string;
  idempotencyKey: string;
}): ScheduleCancelParams {
  return {
    swarm_id: input.swarmId,
    schedule_id: input.scheduleId,
    idempotency_key: input.idempotencyKey,
  };
}
