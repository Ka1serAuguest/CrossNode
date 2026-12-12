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

/**
 * Bounds mirror `packages/contracts/src/swarm-tools.ts` and `packages/swarm/src/schedules.ts`.
 */
export const SCHEDULE_DELAY_MIN_SECONDS = 5;
export const SCHEDULE_DELAY_MAX_SECONDS = 86_400;
export const SCHEDULE_INTERVAL_MIN_SECONDS = 15;
export const SCHEDULE_INTERVAL_MAX_SECONDS = 86_400;
export const SCHEDULE_MAX_RUNS = 100;
export const SCHEDULE_MAX_ACTIVE = 20;
export const SCHEDULE_NAME_MAX_CHARS = 80;
export const SCHEDULE_PROMPT_MAX_CHARS = 4000;
/** The Swarm protocol's fixed coordinator member name. */
export const SCHEDULE_COORDINATOR_NAME = 'coordinator';

export type SwarmScheduleDraftTrigger = 'delay' | 'interval' | 'cron';

export interface SwarmScheduleDraft {
  trigger: SwarmScheduleDraftTrigger;
  /** Seconds for `delay` / `interval`; unused for `cron`. */
  seconds: number;
  cron: string;
  targetName: string;
  prompt: string;
  name: string;
  /** `null` keeps the backend default (one run for a delay, 20 for repeating triggers). */
  maxRuns: number | null;
  cancelOnMessage?: string;
  exactTiming?: boolean;
  daemon?: boolean;
}

export const emptySwarmScheduleDraft = (targetName = SCHEDULE_COORDINATOR_NAME): SwarmScheduleDraft => ({
  trigger: 'delay',
  seconds: 300,
  cron: '0 9 * * 1-5',
  targetName,
  prompt: '',
  name: '',
  maxRuns: null,
});

const CRON_FIELD_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0, 59], // minute
  [0, 23], // hour
  [1, 31], // day of month
  [1, 12], // month
  [0, 7], // day of week (0 and 7 are Sunday)
];

function cronFieldValid(source: string, [min, max]: readonly [number, number]): boolean {
  for (const part of source.split(',')) {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!match) return false;
    const [, range, stepText] = match;
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) return false;
    let start = min;
    let end = max;
    if (range !== '*') {
      const bounds = range!.split('-').map(Number);
      start = bounds[0]!;
      end = bounds[1] === undefined ? (stepText === undefined ? bounds[0]! : max) : bounds[1]!;
    }
    if (start < min || end > max || start > end) return false;
  }
  return true;
}

/** Standard 5-field cron (minute hour day-of-month month day-of-week), same rules as the backend. */
export function isValidCronExpression(expression: string): boolean {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  return fields.every((field, index) => cronFieldValid(field, CRON_FIELD_RANGES[index]!));
}

export type SwarmScheduleDraftField = 'seconds' | 'cron' | 'target' | 'prompt' | 'name' | 'maxRuns';

export interface SwarmScheduleDraftIssue {
  field: SwarmScheduleDraftField;
  message: string;
}

/** Every problem with a draft, in field order; an empty list means the directive can be sent. */
export function validateSwarmScheduleDraft(draft: SwarmScheduleDraft): SwarmScheduleDraftIssue[] {
  const issues: SwarmScheduleDraftIssue[] = [];
  if (draft.trigger === 'cron') {
    if (!isValidCronExpression(draft.cron)) {
      issues.push({
        field: 'cron',
        message: t('cron 需为 5 段：分 时 日 月 周，例如 0 9 * * 1-5', 'cron needs 5 fields: minute hour day month weekday, e.g. 0 9 * * 1-5'),
      });
    }
  } else {
    const min = draft.trigger === 'delay' ? SCHEDULE_DELAY_MIN_SECONDS : SCHEDULE_INTERVAL_MIN_SECONDS;
    const max = draft.trigger === 'delay' ? SCHEDULE_DELAY_MAX_SECONDS : SCHEDULE_INTERVAL_MAX_SECONDS;
    if (!Number.isInteger(draft.seconds) || draft.seconds < min || draft.seconds > max) {
      issues.push({
        field: 'seconds',
        message: t(`秒数需为 ${min}–${max} 的整数`, `Seconds must be a whole number between ${min} and ${max}`),
      });
    }
  }
  if (!draft.targetName.trim()) {
    issues.push({ field: 'target', message: t('请选择唤醒目标', 'Pick a wake-up target') });
  }
  const prompt = draft.prompt.trim();
  if (!prompt) {
    issues.push({ field: 'prompt', message: t('请填写到点后要执行的提示词', 'Write the prompt to run on wake-up') });
  } else if (prompt.length > SCHEDULE_PROMPT_MAX_CHARS) {
    issues.push({
      field: 'prompt',
      message: t(`提示词最长 ${SCHEDULE_PROMPT_MAX_CHARS} 字符`, `Prompt is at most ${SCHEDULE_PROMPT_MAX_CHARS} characters`),
    });
  }
  if (draft.name.trim().length > SCHEDULE_NAME_MAX_CHARS) {
    issues.push({
      field: 'name',
      message: t(`名称最长 ${SCHEDULE_NAME_MAX_CHARS} 字符`, `Name is at most ${SCHEDULE_NAME_MAX_CHARS} characters`),
    });
  }
  if (
    draft.maxRuns !== null &&
    (!Number.isInteger(draft.maxRuns) || draft.maxRuns < 1 || draft.maxRuns > SCHEDULE_MAX_RUNS)
  ) {
    issues.push({
      field: 'maxRuns',
      message: t(`最多运行次数需为 1–${SCHEDULE_MAX_RUNS} 的整数`, `Max runs must be a whole number between 1 and ${SCHEDULE_MAX_RUNS}`),
    });
  }
  return issues;
}

/** The `swarm_schedule` tool arguments a draft maps to (without the tool's own idempotency key). */
export function buildScheduleToolArgs(draft: SwarmScheduleDraft) {
  return {
    action: 'create' as const,
    target_name: draft.targetName.trim(),
    prompt: draft.prompt.trim(),
    ...(draft.name.trim() ? { name: draft.name.trim() } : {}),
    ...(draft.trigger === 'delay'
      ? { delay_seconds: draft.seconds, ...(draft.cancelOnMessage ? { cancel_on_message: draft.cancelOnMessage } : {}) }
      : {
          ...(draft.trigger === 'cron' ? { cron: draft.cron.trim().replace(/\s+/g, ' ') } : { interval_seconds: draft.seconds }),
          ...(draft.maxRuns !== null ? { max_runs: draft.maxRuns } : {}),
          ...(draft.exactTiming ? { exact_timing: true } : {}),
          ...(draft.daemon ? { is_daemon: true } : {}),
        }),
  };
}

export function buildScheduleCreateParams(input: { swarmId: string; draft: SwarmScheduleDraft; idempotencyKey: string }) {
  const { action: _action, ...args } = buildScheduleToolArgs(input.draft);
  return { ...args, swarm_id: input.swarmId, idempotency_key: input.idempotencyKey };
}

/** A directive the coordinator can execute verbatim: one `swarm_schedule` create, nothing else. */
export function buildScheduleCreateDirective(draft: SwarmScheduleDraft): string {
  return [
    '[Owner directive · scheduled wake-up]',
    'Create exactly ONE Crossnode Swarm scheduled wake-up with the `swarm_schedule` tool, using the arguments below verbatim. Do not change them, do not spawn workers, and do not start any other work for this request.',
    '<swarm_schedule_args>',
    JSON.stringify(buildScheduleToolArgs(draft)),
    '</swarm_schedule_args>',
    'When the tool returns, reply with one short line naming the schedule id and its next run time.',
  ].join('\n');
}

export interface ScheduleCreateSendParams {
  swarm_id: string;
  text: string;
  idempotency_key: string;
}

/** Params for `swarm.send`: the directive reaches `@coordinator`, which owns schedule creation. */
export function buildScheduleCreateSendParams(input: {
  swarmId: string;
  draft: SwarmScheduleDraft;
  idempotencyKey: string;
}): ScheduleCreateSendParams {
  return {
    swarm_id: input.swarmId,
    text: buildScheduleCreateDirective(input.draft),
    idempotency_key: input.idempotencyKey,
  };
}

export interface SwarmScheduleTargetOption {
  name: string;
  label: string;
}

/** Coordinator first, then live members; a killed member can never be woken. */
export function scheduleTargetOptions(
  members: ReadonlyArray<{ name: string; role?: string; member_state?: string }>,
): SwarmScheduleTargetOption[] {
  const options: SwarmScheduleTargetOption[] = [];
  const push = (name: string) => {
    if (name && !options.some((option) => option.name === name)) options.push({ name, label: '@' + name });
  };
  push(SCHEDULE_COORDINATOR_NAME);
  for (const member of members) {
    if (member.member_state === 'killed' || member.member_state === 'killing') continue;
    push(member.name);
  }
  return options;
}

export function scheduleTriggerBadgeText(view: SwarmScheduleView): string {
  if (view.trigger === 'cron') return 'Cron';
  if (view.trigger === 'interval') return t('周期', 'Interval');
  if (view.trigger === 'delay') return t('倒计时', 'Countdown');
  return t('未知', 'Unknown');
}

const pad2 = (value: number) => String(value).padStart(2, '0');

/** Ticking countdown to the next fire: `1 天 02:03:04`, `05:09`, or `即将触发` once it is due. */
export function scheduleCountdownText(view: SwarmScheduleView, nowMs: number): string | null {
  if (!view.nextRunAt) return null;
  const ms = Date.parse(view.nextRunAt);
  if (!Number.isFinite(ms)) return null;
  const delta = ms - nowMs;
  if (delta <= 0) return t('即将触发', 'Due now');
  const total = Math.floor(delta / 1000);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const clock = `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;
  if (days) return t(`${days} 天 ${clock}`, `${days}d ${clock}`);
  if (hours) return clock;
  return `${pad2(minutes)}:${pad2(seconds)}`;
}

export function parseScheduleCommand(argument: string) {
  const cron = /^cron\s+((?:\S+\s+){4}\S+)\s+([\s\S]+)$/i.exec(argument.trim());
  if (cron) return isValidCronExpression(cron[1]) ? { cron: cron[1], prompt: cron[2] } : null;
  const timed = /^(every\s+)?(\d+)([smh]?)\s+([\s\S]+)$/i.exec(argument.trim());
  if (!timed) return null;
  const unit = timed[3].toLowerCase();
  const seconds = Number(timed[2]) * (unit === 'h' ? 3600 : unit === 'm' ? 60 : 1);
  if (seconds < (timed[1] ? 15 : 5) || seconds > 86400) return null;
  return { prompt: timed[4], ...(timed[1] ? { interval_seconds: seconds } : { delay_seconds: seconds }) };
}
