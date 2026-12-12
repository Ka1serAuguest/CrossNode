import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { fail } from '../../contracts/src/index.ts';
import { canonical, hash } from '../../p0-host/src/hash.ts';

/** Self-scheduled Swarm wake-ups: delayed, periodic or cron, delivered as board directives. */
export type SwarmScheduleStatus = 'active' | 'paused' | 'completed' | 'cancelled';
export type SwarmScheduleTrigger = 'delay' | 'interval' | 'cron';

export interface SwarmScheduleRecord {
  id: string;
  swarm_id: string;
  name: string | null;
  prompt: string;
  target_name: string;
  trigger: SwarmScheduleTrigger;
  delay_seconds: number | null;
  interval_seconds: number | null;
  cron: string | null;
  status: SwarmScheduleStatus;
  run_count: number;
  max_runs: number;
  cancel_on_message: string;
  is_daemon: boolean;
  exact_timing: boolean;
  next_run_at: string | null;
  last_run_at: string | null;
  last_board_seq: number | null;
  created_by: string;
  cancelled_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface SwarmScheduleCreateInput {
  idempotency_key: string;
  name?: string;
  prompt: string;
  target_name: string;
  delay_seconds?: number;
  interval_seconds?: number;
  cron?: string;
  max_runs?: number;
  cancel_on_message?: string;
  is_daemon?: boolean;
  exact_timing?: boolean;
}

export const SWARM_SCHEDULE_MAX_ACTIVE = 20;
export const SWARM_SCHEDULE_DEFAULT_REPEATING_RUNS = 20;

function jitter(exact?: boolean): number {
  return exact ? 0 : Math.floor(Math.random() * 1001);
}

interface CronField {
  values: Set<number>;
  restricted: boolean;
}

const CRON_RANGES: Array<[number, number]> = [
  [0, 59], // minute
  [0, 23], // hour
  [1, 31], // day of month
  [1, 12], // month
  [0, 7], // day of week (0 and 7 are Sunday)
];

function parseCronField(source: string, [min, max]: [number, number], index: number): CronField {
  const values = new Set<number>();
  for (const part of source.split(',')) {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!match) fail('INVALID_REQUEST', `Invalid cron field "${source}".`);
    const [, range, stepText] = match;
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) fail('INVALID_REQUEST', `Invalid cron step in "${source}".`);
    let start = min;
    let end = max;
    if (range !== '*') {
      const [a, b] = range.split('-').map(Number);
      start = a;
      end = b === undefined ? (stepText === undefined ? a : max) : b;
    }
    if (start < min || end > max || start > end)
      fail('INVALID_REQUEST', `Cron field "${source}" is outside ${min}-${max}.`);
    for (let value = start; value <= end; value += step) values.add(index === 4 && value === 7 ? 0 : value);
  }
  return { values, restricted: source !== '*' };
}

export interface ParsedCron {
  minute: CronField;
  hour: CronField;
  dayOfMonth: CronField;
  month: CronField;
  dayOfWeek: CronField;
}

/** Standard 5-field cron (minute hour day-of-month month day-of-week), local time. */
export function parseCron(expression: string): ParsedCron {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5)
    fail('INVALID_REQUEST', 'cron must have 5 fields: minute hour day-of-month month day-of-week.');
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields.map((field, index) =>
    parseCronField(field, CRON_RANGES[index]!, index),
  );
  return { minute: minute!, hour: hour!, dayOfMonth: dayOfMonth!, month: month!, dayOfWeek: dayOfWeek! };
}

function cronDayMatches(cron: ParsedCron, date: Date): boolean {
  const dom = cron.dayOfMonth.values.has(date.getDate());
  const dow = cron.dayOfWeek.values.has(date.getDay());
  // Vixie cron: when both day fields are restricted, either one matching is enough.
  if (cron.dayOfMonth.restricted && cron.dayOfWeek.restricted) return dom || dow;
  if (cron.dayOfMonth.restricted) return dom;
  if (cron.dayOfWeek.restricted) return dow;
  return true;
}

/** First cron time strictly after `after` (minute resolution), or null within ~5 years. */
export function nextCronRun(expression: string | ParsedCron, after: Date): Date | null {
  const cron = typeof expression === 'string' ? parseCron(expression) : expression;
  const cursor = new Date(after.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);
  const limit = after.getTime() + 5 * 366 * 24 * 60 * 60 * 1000;
  while (cursor.getTime() <= limit) {
    const beforeMs = cursor.getTime();
    if (!cron.month.values.has(cursor.getMonth() + 1)) {
      cursor.setMonth(cursor.getMonth() + 1, 1);
      cursor.setHours(0, 0, 0, 0);
      if (cursor.getTime() <= beforeMs) cursor.setTime(beforeMs + 60_000);
      continue;
    }
    if (!cronDayMatches(cron, cursor)) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
      if (cursor.getTime() <= beforeMs) cursor.setTime(beforeMs + 60_000);
      continue;
    }
    if (!cron.hour.values.has(cursor.getHours())) {
      cursor.setHours(cursor.getHours() + 1, 0, 0, 0);
      if (cursor.getTime() <= beforeMs) cursor.setTime(beforeMs + 60_000);
      continue;
    }
    if (!cron.minute.values.has(cursor.getMinutes())) {
      cursor.setMinutes(cursor.getMinutes() + 1, 0, 0);
      if (cursor.getTime() <= beforeMs) cursor.setTime(beforeMs + 60_000);
      continue;
    }
    return cursor;
  }
  return null;
}

/** First cron run timestamp (ms) strictly after `afterMs`, or null within ~5 years. */
export function computeNextCronTime(expr: string, afterMs: number): number | null {
  return nextCronRun(expr, new Date(afterMs))?.getTime() ?? null;
}

function triggerOf(input: SwarmScheduleCreateInput): SwarmScheduleTrigger {
  const triggers = [
    input.delay_seconds !== undefined ? 'delay' : null,
    input.interval_seconds !== undefined ? 'interval' : null,
    input.cron !== undefined ? 'cron' : null,
  ].filter((value): value is SwarmScheduleTrigger => value !== null);
  if (triggers.length !== 1)
    fail('INVALID_REQUEST', 'Pass exactly one of delay_seconds, interval_seconds or cron.');
  return triggers[0]!;
}

export class SwarmScheduleStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS swarm_schedules (
        id TEXT PRIMARY KEY,
        swarm_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        name TEXT,
        prompt TEXT NOT NULL,
        target_name TEXT NOT NULL,
        trigger TEXT NOT NULL,
        delay_seconds INTEGER,
        interval_seconds INTEGER,
        cron TEXT,
        status TEXT NOT NULL,
        run_count INTEGER NOT NULL DEFAULT 0,
        max_runs INTEGER NOT NULL,
        next_run_at TEXT,
        last_run_at TEXT,
        last_board_seq INTEGER,
        created_by TEXT NOT NULL,
        cancelled_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(swarm_id, created_by, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS swarm_schedules_due ON swarm_schedules(status, next_run_at);`);
    const columns = new Set(db.prepare('PRAGMA table_info(swarm_schedules)').all().map(row => row.name));
    for (const [name, spec] of Object.entries({
      cancel_on_message: "TEXT NOT NULL DEFAULT 'never'",
      exact_timing: 'INTEGER NOT NULL DEFAULT 0',
      is_daemon: 'INTEGER NOT NULL DEFAULT 0',
      owner_paused: 'INTEGER NOT NULL DEFAULT 0',
    })) {
      if (!columns.has(name)) db.exec(`ALTER TABLE swarm_schedules ADD COLUMN ${name} ${spec}`);
    }
  }

  private map(row: Record<string, unknown>): SwarmScheduleRecord {
    const int = (value: unknown) => (value === null || value === undefined ? null : Number(value));
    const str = (value: unknown) => (value === null || value === undefined ? null : String(value));
    return {
      id: String(row.id),
      swarm_id: String(row.swarm_id),
      name: str(row.name),
      prompt: String(row.prompt),
      target_name: String(row.target_name),
      trigger: String(row.trigger) as SwarmScheduleTrigger,
      delay_seconds: int(row.delay_seconds),
      interval_seconds: int(row.interval_seconds),
      cron: str(row.cron),
      status: String(row.status) as SwarmScheduleStatus,
      run_count: Number(row.run_count),
      max_runs: Number(row.max_runs),
      cancel_on_message: String(row.cancel_on_message),
      exact_timing: !!row.exact_timing,
      is_daemon: !!row.is_daemon,
      next_run_at: str(row.next_run_at),
      last_run_at: str(row.last_run_at),
      last_board_seq: int(row.last_board_seq),
      created_by: String(row.created_by),
      cancelled_by: str(row.cancelled_by),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  create(
    swarmId: string,
    createdBy: string,
    input: SwarmScheduleCreateInput,
    now: number,
  ): { schedule: SwarmScheduleRecord; replayed: boolean } {
    const trigger = triggerOf(input);
    const requestHash = hash(canonical({ swarm_id: swarmId, created_by: createdBy, ...input }));
    const existing = this.db
      .prepare('SELECT * FROM swarm_schedules WHERE swarm_id = ? AND created_by = ? AND idempotency_key = ?')
      .get(swarmId, createdBy, input.idempotency_key);
    if (existing) {
      if (existing.request_hash !== requestHash)
        fail('IDEMPOTENCY_CONFLICT', `Idempotency key "${input.idempotency_key}" was already used for another schedule.`);
      return { schedule: this.map(existing), replayed: true };
    }
    const active = Number(
      this.db
        .prepare("SELECT COUNT(*) n FROM swarm_schedules WHERE swarm_id = ? AND status IN ('active','paused')")
        .get(swarmId)!.n,
    );
    if (active >= SWARM_SCHEDULE_MAX_ACTIVE)
      fail('BUSY', `This Swarm already has ${SWARM_SCHEDULE_MAX_ACTIVE} active schedules; cancel one first.`);
    const first =
      trigger === 'delay'
        ? now + input.delay_seconds! * 1000
        : trigger === 'interval'
          ? now + input.interval_seconds! * 1000
          : nextCronRun(input.cron!, new Date(now))?.getTime();
    if (first === undefined) fail('INVALID_REQUEST', 'This cron expression never fires.');
    const maxRuns = trigger === 'delay' ? 1 : input.max_runs ??
      (input.is_daemon ? Number.MAX_SAFE_INTEGER : SWARM_SCHEDULE_DEFAULT_REPEATING_RUNS);
    const id = 'sched_' + randomUUID().replaceAll('-', '').slice(0, 16);
    const at = new Date(now).toISOString();
    this.db
      .prepare(
        `INSERT INTO swarm_schedules(id, swarm_id, idempotency_key, request_hash, name, prompt, target_name, trigger,
          delay_seconds, interval_seconds, cron, status, run_count, max_runs, next_run_at, created_by, created_at, updated_at,
          cancel_on_message, exact_timing, is_daemon)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,'active',0,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id, swarmId, input.idempotency_key, requestHash, input.name ?? null, input.prompt, input.target_name, trigger,
        input.delay_seconds ?? null, input.interval_seconds ?? null, input.cron?.trim() ?? null, maxRuns,
        new Date(first + (trigger === 'delay' ? 0 : jitter(input.exact_timing))).toISOString(), createdBy, at, at,
        input.cancel_on_message ?? 'never', Number(!!input.exact_timing), Number(!!input.is_daemon),
      );
    return { schedule: this.get(swarmId, id), replayed: false };
  }

  get(swarmId: string, scheduleId: string): SwarmScheduleRecord {
    const row = this.db.prepare('SELECT * FROM swarm_schedules WHERE swarm_id = ? AND id = ?').get(swarmId, scheduleId);
    if (!row) fail('NOT_FOUND', `Schedule "${scheduleId}" not found in this Swarm.`);
    return this.map(row);
  }

  list(swarmId: string, options: { include_inactive?: boolean } = {}): SwarmScheduleRecord[] {
    const rows = options.include_inactive
      ? this.db
          .prepare(
            `SELECT * FROM swarm_schedules
             WHERE swarm_id = ?
             ORDER BY
               CASE WHEN status IN ('active','paused') THEN 0 ELSE 1 END ASC,
               CASE WHEN status IN ('active','paused') THEN next_run_at ELSE NULL END ASC,
               updated_at DESC,
               rowid DESC
             LIMIT 100`,
          )
          .all(swarmId)
      : this.db
          .prepare(
            "SELECT * FROM swarm_schedules WHERE swarm_id = ? AND status IN ('active','paused') ORDER BY next_run_at ASC, rowid ASC",
          )
          .all(swarmId);
    return rows.map((row) => this.map(row));
  }

  /** Earliest `next_run_at` timestamp (ms) across all active schedules, for precise timer arming. */
  nextDueAtMs(): number | null {
    const row = this.db
      .prepare(
        "SELECT MIN(next_run_at) AS next_run_at FROM swarm_schedules WHERE status = 'active' AND next_run_at IS NOT NULL",
      )
      .get() as { next_run_at?: unknown } | undefined;
    if (typeof row?.next_run_at !== 'string') return null;
    const ms = Date.parse(row.next_run_at);
    return Number.isFinite(ms) ? ms : null;
  }

  /** Idempotent: cancelling a finished schedule returns it unchanged. */
  cancel(swarmId: string, scheduleId: string, by: string, now: number): SwarmScheduleRecord {
    const current = this.get(swarmId, scheduleId);
    if (current.status === 'active' || current.status === 'paused') {
      this.db
        .prepare(
          "UPDATE swarm_schedules SET status = 'cancelled', cancelled_by = ?, next_run_at = NULL, updated_at = ? WHERE id = ?",
        )
        .run(by, new Date(now).toISOString(), scheduleId);
    }
    return this.get(swarmId, scheduleId);
  }

  setOwnerPaused(swarmId: string, id: string, paused: boolean, now: number): SwarmScheduleRecord {
    const result = this.db.prepare(`UPDATE swarm_schedules SET owner_paused = ?, status = ?, updated_at = ?
      WHERE swarm_id = ? AND id = ? AND status IN ('active','paused')`)
      .run(Number(paused), paused ? 'paused' : 'active', new Date(now).toISOString(), swarmId, id);
    if (!result.changes) fail('INVALID_REQUEST', 'Cannot change a finished schedule.');
    return this.get(swarmId, id);
  }

  // Called in the board insert transaction, after idempotency checks.
  onMessage(swarmId: string, sender: string | null, at: string): void {
    this.db.prepare(`UPDATE swarm_schedules SET status = 'cancelled', cancelled_by = ?, next_run_at = NULL, updated_at = ?
      WHERE swarm_id = ? AND trigger = 'delay' AND status IN ('active','paused')
      AND cancel_on_message != 'never' AND (cancel_on_message = 'any' OR cancel_on_message = ?)`)
      .run(sender ?? 'owner', at, swarmId, sender);
  }

  hasPendingRun(swarmId: string, target: string, delivered: number): boolean {
    return !!this.db.prepare(`SELECT 1 FROM swarm_schedules WHERE swarm_id = ? AND target_name = ?
      AND last_board_seq > ? LIMIT 1`).get(swarmId, target, delivered);
  }

  /** Active schedules due at `now`, oldest first. */
  due(now: number, limit = 50): SwarmScheduleRecord[] {
    return this.db
      .prepare(
        "SELECT * FROM swarm_schedules WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC, rowid ASC LIMIT ?",
      )
      .all(new Date(now).toISOString(), limit)
      .map((row) => this.map(row));
  }

  pausedSwarmIds(): string[] {
    return this.db
      .prepare("SELECT DISTINCT swarm_id FROM swarm_schedules WHERE status = 'paused' AND owner_paused = 0")
      .all()
      .map((row) => String(row.swarm_id));
  }

  /** Records one delivered run and computes the next one (missed runs collapse into one). */
  recordRun(scheduleId: string, now: number, boardSeq: number | null): SwarmScheduleRecord {
    const row = this.db.prepare('SELECT * FROM swarm_schedules WHERE id = ?').get(scheduleId);
    if (!row) fail('NOT_FOUND', 'Schedule not found.');
    const current = this.map(row);
    const runCount = current.run_count + 1;
    let next: number | null = null;
    if (runCount < current.max_runs) {
      if (current.trigger === 'interval') {
        // Keep the original cadence. Coalesce missed ticks without accumulating jitter.
        const period = current.interval_seconds! * 1000;
        const start = Date.parse(current.created_at);
        next = start + (Math.floor((now - start) / period) + 1) * period;
      }
      else if (current.trigger === 'cron') next = nextCronRun(current.cron!, new Date(now))?.getTime() ?? null;
    }
    const at = new Date(now).toISOString();
    this.db
      .prepare(
        `UPDATE swarm_schedules SET run_count = ?, last_run_at = ?, last_board_seq = ?, next_run_at = ?,
          status = ?, updated_at = ? WHERE id = ?`,
      )
      .run(runCount, at, boardSeq, next === null ? null : new Date(next + jitter(current.exact_timing)).toISOString(),
        next === null ? 'completed' : 'active', at, scheduleId);
    return this.get(current.swarm_id, scheduleId);
  }

  /** Swarm paused / needs attention: keep schedules, stop firing. */
  pauseSwarm(swarmId: string, now: number): void {
    this.db
      .prepare("UPDATE swarm_schedules SET status = 'paused', updated_at = ? WHERE swarm_id = ? AND status = 'active'")
      .run(new Date(now).toISOString(), swarmId);
  }

  /** Swarm active again: paused schedules resume; an overdue one fires once on the next tick. */
  resumeSwarm(swarmId: string, now: number): void {
    this.db
      .prepare("UPDATE swarm_schedules SET status = 'active', updated_at = ? WHERE swarm_id = ? AND status = 'paused' AND owner_paused = 0")
      .run(new Date(now).toISOString(), swarmId);
  }

  /** Swarm closed or target removed: schedules stop for good. */
  deactivate(swarmId: string, by: string, now: number, targetName?: string): number {
    const at = new Date(now).toISOString();
    const result = targetName
      ? this.db
          .prepare(
            "UPDATE swarm_schedules SET status = 'cancelled', cancelled_by = ?, next_run_at = NULL, updated_at = ? WHERE swarm_id = ? AND target_name = ? AND status IN ('active','paused')",
          )
          .run(by, at, swarmId, targetName)
      : this.db
          .prepare(
            "UPDATE swarm_schedules SET status = 'cancelled', cancelled_by = ?, next_run_at = NULL, updated_at = ? WHERE swarm_id = ? AND status IN ('active','paused')",
          )
          .run(by, at, swarmId);
    return Number(result.changes);
  }
}
