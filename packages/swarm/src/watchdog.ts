import { canonical, hash } from '../../p0-host/src/hash.ts';
import { SWARM_COORDINATOR_NAME } from './contracts.ts';
import type {
  SwarmMemberRecord,
  SwarmRecord,
  SwarmWatchdogState,
} from './contracts.ts';

// ---------------------------------------------------------------------------
// 1. 0-Token Deterministic Host Watchdog
// ---------------------------------------------------------------------------

export const SWARM_WATCHDOG_DEFAULT_INTERVAL_MS = 15_000;
export const SWARM_QUIESCENT_STALL_THRESHOLD_MS = 15_000;
export const SWARM_SILENT_WORKING_SOFT_MS = 180_000;
export const SWARM_SILENT_WORKING_HARD_MS = 360_000;
export const SWARM_QUEUE_STARVATION_THRESHOLD_MS = 120_000;

export const TERMINAL_WORKSTREAM_STATUSES: ReadonlySet<string> = new Set<string>([
  'verified',
  'completed',
  'landed',
  'cancelled',
]);
const ACTIVE_BUSY_MEMBER_STATES = new Set<string>(['working', 'queued', 'spawning']);

export function isTerminalWorkstreamStatus(status: string): boolean {
  return TERMINAL_WORKSTREAM_STATUSES.has(status);
}

export function areAllWorkstreamsTerminal(workstreams: readonly { status: string }[]): boolean {
  return (
    workstreams.length > 0 &&
    workstreams.every((workstream) => TERMINAL_WORKSTREAM_STATUSES.has(workstream.status))
  );
}

export interface SwarmWatchdogThresholds {
  quiescent_stall_ms?: number;
  silent_working_soft_ms?: number;
  silent_working_hard_ms?: number;
  queue_starvation_ms?: number;
}

export interface SwarmWatchdogSchedulerBlocker {
  owner_kind: string;
  owner_id: string;
  checkout_id?: string | null;
  lease_state?: string | null;
  drain_reason?: string | null;
  since?: string | null;
}

export interface SwarmWatchdogSchedulerInfo {
  state: 'queued' | 'admitted' | 'none';
  reason?: string | null;
  constraint_source?: string | null;
  blocked_by?: SwarmWatchdogSchedulerBlocker | null;
  queued_since_ms?: number | null;
}

export interface SwarmWatchdogMemberProbe {
  member: SwarmMemberRecord;
  last_activity_ms: number;
  running_commands_count: number;
  scheduler?: SwarmWatchdogSchedulerInfo;
  local_process_alive?: boolean | null;
  activity_phase?: string | null;
  activity_source?: string | null;
  waiting_for?: 'tool' | 'command' | 'user' | null;
}

export interface SwarmWatchdogTickInput {
  swarm: SwarmRecord;
  members: SwarmWatchdogMemberProbe[];
  watchdog_state: SwarmWatchdogState | null;
  last_board_activity_ms: number | null;
  now_ms: number;
  has_active_schedules?: boolean;
  thresholds?: SwarmWatchdogThresholds;
}

export interface SwarmWatchdogNudgeQuiescentStallAction {
  kind: 'nudge_quiescent_stall';
  target_member: string;
  fingerprint: string;
  idle_ms: number;
  unfinished_workstream_ids: string[];
  body: string;
  /** When true (default), SwarmService delivers an internal silent wake instead of posting a user directive on the Board. */
  silent?: boolean;
}

export interface SwarmWatchdogMarkStallUnresolvedAction {
  kind: 'mark_stall_unresolved';
  fingerprint: string;
  attention_reason: 'STALL_UNRESOLVED';
  idle_ms: number;
  body: string;
}

export interface SwarmWatchdogReportSilentHangAction {
  kind: 'report_silent_hang';
  member_name: string;
  target_member: string;
  severity: 'soft' | 'hard';
  silent_ms: number;
  dead_local_process: boolean;
  fingerprint: string;
  body: string;
}

export interface SwarmWatchdogReportQueueStarvationAction {
  kind: 'report_queue_starvation';
  member_name: string;
  target_member: string;
  session_id: string | null;
  queued_ms: number;
  constraint_source: string | null;
  blocked_by: SwarmWatchdogSchedulerInfo['blocked_by'];
  fingerprint: string;
  body: string;
}

export type SwarmWatchdogAction =
  | SwarmWatchdogNudgeQuiescentStallAction
  | SwarmWatchdogMarkStallUnresolvedAction
  | SwarmWatchdogReportSilentHangAction
  | SwarmWatchdogReportQueueStarvationAction;

export interface SwarmWatchdogNextState {
  last_stall_fingerprint: string | null;
  last_nudge_at: string | null;
  unresolved_stall: boolean;
}

export interface SwarmWatchdogTickResult {
  swarm_id: string;
  healthy: boolean;
  healthy_reasons: string[];
  actions: SwarmWatchdogAction[];
  next_watchdog_state: SwarmWatchdogNextState | null;
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sha256Canonical(payload: unknown): string {
  return hash(canonical(payload));
}

function normalizeThreshold(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return value;
}

function normalizeTimestampMs(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return value;
}

function parseTimestampMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function formatSeconds(ms: number): string {
  return `${Math.round(Math.max(0, ms) / 1000)}s`;
}

function formatQueueStarvationBody(
  memberName: string,
  queuedMs: number,
  constraintSource: string | null,
  blockedBy: SwarmWatchdogSchedulerBlocker | null,
  reason: string | null,
): string {
  const details: string[] = [
    `constraint_source=${constraintSource ?? 'unknown'}`,
  ];
  if (blockedBy) {
    const holderParts = [`${blockedBy.owner_kind}:${blockedBy.owner_id}`];
    if (blockedBy.checkout_id) holderParts.push(`checkout=${blockedBy.checkout_id}`);
    if (blockedBy.lease_state) holderParts.push(`lease=${blockedBy.lease_state}`);
    if (blockedBy.drain_reason) holderParts.push(`drain=${blockedBy.drain_reason}`);
    if (blockedBy.since) holderParts.push(`since=${blockedBy.since}`);
    details.push(`blocked_by=[${holderParts.join(', ')}]`);
  } else {
    details.push('blocked_by=none');
  }
  if (reason) {
    details.push(`reason=${reason}`);
  }
  return (
    `Host watchdog detected QUEUE_STARVATION for @${memberName} ` +
    `(queued ${formatSeconds(queuedMs)}; ${details.join('; ')}). ` +
    `Coordinator should inspect scheduler contention or re-prioritize.`
  );
}

function formatSilentHangBody(
  memberName: string,
  severity: 'soft' | 'hard',
  silentMs: number,
  deadLocalProcess: boolean,
  waiting: boolean,
): string {
  const processNote = deadLocalProcess
    ? 'local OS process probe reports process is dead'
    : waiting ? 'still waiting for a tool or command without observable progress'
      : 'no running host commands and no streaming activity';
  return (
    `Host watchdog detected SILENT_WORKING_HANG (${severity}) for @${memberName} ` +
    `(silent ${formatSeconds(silentMs)}; ${processNote}). ` +
    `Coordinator should inspect member health before taking corrective action.`
  );
}

/**
 * Compute a deterministic SHA-256 fingerprint for a global quiescent stall state
 * based on `board_head_seq`, unfinished workstreams, and active member states.
 */
export function computeSwarmStallFingerprint(
  swarm: SwarmRecord,
  members: readonly SwarmMemberRecord[],
): string {
  const unfinished = swarm.overview.workstreams
    .filter((w) => !TERMINAL_WORKSTREAM_STATUSES.has(w.status))
    .map((w) => [w.id, w.status, w.owner ?? null] as const)
    .sort((a, b) => compareAscii(a[0], b[0]));

  const sortedMembers = members
    .filter((m) => m.member_state !== 'killed')
    .slice()
    .sort((a, b) => compareAscii(a.name, b.name))
    .map((m) => [m.name, m.member_state === 'queued' ? 'waiting' : m.member_state] as const);

  return sha256Canonical({
    kind: 'GLOBAL_QUIESCENT_STALL',
    board_head_seq: swarm.board_head_seq,
    workstreams: unfinished,
    members: sortedMembers,
  });
}

/**
 * Pure, deterministic, zero-LLM-token host watchdog evaluator.
 * Excludes all healthy states first, then evaluates QUEUE_STARVATION,
 * SILENT_WORKING_HANG, and GLOBAL_QUIESCENT_STALL with fingerprint deduplication.
 */
export function evaluateSwarmWatchdogTick(
  input: SwarmWatchdogTickInput,
): SwarmWatchdogTickResult {
  const { swarm, watchdog_state: watchdogState, now_ms: nowMs } = input;

  if (swarm.status !== 'active') {
    return {
      swarm_id: swarm.id,
      healthy: true,
      healthy_reasons: ['swarm_not_active'],
      actions: [],
      next_watchdog_state: null,
    };
  }

  const quiescentStallMs = normalizeThreshold(
    input.thresholds?.quiescent_stall_ms,
    SWARM_QUIESCENT_STALL_THRESHOLD_MS,
  );
  const silentSoftMs = normalizeThreshold(
    input.thresholds?.silent_working_soft_ms,
    SWARM_SILENT_WORKING_SOFT_MS,
  );
  const silentHardMs = Math.max(
    silentSoftMs,
    normalizeThreshold(
      input.thresholds?.silent_working_hard_ms,
      SWARM_SILENT_WORKING_HARD_MS,
    ),
  );
  const queueStarvationMs = normalizeThreshold(
    input.thresholds?.queue_starvation_ms,
    SWARM_QUEUE_STARVATION_THRESHOLD_MS,
  );

  const activeProbes = input.members
    .filter((probe) => probe.member.member_state !== 'killed')
    .slice()
    .sort((a, b) => compareAscii(a.member.name, b.member.name));

  const coordinatorProbe = activeProbes.find(
    (probe) => probe.member.name === SWARM_COORDINATOR_NAME,
  );
  if (coordinatorProbe?.member.member_state === 'waiting_for_user') {
    const clearStaleState: SwarmWatchdogNextState | null =
      watchdogState !== null &&
      (watchdogState.last_stall_fingerprint !== null || watchdogState.unresolved_stall)
        ? {
            last_stall_fingerprint: null,
            last_nudge_at: null,
            unresolved_stall: false,
          }
        : null;
    return {
      swarm_id: swarm.id,
      healthy: true,
      healthy_reasons: ['coordinator_waiting_for_user'],
      actions: [],
      next_watchdog_state: clearStaleState,
    };
  }

  const healthyReasons: string[] = [];
  const healthyReasonSet = new Set<string>();
  const addHealthyReason = (reason: string): void => {
    if (!healthyReasonSet.has(reason)) {
      healthyReasonSet.add(reason);
      healthyReasons.push(reason);
    }
  };

  // A long-running tool can be legitimate. Give it a separate warning window,
  // never an unbounded exemption or an automatic stop.
  const waitingOnTool = (p: SwarmWatchdogMemberProbe) =>
    p.running_commands_count > 0 || p.waiting_for === 'tool';
  const waitSoftMs = 2 * silentHardMs;
  const waitHardMs = 2 * waitSoftMs;

  // Step 3: Healthy-state exclusions.
  for (const probe of activeProbes) {
    const { member, scheduler } = probe;
    const isReconnecting = member.runtime_state === 'reconnecting';

    if (isReconnecting) {
      addHealthyReason('reconnecting_durable_member');
      continue;
    }

    if (member.member_state === 'working' && probe.waiting_for === 'user') {
      addHealthyReason('waiting_for_user');
      continue;
    }
    if (member.member_state === 'working' && waitingOnTool(probe) &&
        nowMs - probe.last_activity_ms < waitSoftMs) {
      addHealthyReason(probe.running_commands_count ? 'running_host_commands' : 'waiting_for_tool');
      continue;
    }

    if (
      (member.member_state === 'working' || member.member_state === 'queued') &&
      scheduler?.state === 'queued'
    ) {
      const queuedSinceMs = scheduler.queued_since_ms ?? probe.last_activity_ms;
      const queuedMs = Math.max(0, nowMs - queuedSinceMs);
      if (queuedMs < queueStarvationMs) {
        addHealthyReason('valid_scheduler_queue');
      }
      continue;
    }

    if (member.member_state === 'working') {
      const silentMs = Math.max(0, nowMs - probe.last_activity_ms);
      if (silentMs < silentSoftMs) {
        addHealthyReason('active_output_streaming');
      }
    }
  }

  const actions: SwarmWatchdogAction[] = [];
  let hasDeduplicatedAnomaly = false;
  let inQuiescentStall = false;
  let nextWatchdogState: SwarmWatchdogNextState | null = null;

  // Step 4: Detector 3 — QUEUE_STARVATION.
  for (const probe of activeProbes) {
    const { member, scheduler } = probe;
    if (member.runtime_state === 'reconnecting') continue;
    if (member.member_state !== 'working' && member.member_state !== 'queued') continue;
    if (scheduler?.state !== 'queued') continue;

    const queuedSinceMs = scheduler.queued_since_ms ?? probe.last_activity_ms;
    const queuedMs = Math.max(0, nowMs - queuedSinceMs);
    if (queuedMs < queueStarvationMs) continue;

    const constraintSource = scheduler.constraint_source ?? null;
    const blockedBy = scheduler.blocked_by ?? null;
    const fingerprint = sha256Canonical({
      kind: 'QUEUE_STARVATION',
      member: member.name,
      session_id: member.active_session_id,
      constraint_source: constraintSource,
      holder: blockedBy?.owner_id ?? null,
    });

    if (watchdogState?.last_stall_fingerprint === fingerprint) {
      hasDeduplicatedAnomaly = true;
      continue;
    }

    actions.push({
      kind: 'report_queue_starvation',
      member_name: member.name,
      target_member: SWARM_COORDINATOR_NAME,
      session_id: member.active_session_id,
      queued_ms: queuedMs,
      constraint_source: constraintSource,
      blocked_by: blockedBy,
      fingerprint,
      body: formatQueueStarvationBody(
        member.name,
        queuedMs,
        constraintSource,
        blockedBy,
        scheduler.reason ?? null,
      ),
    });
  }

  // Step 5: Detector 2 — SILENT_WORKING_HANG.
  for (const probe of activeProbes) {
    const { member, scheduler } = probe;
    if (member.name === SWARM_COORDINATOR_NAME) continue;
    if (member.member_state !== 'working') continue;
    if (member.runtime_state === 'reconnecting') continue;
    if (probe.waiting_for === 'user') continue;
    const waiting = waitingOnTool(probe);
    if (scheduler?.state === 'queued') continue;

    const silentMs = Math.max(0, nowMs - probe.last_activity_ms);
    if (silentMs < (waiting ? waitSoftMs : silentSoftMs)) continue;

    const severity: 'soft' | 'hard' = silentMs >= (waiting ? waitHardMs : silentHardMs) ? 'hard' : 'soft';
    const deadLocalProcess = probe.local_process_alive === false;
    const fingerprint = sha256Canonical({
      kind: 'SILENT_WORKING_HANG',
      member: member.name,
      session_id: member.active_session_id,
      severity,
      deadLocalProcess,
    });

    if (watchdogState?.last_stall_fingerprint === fingerprint) {
      hasDeduplicatedAnomaly = true;
      continue;
    }

    actions.push({
      kind: 'report_silent_hang',
      member_name: member.name,
      target_member: SWARM_COORDINATOR_NAME,
      severity,
      silent_ms: silentMs,
      dead_local_process: deadLocalProcess,
      fingerprint,
      body: formatSilentHangBody(member.name, severity, silentMs, deadLocalProcess, waiting),
    });
  }

  // Step 6: Detector 1 — GLOBAL_QUIESCENT_STALL.
  const unfinishedWorkstreams = swarm.overview.workstreams.filter(
    (w) => !isTerminalWorkstreamStatus(w.status),
  );
  const hasMemberAwaitingOwnerAttention = activeProbes.some(
    (probe) =>
      probe.member.member_state === 'failed' || probe.member.member_state === 'unknown',
  );

  if (unfinishedWorkstreams.length === 0) {
    addHealthyReason('all_workstreams_terminal');
  } else if (hasMemberAwaitingOwnerAttention) {
    addHealthyReason('member_awaiting_owner_attention');
  } else if (input.has_active_schedules) {
    addHealthyReason('awaiting_scheduled_wakeup');
  } else {
    const hasBusyOrReconnecting = activeProbes.some(
      (probe) =>
        ACTIVE_BUSY_MEMBER_STATES.has(probe.member.member_state) ||
        probe.member.runtime_state === 'reconnecting',
    );

    if (!hasBusyOrReconnecting) {
      let latestActivityMs = Math.max(
        normalizeTimestampMs(input.last_board_activity_ms),
        parseTimestampMs(swarm.updated_at),
      );
      for (const probe of activeProbes) {
        latestActivityMs = Math.max(
          latestActivityMs,
          normalizeTimestampMs(probe.last_activity_ms),
        );
      }

      const idleMs = Math.max(0, nowMs - latestActivityMs);
      if (idleMs >= quiescentStallMs) {
        inQuiescentStall = true;
        const fingerprint = computeSwarmStallFingerprint(
          swarm,
          activeProbes.map((probe) => probe.member),
        );
        const unfinishedIds = unfinishedWorkstreams.map((w) => w.id);

        // Map each unfinished owner to the earliest unfinished workstream index.
        const ownerWorkstreamRank = new Map<string, number>();
        for (let idx = 0; idx < unfinishedWorkstreams.length; idx += 1) {
          const owner = unfinishedWorkstreams[idx]?.owner;
          if (owner && !ownerWorkstreamRank.has(owner)) {
            ownerWorkstreamRank.set(owner, idx);
          }
        }

        const workerCandidates = activeProbes
          .filter(
            (probe) =>
              probe.member.name !== SWARM_COORDINATOR_NAME &&
              (probe.member.member_state === 'waiting' ||
                probe.member.member_state === 'stopped') &&
              ownerWorkstreamRank.has(probe.member.name) &&
              probe.member.pending_wake_seq > probe.member.delivered_seq,
          )
          .sort((a, b) => {
            const wakeDiff = a.member.pending_wake_seq - b.member.pending_wake_seq;
            if (wakeDiff !== 0) return wakeDiff;
            const rankA = ownerWorkstreamRank.get(a.member.name) ?? Number.MAX_SAFE_INTEGER;
            const rankB = ownerWorkstreamRank.get(b.member.name) ?? Number.MAX_SAFE_INTEGER;
            if (rankA !== rankB) return rankA - rankB;
            const createdDiff =
              parseTimestampMs(a.member.created_at) - parseTimestampMs(b.member.created_at);
            if (createdDiff !== 0) return createdDiff;
            return compareAscii(a.member.name, b.member.name);
          });

        let soleUnblocker: string | null = null;
        const firstCandidate = workerCandidates[0];
        if (firstCandidate) {
          soleUnblocker = firstCandidate.member.name;
        } else if (
          coordinatorProbe &&
          coordinatorProbe.member.member_state !== 'unknown'
        ) {
          soleUnblocker = SWARM_COORDINATOR_NAME;
        }

        if (soleUnblocker === null) {
          // Coordinator is fenced as unknown (or absent) and no healthy worker can unblock.
          if (
            watchdogState?.last_stall_fingerprint === fingerprint &&
            watchdogState.unresolved_stall
          ) {
            nextWatchdogState = null;
          } else {
            actions.push({
              kind: 'mark_stall_unresolved',
              fingerprint,
              attention_reason: 'STALL_UNRESOLVED',
              idle_ms: idleMs,
              body:
                `Host watchdog detected GLOBAL_QUIESCENT_STALL (${formatSeconds(idleMs)} idle) ` +
                `with unfinished workstreams (${unfinishedIds.join(', ')}), but @${SWARM_COORDINATOR_NAME} ` +
                `is fenced/unavailable. Escalating directly to STALL_UNRESOLVED for owner reconciliation.`,
            });
            nextWatchdogState = {
              last_stall_fingerprint: fingerprint,
              last_nudge_at: watchdogState?.last_nudge_at ?? null,
              unresolved_stall: true,
            };
          }
        } else if (watchdogState?.last_stall_fingerprint === fingerprint) {
          if (watchdogState.unresolved_stall) {
            // Already escalated for this exact state fingerprint — zero duplicate spam.
            nextWatchdogState = null;
          } else {
            const lastNudgeMs = parseTimestampMs(watchdogState.last_nudge_at);
            if (nowMs - lastNudgeMs >= quiescentStallMs) {
              actions.push({
                kind: 'mark_stall_unresolved',
                fingerprint,
                attention_reason: 'STALL_UNRESOLVED',
                idle_ms: idleMs,
                body:
                  `Swarm remained quiescent (${formatSeconds(idleMs)} idle) after nudging ` +
                  `@${soleUnblocker} with unfinished workstreams (${unfinishedIds.join(', ')}). ` +
                  `Escalating to needs_attention (STALL_UNRESOLVED).`,
              });
              nextWatchdogState = {
                last_stall_fingerprint: fingerprint,
                last_nudge_at: watchdogState.last_nudge_at,
                unresolved_stall: true,
              };
            } else {
              // Inside post-nudge grace window — wait before escalating.
              nextWatchdogState = null;
            }
          }
        } else {
          actions.push({
            kind: 'nudge_quiescent_stall',
            target_member: soleUnblocker,
            fingerprint,
            idle_ms: idleMs,
            unfinished_workstream_ids: unfinishedIds,
            silent: true,
            body:
              `Host watchdog detected GLOBAL_QUIESCENT_STALL (${formatSeconds(idleMs)} idle) ` +
              `with unfinished workstreams (${unfinishedIds.join(', ')}). ` +
              `Nudging sole unblocker @${soleUnblocker} once to resume progress.`,
          });
          nextWatchdogState = {
            last_stall_fingerprint: fingerprint,
            last_nudge_at: new Date(nowMs).toISOString(),
            unresolved_stall: false,
          };
        }
      }
    }
  }

  // Step 7: Persist newly reported anomaly fingerprint or clear stale stall state ONLY on genuine progress.
  const firstAction = actions[0];
  if (firstAction && nextWatchdogState === null) {
    nextWatchdogState = {
      last_stall_fingerprint: firstAction.fingerprint,
      last_nudge_at: new Date(nowMs).toISOString(),
      unresolved_stall: false,
    };
  } else if (
    actions.length === 0 &&
    !hasDeduplicatedAnomaly &&
    !inQuiescentStall &&
    nextWatchdogState === null &&
    watchdogState !== null &&
    (watchdogState.last_stall_fingerprint !== null || watchdogState.unresolved_stall)
  ) {
    const hasBusyOrReconnectingNow = activeProbes.some(
      (probe) =>
        ACTIVE_BUSY_MEMBER_STATES.has(probe.member.member_state) ||
        probe.member.runtime_state === 'reconnecting',
    );
    const currentQuiescentFp = computeSwarmStallFingerprint(
      swarm,
      activeProbes.map((probe) => probe.member),
    );
    const genuineProgress =
      unfinishedWorkstreams.length === 0 ||
      hasMemberAwaitingOwnerAttention ||
      (!hasBusyOrReconnectingNow && currentQuiescentFp !== watchdogState.last_stall_fingerprint);
    if (genuineProgress) {
      nextWatchdogState = {
        last_stall_fingerprint: null,
        last_nudge_at: null,
        unresolved_stall: false,
      };
    }
  }

  return {
    swarm_id: swarm.id,
    healthy: actions.length === 0 && !hasDeduplicatedAnomaly && !inQuiescentStall,
    healthy_reasons: healthyReasons,
    actions,
    next_watchdog_state: nextWatchdogState,
  };
}

// ---------------------------------------------------------------------------
// 2. Per-(provider, account_identity) Quota / 429 Cooldown Tracker
// ---------------------------------------------------------------------------

export const SWARM_QUOTA_BASE_BACKOFF_MS = 15_000;
export const SWARM_QUOTA_MAX_BACKOFF_MS = 300_000;

const QUOTA_ERROR_CODES = new Set<string>([
  'RATE_LIMITED',
  'QUOTA_EXHAUSTED',
  'TOO_MANY_REQUESTS',
  '429',
  'HTTP_429',
  'RESOURCE_EXHAUSTED',
  'OVERLOADED',
  'OVERLOADED_ERROR',
]);

const QUOTA_ERROR_MESSAGE_RE =
  /\b429\b|rate[\s_-]*limit|quota[\s_-]*exhaust|too many requests|overloaded_error/i;

const RETRY_AFTER_MS_RE =
  /retry[\s_-]*(?:after|in)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*ms\b/i;

const RETRY_AFTER_SECONDS_RE =
  /retry[\s_-]*(?:after|in)\s*[:=]?\s*(\d+(?:\.\d+)?)(?:\s*(?:s|sec|secs|second|seconds)\b)?/i;

export interface SwarmQuotaErrorMatch {
  matched: boolean;
  retry_after_ms?: number;
}

export interface SwarmQuotaCooldownState {
  bucket_key: string;
  consecutive_hits: number;
  cooldown_ms: number;
  until_ms: number;
  until_iso: string;
  last_hit_ms: number;
  reason: string | null;
}

export interface SwarmQuotaCooldownRecordOptions {
  retryAfterMs?: number;
  reason?: string;
  nowMs?: number;
}

export interface SwarmQuotaCooldownTrackerOptions {
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  nowMs?: () => number;
}

export function formatQuotaBucketKey(
  provider: string,
  accountIdentity?: string | null,
  profileId?: string,
): string {
  const normalizedProvider = provider.trim();
  const identity = accountIdentity?.trim() || profileId?.trim() || 'default';
  return `${normalizedProvider}:${identity}`;
}

export function isQuotaOrRateLimitError(
  error: { code?: string | null; message?: string | null } | null | undefined,
): SwarmQuotaErrorMatch {
  if (!error) return { matched: false };

  const normalizedCode = error.code?.trim().toUpperCase() ?? '';
  const message = error.message ?? '';

  const matched =
    (normalizedCode.length > 0 && QUOTA_ERROR_CODES.has(normalizedCode)) ||
    QUOTA_ERROR_MESSAGE_RE.test(message);

  if (!matched) {
    return { matched: false };
  }

  let retryAfterMs: number | undefined;
  if (message) {
    const msMatch = RETRY_AFTER_MS_RE.exec(message);
    if (msMatch) {
      const parsed = Number(msMatch[1]);
      if (Number.isFinite(parsed) && parsed > 0) {
        retryAfterMs = Math.ceil(parsed);
      }
    } else {
      const secMatch = RETRY_AFTER_SECONDS_RE.exec(message);
      if (secMatch) {
        const parsed = Number(secMatch[1]);
        if (Number.isFinite(parsed) && parsed > 0) {
          retryAfterMs = Math.ceil(parsed * 1000);
        }
      }
    }
  }

  if (retryAfterMs !== undefined) {
    return { matched: true, retry_after_ms: retryAfterMs };
  }
  return { matched: true };
}

/**
 * Tracks isolated per-`(provider, account_identity)` 429 / quota cooldowns
 * so rate limiting on one provider account never cascades onto other providers.
 */
export class SwarmQuotaCooldownTracker {
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly nowMsProvider: () => number;
  private readonly buckets = new Map<string, SwarmQuotaCooldownState>();

  constructor(options?: SwarmQuotaCooldownTrackerOptions) {
    this.baseBackoffMs = Math.max(
      1,
      normalizeThreshold(options?.baseBackoffMs, SWARM_QUOTA_BASE_BACKOFF_MS),
    );
    this.maxBackoffMs = Math.max(
      this.baseBackoffMs,
      normalizeThreshold(options?.maxBackoffMs, SWARM_QUOTA_MAX_BACKOFF_MS),
    );
    this.nowMsProvider = options?.nowMs ?? (() => Date.now());
  }

  recordCooldown(
    bucketKey: string,
    options?: SwarmQuotaCooldownRecordOptions,
  ): SwarmQuotaCooldownState {
    const nowMs = options?.nowMs ?? this.nowMsProvider();
    const existing = this.buckets.get(bucketKey);
    const consecutiveHits = existing ? existing.consecutive_hits + 1 : 1;

    const expBackoffMs = Math.min(
      this.maxBackoffMs,
      this.baseBackoffMs * 2 ** Math.min(20, consecutiveHits - 1),
    );

    const retryAfterMs = options?.retryAfterMs;
    const requestedCooldownMs =
      typeof retryAfterMs === 'number' &&
      Number.isFinite(retryAfterMs) &&
      retryAfterMs > 0
        ? Math.min(this.maxBackoffMs, Math.ceil(retryAfterMs))
        : expBackoffMs;

    const untilMs = Math.max(existing?.until_ms ?? 0, nowMs + requestedCooldownMs);
    const effectiveCooldownMs = Math.max(0, untilMs - nowMs);

    const state: SwarmQuotaCooldownState = {
      bucket_key: bucketKey,
      consecutive_hits: consecutiveHits,
      cooldown_ms: effectiveCooldownMs,
      until_ms: untilMs,
      until_iso: new Date(untilMs).toISOString(),
      last_hit_ms: nowMs,
      reason: options?.reason ?? existing?.reason ?? null,
    };

    this.buckets.set(bucketKey, state);
    return { ...state };
  }

  clearCooldown(bucketKey: string): void {
    this.buckets.delete(bucketKey);
  }

  remainingCooldownMs(bucketKey: string, nowMs?: number): number {
    const state = this.buckets.get(bucketKey);
    if (!state) return 0;
    const now = nowMs ?? this.nowMsProvider();
    return Math.max(0, state.until_ms - now);
  }

  isCoolingDown(bucketKey: string, nowMs?: number): boolean {
    return this.remainingCooldownMs(bucketKey, nowMs) > 0;
  }

  snapshot(nowMs?: number): SwarmQuotaCooldownState[] {
    const now = nowMs ?? this.nowMsProvider();
    const active: SwarmQuotaCooldownState[] = [];
    for (const state of this.buckets.values()) {
      if (state.until_ms > now) {
        active.push({ ...state });
      }
    }
    active.sort((a, b) => compareAscii(a.bucket_key, b.bucket_key));
    return active;
  }

  clear(): void {
    this.buckets.clear();
  }
}

// ---------------------------------------------------------------------------
// 3. Option 2.A Dual-Proof Local Restart Auto-Reconciliation Evaluator
// ---------------------------------------------------------------------------

export interface SwarmRestartLocalProcessProof {
  checked: boolean;
  stopped: boolean;
  pid?: number | null;
  job_object_closed?: boolean | null;
  evidence?: string | null;
}

export interface SwarmRestartHostOpsProof {
  unreconciled_unknown_ops_count: number;
  unreconciled_op_ids?: string[];
  checkout_busy: boolean;
  running_commands: number;
}

export interface SwarmRestartRecoveryInput {
  member_name?: string;
  node_id: string;
  is_durable_live: boolean;
  session_status?: string | null;
  local_process_proof?: SwarmRestartLocalProcessProof | null;
  host_ops_proof: SwarmRestartHostOpsProof;
}

export type SwarmRestartRecoveryAction =
  | 'keep_durable_reconnecting'
  | 'auto_reconcile_stopped'
  | 'fence_unknown';

export type SwarmRestartRecoveryReason =
  | 'DURABLE_TURN_LIVE'
  | 'SESSION_ALREADY_TERMINAL'
  | 'DUAL_PROOF_LOCAL_CLEAN'
  | 'LOCAL_PROCESS_STILL_RUNNING'
  | 'LOCAL_PROCESS_UNVERIFIED'
  | 'HOST_UNRECONCILED_OPERATIONS'
  | 'HOST_CHECKOUT_BUSY'
  | 'REMOTE_NON_DURABLE_UNCONFIRMED';

export interface SwarmRestartRecoveryDecision {
  action: SwarmRestartRecoveryAction;
  reason: SwarmRestartRecoveryReason;
  unreconciled_op_ids: string[];
  summary: string;
}

/**
 * Strict Option 2.A dual-proof evaluator for recovering in-flight Swarm members
 * after a Host restart or suspend/resume cycle.
 */
export function evaluateRestartMemberRecovery(
  input: SwarmRestartRecoveryInput,
): SwarmRestartRecoveryDecision {
  const memberLabel = input.member_name ? `@${input.member_name}` : 'member';
  const unreconciledOpIds = [...(input.host_ops_proof.unreconciled_op_ids ?? [])];
  const unreconciledCount = Math.max(
    input.host_ops_proof.unreconciled_unknown_ops_count,
    unreconciledOpIds.length,
  );

  // Rule 1: Live durable turn stays attached via read-only reconnecting resume.
  if (input.is_durable_live) {
    return {
      action: 'keep_durable_reconnecting',
      reason: 'DURABLE_TURN_LIVE',
      unreconciled_op_ids: unreconciledOpIds,
      summary: `${memberLabel} has a live durable turn on node '${input.node_id}'; keeping runtime in reconnecting mode.`,
    };
  }

  // Rule 2: Never hide uncertain host write operations, even if PID is dead or session ended.
  if (unreconciledCount > 0) {
    const opsDetail =
      unreconciledOpIds.length > 0 ? ` (${unreconciledOpIds.join(', ')})` : '';
    return {
      action: 'fence_unknown',
      reason: 'HOST_UNRECONCILED_OPERATIONS',
      unreconciled_op_ids: unreconciledOpIds,
      summary:
        `${memberLabel} has ${unreconciledCount} unreconciled unknown host operation(s)${opsDetail}; ` +
        `fencing member as unknown for owner reconciliation.`,
    };
  }

  // Rule 3: Active checkout work or host commands still running -> fence unknown.
  if (input.host_ops_proof.checkout_busy || input.host_ops_proof.running_commands > 0) {
    return {
      action: 'fence_unknown',
      reason: 'HOST_CHECKOUT_BUSY',
      unreconciled_op_ids: [],
      summary:
        `${memberLabel} still has active host checkout work ` +
        `(checkout_busy=${input.host_ops_proof.checkout_busy}, running_commands=${input.host_ops_proof.running_commands}); ` +
        `fencing member as unknown.`,
    };
  }

  // Rule 4: Host session already reached a clean terminal state with zero unreconciled ops.
  if (
    input.session_status === 'succeeded' ||
    input.session_status === 'failed' ||
    input.session_status === 'cancelled'
  ) {
    return {
      action: 'auto_reconcile_stopped',
      reason: 'SESSION_ALREADY_TERMINAL',
      unreconciled_op_ids: [],
      summary:
        `${memberLabel} session already terminated cleanly with status '${input.session_status}' ` +
        `and zero unreconciled host operations; auto-reconciling to stopped.`,
    };
  }

  // Rule 5: Non-durable remote nodes cannot provide local OS process termination proof.
  if (input.node_id !== 'local') {
    return {
      action: 'fence_unknown',
      reason: 'REMOTE_NON_DURABLE_UNCONFIRMED',
      unreconciled_op_ids: [],
      summary:
        `${memberLabel} was running non-durably on remote node '${input.node_id}' without confirmed termination; ` +
        `fencing member as unknown.`,
    };
  }

  // Rule 6: Local node requires dual proof (OS process stopped AND host ops clean).
  const localProof = input.local_process_proof;
  if (!localProof || !localProof.checked) {
    return {
      action: 'fence_unknown',
      reason: 'LOCAL_PROCESS_UNVERIFIED',
      unreconciled_op_ids: [],
      summary:
        `${memberLabel} local process state was not verified after host restart; ` +
        `fencing member as unknown.`,
    };
  }

  if (!localProof.stopped) {
    const pidDetail =
      typeof localProof.pid === 'number' ? ` (pid=${localProof.pid})` : '';
    return {
      action: 'fence_unknown',
      reason: 'LOCAL_PROCESS_STILL_RUNNING',
      unreconciled_op_ids: [],
      summary:
        `${memberLabel} local process${pidDetail} is still running after host restart; ` +
        `fencing member as unknown.`,
    };
  }

  return {
    action: 'auto_reconcile_stopped',
    reason: 'DUAL_PROOF_LOCAL_CLEAN',
    unreconciled_op_ids: [],
    summary:
      `${memberLabel} satisfied Option 2.A dual proof (local process stopped and zero unreconciled ` +
      `host operations / busy checkouts); auto-reconciling to stopped.`,
  };
}
