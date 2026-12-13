import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { publicError } from '../../contracts/src/index.ts';
import type { DashboardQuota } from '../../contracts/src/dashboard.ts';
import {
  isUsageLimitError,
  isValidUsageLimitResetMs,
  normalizeUsageLimitResetIso,
  sanitizeUsageLimitMeta,
  USAGE_LIMIT_CONTINUE_PROMPT,
  USAGE_LIMIT_GRACE_MS,
  USAGE_LIMIT_MAX_ATTEMPTS,
  USAGE_LIMIT_MAX_CHAIN,
  USAGE_LIMIT_MAX_OVERDUE_MS,
  USAGE_LIMIT_READING_WAIT_MS,
  type ConversationUsageLimitContinueState,
  type UsageLimitAutoContinueState,
  type UsageLimitFailureMeta,
  type UsageLimitWindow,
} from '../../contracts/src/usage-limit.ts';
import type { AgentProfileRecord } from '../../agent-host/src/profile.ts';
import type { Conversation, ConversationTurn } from './conversations.ts';

type Row = Record<string, SQLOutputValue>;

export interface CachedQuotaReading {
  observedAtMs: number;
  quota: DashboardQuota;
}

export interface QuotaResetVerification {
  status: 'clear' | 'still_limited' | 'pending';
  resets_at?: string | null;
  window?: UsageLimitWindow | null;
}

interface UsageLimitPorts {
  get(id: string): Conversation;
  path(id: string): Row[];
  profile(profileId: string): AgentProfileRecord | null;
  send(input: unknown): Promise<{ conversation: Conversation; turn: ConversationTurn }>;
  allowed(id: string): boolean;
  isAutoContinueEnabled(): boolean;
  peekCachedQuotaSync(profileId: string): CachedQuotaReading | null;
  peekCachedQuota(profile: AgentProfileRecord | null): Promise<CachedQuotaReading | null>;
  verifyQuotaAfterReset(profile: AgentProfileRecord | null, resetsAtMs: number): Promise<QuotaResetVerification>;
  boundarySequence?: (conversationId: string) => number;
  emit(conversationId: string, state: ConversationUsageLimitContinueState | null): void;
  now?: () => number;
}

interface AttemptRecord {
  count: number;
  lastAt: number;
  unconfirmed: boolean;
  quotaWaitStartedAt?: number;
  quotaDelayReason?: 'AWAITING_QUOTA_CHECK' | 'STILL_LIMITED' | null;
  extendedResetsAtMs?: number | null;
  nextCheckAt?: number;
}

interface CutInfo {
  conversationId: string;
  projectId: string;
  agentProfileId: string;
  provider: string;
  sourceSessionId: string;
  errorCode: string;
  errorMessage: string | null;
  usageLimit: UsageLimitFailureMeta | undefined;
  turnUpdatedAtMs: number;
}

const MAX_SENDS_PER_PASS = 2;
const BACKOFF_BASE_MS = 60_000;
const PRE_DISPATCH_ERROR_CODES = new Set([
  'INVALID_PARAMS',
  'PROFILE_NOT_FOUND',
  'AGENT_PROFILE_ARCHIVED',
  'NOT_FOUND',
  'FORBIDDEN',
  'CONFLICT',
  'VERSION_CONFLICT',
  'PROJECT_CLOSED',
  'PROJECT_MAINTENANCE',
  'CONVERSATION_ARCHIVED',
  'CONVERSATION_DELETED',
  'CONVERSATION_RESULT_UNKNOWN',
  'CONVERSATION_CONTEXT_UNAVAILABLE',
  'AUTHENTICATION_REQUIRED',
  'NODE_DISCONNECTED',
]);

function parseJson<T>(value: SQLOutputValue | undefined, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(String(value)) as T;
  } catch {
    return fallback;
  }
}

function mapQuotaWindowKind(windowId: string, label?: string): UsageLimitWindow | null {
  const key = `${windowId} ${label ?? ''}`.toLowerCase();
  if (/credit|overage|extra/.test(key)) return 'credits';
  if (/opus|sonnet|model.*week|week.*model/.test(key)) return 'weekly_model';
  if (/7\s*d|week|seven_day|secondary/.test(key)) return 'weekly';
  if (/5\s*h|five_hour|session|primary/.test(key)) return 'session';
  return null;
}

function extractQuotaReset(
  reading: CachedQuotaReading | null,
  now: number,
): { resetsAtMs: number | null; window: UsageLimitWindow | null } {
  if (!reading || !reading.quota.windows.length) return { resetsAtMs: null, window: null };
  const windows = reading.quota.windows;
  const spent = windows.filter((w) => {
    const resetMs = w.resets_at ? Date.parse(w.resets_at) : NaN;
    const futureOrRecent = !Number.isFinite(resetMs) || resetMs > now - USAGE_LIMIT_MAX_OVERDUE_MS;
    if (!futureOrRecent) return false;
    return w.limited === true || (typeof w.used_percent === 'number' && w.used_percent >= 100);
  });
  const candidates = spent.length
    ? spent
    : windows.filter((w) => {
        const resetMs = w.resets_at ? Date.parse(w.resets_at) : NaN;
        return Number.isFinite(resetMs) && resetMs > now && typeof w.used_percent === 'number' && w.used_percent >= 90;
      });
  if (!candidates.length) return { resetsAtMs: null, window: null };
  let maxResetMs = 0;
  let resolvedWindow: UsageLimitWindow | null = null;
  let fallbackWindow: UsageLimitWindow | null = null;
  for (const w of candidates) {
    const mapped = mapQuotaWindowKind(w.id, w.label);
    if (mapped && !fallbackWindow) fallbackWindow = mapped;
    const iso = normalizeUsageLimitResetIso(w.resets_at, now);
    if (iso) {
      const ms = Date.parse(iso);
      if (ms > maxResetMs) {
        maxResetMs = ms;
        if (mapped) resolvedWindow = mapped;
      }
    }
  }
  return {
    resetsAtMs: maxResetMs > 0 ? maxResetMs : null,
    window: resolvedWindow ?? fallbackWindow,
  };
}

/**
 * Orca-inspired Usage-Limit Auto-Continue service for Crossnode.
 *
 * Scheduling is derived dynamically from the conversation's latest failed turn
 * ("cut"); only explicit user cancellations and chain lineage are persisted in
 * SQLite across restarts.
 */
export class ConversationUsageLimitContinue {
  private readonly db: DatabaseSync;
  private readonly ports: UsageLimitPorts;
  private readonly now: () => number;
  private readonly attempts = new Map<string, AttemptRecord>();
  private readonly lastEmitted = new Map<string, string>();
  private reconciling?: Promise<void>;
  private closed = false;

  constructor(db: DatabaseSync, ports: UsageLimitPorts) {
    this.db = db;
    this.ports = ports;
    this.now = ports.now ?? Date.now;
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_usage_limit_cancellations(
        source_session_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        resets_at TEXT,
        cancelled_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS conversation_usage_limit_cancel_chat
        ON conversation_usage_limit_cancellations(conversation_id, cancelled_at DESC);
      CREATE TABLE IF NOT EXISTS conversation_usage_limit_chains(
        target_turn_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        source_session_id TEXT NOT NULL,
        root_session_id TEXT NOT NULL,
        chain_index INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS conversation_usage_limit_chain_chat
        ON conversation_usage_limit_chains(conversation_id, created_at DESC);
    `);
  }

  private getConversationRow(conversationId: string): Row | undefined {
    return this.db
      .prepare('SELECT id,project_id,agent_profile_id,archived_at,deleted_at FROM conversations WHERE id=?')
      .get(conversationId) as Row | undefined;
  }

  private readCut(conversationId: string): CutInfo | null {
    const conv = this.getConversationRow(conversationId);
    if (!conv || conv.archived_at || conv.deleted_at) return null;
    const rows = this.ports.path(conversationId);
    const latest = rows.at(-1);
    if (!latest) return null;
    const boundarySeq = this.ports.boundarySequence?.(conversationId) ?? 0;
    const latestSeq = Number(latest.sequence ?? 0);
    if (boundarySeq > 0 && latestSeq > 0 && latestSeq <= boundarySeq) return null;
    const sessionId = String(latest.id);
    const sessionStatus = latest.session_status ? String(latest.session_status) : String(latest.status);
    if (sessionStatus !== 'failed') return null;

    const savedError = parseJson<{
      code?: unknown;
      message?: unknown;
      usage_limit?: unknown;
    } | null>(latest.error_json, null);

    const sessionRow = this.db
      .prepare('SELECT provider,result_json FROM agent_sessions WHERE id=?')
      .get(sessionId) as Row | undefined;
    const sessionResult = parseJson<{ error?: { code?: unknown; message?: unknown; usage_limit?: unknown } } | null>(
      sessionRow?.result_json,
      null,
    );
    const errorObj = savedError && isUsageLimitError(savedError)
      ? savedError
      : sessionResult?.error && isUsageLimitError(sessionResult.error)
        ? sessionResult.error
        : null;
    if (!errorObj) return null;

    const agentProfileId = String(conv.agent_profile_id);
    const provider = sessionRow?.provider
      ? String(sessionRow.provider)
      : (this.ports.profile(agentProfileId)?.provider ?? 'unknown');
    const usageLimit = sanitizeUsageLimitMeta(
      errorObj.usage_limit ?? sessionResult?.error?.usage_limit,
      this.now(),
    );
    const rawMessage = typeof errorObj.message === 'string' ? errorObj.message.trim() : '';
    const detail = usageLimit?.detail?.trim() ?? '';
    const errorMessage = detail
      ? (rawMessage && !rawMessage.includes(detail) ? `${detail}\n${rawMessage}` : detail)
      : (rawMessage || null);
    const updatedMs = Date.parse(String(latest.updated_at ?? latest.created_at ?? ''));
    return {
      conversationId,
      projectId: String(conv.project_id),
      agentProfileId,
      provider,
      sourceSessionId: sessionId,
      errorCode: typeof errorObj.code === 'string' ? errorObj.code : 'RATE_LIMITED',
      errorMessage,
      usageLimit,
      turnUpdatedAtMs: Number.isFinite(updatedMs) ? updatedMs : this.now(),
    };
  }

  private isCancelled(sourceSessionId: string): boolean {
    return !!this.db
      .prepare('SELECT 1 FROM conversation_usage_limit_cancellations WHERE source_session_id=?')
      .get(sourceSessionId);
  }

  private chainCount(sourceSessionId: string): number {
    const row = this.db
      .prepare('SELECT chain_index FROM conversation_usage_limit_chains WHERE target_turn_id=?')
      .get(sourceSessionId) as { chain_index?: unknown } | undefined;
    const idx = Number(row?.chain_index ?? 0);
    return Number.isFinite(idx) && idx > 0 ? idx : 0;
  }

  private rootSessionForChain(sourceSessionId: string): string {
    const row = this.db
      .prepare('SELECT root_session_id FROM conversation_usage_limit_chains WHERE target_turn_id=?')
      .get(sourceSessionId) as { root_session_id?: unknown } | undefined;
    return typeof row?.root_session_id === 'string' && row.root_session_id ? row.root_session_id : sourceSessionId;
  }

  private buildState(
    cut: CutInfo,
    quotaReading: CachedQuotaReading | null,
  ): ConversationUsageLimitContinueState {
    const now = this.now();
    const autoContinueEnabled = this.ports.isAutoContinueEnabled();
    const chainCount = this.chainCount(cut.sourceSessionId);
    const attempt = this.attempts.get(cut.sourceSessionId);
    const attemptCount = attempt?.count ?? 0;

    const cancelled = this.isCancelled(cut.sourceSessionId);
    const fromErrorIso = normalizeUsageLimitResetIso(cut.usageLimit?.resets_at, now);
    const fromErrorMs = fromErrorIso ? Date.parse(fromErrorIso) : null;
    const errorOverdue = fromErrorMs !== null && now - fromErrorMs > USAGE_LIMIT_MAX_OVERDUE_MS;
    const turnOverdue = now - cut.turnUpdatedAtMs > USAGE_LIMIT_MAX_OVERDUE_MS;
    // The optional M Plan display key can belong to a different account than mcode.
    const canAdoptLiveQuota =
      cut.provider !== 'minimax' &&
      !cancelled &&
      !errorOverdue &&
      !turnOverdue &&
      chainCount < USAGE_LIMIT_MAX_CHAIN &&
      !attempt?.unconfirmed &&
      attemptCount < USAGE_LIMIT_MAX_ATTEMPTS;
    const fromQuota = canAdoptLiveQuota
      ? extractQuotaReset(quotaReading, now)
      : { resetsAtMs: null, window: null };

    // Combine explicit error reset with cached quota reading only for fresh, active cuts:
    // never let a new profile quota reading resurrect an overdue/cancelled historical conversation.
    let resetsAtMs: number | null = null;
    if (fromErrorMs !== null && fromQuota.resetsAtMs !== null) {
      resetsAtMs = Math.max(fromErrorMs, fromQuota.resetsAtMs);
    } else {
      resetsAtMs = fromErrorMs ?? fromQuota.resetsAtMs;
    }
    if (canAdoptLiveQuota && attempt?.extendedResetsAtMs && isValidUsageLimitResetMs(attempt.extendedResetsAtMs, now)) {
      resetsAtMs = resetsAtMs !== null ? Math.max(resetsAtMs, attempt.extendedResetsAtMs) : attempt.extendedResetsAtMs;
    }
    const resetsAtIso = resetsAtMs !== null ? new Date(resetsAtMs).toISOString() : null;
    const window: UsageLimitWindow | null = cut.usageLimit?.window ?? fromQuota.window ?? null;

    let state: UsageLimitAutoContinueState;
    let reason: string | null = null;
    let continueAtMs: number | null = null;

    if (cancelled) {
      state = 'cancelled';
      reason = 'USER_CANCELLED';
    } else if (chainCount >= USAGE_LIMIT_MAX_CHAIN) {
      state = 'failed';
      reason = 'CHAIN_LIMIT';
    } else if (attempt?.unconfirmed) {
      state = 'failed';
      reason = 'UNCONFIRMED_SEND';
    } else if (attemptCount >= USAGE_LIMIT_MAX_ATTEMPTS) {
      state = 'failed';
      reason = 'MAX_ATTEMPTS';
    } else if (errorOverdue || (resetsAtMs === null && turnOverdue)) {
      state = 'manual_only';
      reason = 'OVERDUE';
    } else if (resetsAtMs === null) {
      state = 'manual_only';
      reason = 'UNKNOWN_RESET';
    } else if (now - resetsAtMs > USAGE_LIMIT_MAX_OVERDUE_MS) {
      state = 'manual_only';
      reason = 'OVERDUE';
    } else if (!autoContinueEnabled) {
      state = 'manual_only';
      reason = 'DISABLED';
    } else {
      const baseContinueAt = resetsAtMs + USAGE_LIMIT_GRACE_MS;
      const backoffAt =
        attemptCount > 0 && attempt
          ? attempt.lastAt + BACKOFF_BASE_MS * Math.pow(2, Math.max(0, attemptCount - 1))
          : 0;
      const checkBackoffAt = attempt?.nextCheckAt ?? 0;
      continueAtMs = Math.max(baseContinueAt, backoffAt, checkBackoffAt);
      if (now < continueAtMs) {
        state = 'scheduled';
        reason = attempt?.quotaDelayReason ?? null;
      } else {
        state = 'ready';
        reason = attempt?.quotaDelayReason ?? null;
      }
    }

    return {
      source_session_id: cut.sourceSessionId,
      provider: cut.provider,
      state,
      window,
      resets_at: resetsAtIso,
      continue_at: continueAtMs !== null ? new Date(continueAtMs).toISOString() : null,
      auto_continue_enabled: autoContinueEnabled,
      chain_count: chainCount,
      max_chain: USAGE_LIMIT_MAX_CHAIN,
      attempt_count: attemptCount,
      max_attempts: USAGE_LIMIT_MAX_ATTEMPTS,
      reason,
      error_message: cut.errorMessage,
      updated_at: new Date(now).toISOString(),
    };
  }

  private stateSignature(next: ConversationUsageLimitContinueState | null): string {
    return next
      ? JSON.stringify({
          source_session_id: next.source_session_id,
          state: next.state,
          window: next.window,
          resets_at: next.resets_at,
          continue_at: next.continue_at,
          auto_continue_enabled: next.auto_continue_enabled,
          chain_count: next.chain_count,
          attempt_count: next.attempt_count,
          reason: next.reason,
        })
      : 'null';
  }

  private emitIfChanged(
    conversationId: string,
    next: ConversationUsageLimitContinueState | null,
    options?: { seedOnlyIfUnseen?: boolean },
  ): void {
    const signature = this.stateSignature(next);
    const seen = this.lastEmitted.has(conversationId);
    if (this.lastEmitted.get(conversationId) === signature) return;
    if (next === null) this.lastEmitted.delete(conversationId);
    else this.lastEmitted.set(conversationId, signature);
    if (options?.seedOnlyIfUnseen && !seen) return;
    this.ports.emit(conversationId, next);
  }

  /** True when the conversation is actively waiting on a usage-limit reset so other continuations yield. */
  isHolding(conversationId: string): boolean {
    const current = this.state(conversationId);
    return current?.state === 'scheduled' || current?.state === 'ready';
  }

  /** Fast synchronous state projection for `conversations.get` and `conversations.list`. */
  state(conversationId: string): ConversationUsageLimitContinueState | null {
    const cut = this.readCut(conversationId);
    if (!cut) return null;
    const cached = this.ports.peekCachedQuotaSync(cut.agentProfileId);
    return this.buildState(cut, cached);
  }

  /** Async state query that hydrates cached quota from SQLite before evaluating. */
  async getState(conversationId: string): Promise<ConversationUsageLimitContinueState | null> {
    const cut = this.readCut(conversationId);
    if (!cut) return null;
    const profile = this.ports.profile(cut.agentProfileId);
    const cached = await this.ports.peekCachedQuota(profile).catch(() => this.ports.peekCachedQuotaSync(cut.agentProfileId));
    const computed = this.buildState(cut, cached);
    this.emitIfChanged(conversationId, computed);
    return computed;
  }

  /** Called when a turn fails; primes cached quota and publishes state if usage-limited. */
  observeTurnFailed(conversationId: string, _sessionId: string): void {
    if (this.closed) return;
    const cut = this.readCut(conversationId);
    if (!cut) return;
    const syncState = this.buildState(cut, this.ports.peekCachedQuotaSync(cut.agentProfileId));
    this.emitIfChanged(conversationId, syncState);
    if (!cut.usageLimit?.resets_at) {
      const profile = this.ports.profile(cut.agentProfileId);
      void this.ports
        .peekCachedQuota(profile)
        .then((reading) => {
          if (this.closed) return;
          const freshCut = this.readCut(conversationId);
          if (!freshCut || freshCut.sourceSessionId !== cut.sourceSessionId) return;
          this.emitIfChanged(conversationId, this.buildState(freshCut, reading));
        })
        .catch(() => {});
    }
  }

  /** Called when a new turn starts or user manually sends, clearing stale UI state. */
  observeTurnStarted(conversationId: string): void {
    if (this.lastEmitted.has(conversationId)) {
      this.emitIfChanged(conversationId, null);
    }
  }

  /** Persist cancellation for the current usage-limit cut (survives restart). */
  cancel(conversationId: string, sourceSessionId?: string): ConversationUsageLimitContinueState | null {
    const cut = this.readCut(conversationId);
    const targetSessionId = sourceSessionId ?? cut?.sourceSessionId;
    if (!targetSessionId) return null;
    if (cut && cut.sourceSessionId !== targetSessionId) {
      return this.state(conversationId);
    }
    const nowIso = new Date(this.now()).toISOString();
    const resetsAt = cut?.usageLimit?.resets_at ?? this.state(conversationId)?.resets_at ?? null;
    this.db
      .prepare(
        `INSERT INTO conversation_usage_limit_cancellations(source_session_id,conversation_id,resets_at,cancelled_at)
         VALUES(?,?,?,?)
         ON CONFLICT(source_session_id) DO UPDATE SET resets_at=excluded.resets_at,cancelled_at=excluded.cancelled_at`,
      )
      .run(targetSessionId, conversationId, resetsAt, nowIso);
    this.attempts.delete(targetSessionId);
    const updated = this.state(conversationId);
    this.emitIfChanged(conversationId, updated);
    return updated;
  }

  /** Called by `conversations.cancel()` — cancels any pending auto-continue for a failed cut. */
  cancelOnOwnerStop(conversationId: string): void {
    const cut = this.readCut(conversationId);
    if (!cut) return;
    if (!this.isCancelled(cut.sourceSessionId)) {
      this.cancel(conversationId, cut.sourceSessionId);
    }
  }

  /** Manual immediate continue — bypasses wait timer and prior cancellation cleanly. */
  async resumeNow(
    conversationId: string,
    sourceSessionId?: string,
    clientIdempotencyKey?: string,
  ): Promise<{ conversation: Conversation; turn: ConversationTurn }> {
    const cut = this.readCut(conversationId);
    if (sourceSessionId && (!cut || cut.sourceSessionId !== sourceSessionId)) {
      throw Object.assign(new Error('The conversation has already moved past this usage-limit turn.'), {
        code: 'CONFLICT',
      });
    }
    const conv = this.ports.get(conversationId);
    if (conv.active_session_id) {
      throw Object.assign(new Error('Conversation already has an active turn.'), { code: 'BUSY' });
    }
    const turnId = 'session-' + randomUUID().replace(/-/g, '').slice(0, 16);
    const idempotencyKey =
      clientIdempotencyKey ??
      (cut
        ? `usage-limit-manual-${cut.sourceSessionId}`
        : `usage-limit-manual-${randomUUID().slice(0, 12)}`);
    if (cut) {
      this.attempts.delete(cut.sourceSessionId);
    }
    const result = await this.ports.send({
      conversation_id: conversationId,
      id: turnId,
      idempotency_key: idempotencyKey,
      text: USAGE_LIMIT_CONTINUE_PROMPT,
      expected_revision: conv.revision,
    });
    this.emitIfChanged(conversationId, null);
    return result;
  }

  /** Re-evaluate and notify clients whenever the global preference flips. */
  onPreferenceChanged(): void {
    if (this.closed) return;
    for (const conversationId of this.candidateConversationIds()) {
      const computed = this.state(conversationId);
      this.emitIfChanged(conversationId, computed);
    }
  }

  private candidateConversationIds(): string[] {
    const rows = this.db
      .prepare(
        `SELECT c.id FROM conversations c
         WHERE c.deleted_at IS NULL AND c.archived_at IS NULL
           AND EXISTS (
             SELECT 1 FROM conversation_turns t
             WHERE t.conversation_id = c.id AND t.status = 'failed'
           )`,
      )
      .all() as Array<{ id?: unknown }>;
    return rows.map((r) => String(r.id)).filter(Boolean);
  }

  /** 10-second background sweep (guarded against re-entrancy, max 2 dispatches per pass). */
  async reconcile(): Promise<void> {
    if (this.closed) return;
    if (this.reconciling) return this.reconciling;
    const run = this.runReconcile();
    this.reconciling = run;
    try {
      await run;
    } finally {
      if (this.reconciling === run) this.reconciling = undefined;
    }
  }

  private async runReconcile(): Promise<void> {
    const candidateIds = this.candidateConversationIds();
    const due: Array<{ cut: CutInfo; state: ConversationUsageLimitContinueState; resetsAtMs: number; lastAttemptAt: number }> = [];

    for (const conversationId of candidateIds) {
      if (this.closed) return;
      const cut = this.readCut(conversationId);
      if (!cut) {
        if (this.lastEmitted.has(conversationId)) this.emitIfChanged(conversationId, null);
        continue;
      }
      const profile = this.ports.profile(cut.agentProfileId);
      const reading = await this.ports
        .peekCachedQuota(profile)
        .catch(() => this.ports.peekCachedQuotaSync(cut.agentProfileId));
      const evaluated = this.buildState(cut, reading);
      // Avoid writing duplicate management_events after restarts for inert historical cuts.
      const inertHistorical =
        evaluated.state !== 'scheduled' &&
        evaluated.state !== 'ready';
      this.emitIfChanged(conversationId, evaluated, { seedOnlyIfUnseen: inertHistorical });
      if (evaluated.state !== 'ready' || !evaluated.resets_at) continue;
      if (!this.ports.allowed(conversationId)) continue;
      const resetsAtMs = Date.parse(evaluated.resets_at);
      if (!Number.isFinite(resetsAtMs)) continue;
      due.push({
        cut,
        state: evaluated,
        resetsAtMs,
        lastAttemptAt: this.attempts.get(cut.sourceSessionId)?.lastAt ?? 0,
      });
    }

    if (!due.length || !this.ports.isAutoContinueEnabled()) return;

    due.sort((a, b) => a.lastAttemptAt - b.lastAttemptAt || a.resetsAtMs - b.resetsAtMs);

    let sentThisPass = 0;
    for (const item of due) {
      if (this.closed || sentThisPass >= MAX_SENDS_PER_PASS) break;
      const dispatched = await this.dispatchOne(item.cut, item.resetsAtMs);
      if (dispatched) sentThisPass += 1;
    }
  }

  private async dispatchOne(cut: CutInfo, resetsAtMs: number): Promise<boolean> {
    const now = this.now();
    const profile = this.ports.profile(cut.agentProfileId);

    // Optional post-reset real-quota verification (mirrors Orca's UsageLimitAccountHolds):
    // Wait up to READING_WAIT_MS (2 min) for a post-reset reading; extend if still limited.
    if (profile && ['claude', 'codex', 'antigravity', 'zcode', 'grok'].includes(profile.provider)) {
      const attempt = this.attempts.get(cut.sourceSessionId) ?? {
        count: 0,
        lastAt: 0,
        unconfirmed: false,
      };
      const verification = await this.ports
        .verifyQuotaAfterReset(profile, resetsAtMs)
        .catch((): QuotaResetVerification => ({ status: 'clear' }));
      const afterNow = this.now();
      if (verification.status === 'still_limited') {
        const nextIso = normalizeUsageLimitResetIso(verification.resets_at, afterNow);
        const nextMs = nextIso ? Date.parse(nextIso) : null;
        if (nextMs !== null && nextMs > resetsAtMs) {
          attempt.extendedResetsAtMs = nextMs;
          attempt.quotaWaitStartedAt = undefined;
          attempt.nextCheckAt = undefined;
        } else {
          attempt.nextCheckAt = afterNow + BACKOFF_BASE_MS;
        }
        attempt.quotaDelayReason = 'STILL_LIMITED';
        this.attempts.set(cut.sourceSessionId, attempt);
        this.emitIfChanged(cut.conversationId, this.state(cut.conversationId));
        return false;
      }
      if (verification.status === 'pending') {
        // Anchor wait start to the due timestamp so coordinator restarts never restart the wait window.
        attempt.quotaWaitStartedAt ??= Math.min(afterNow, resetsAtMs + USAGE_LIMIT_GRACE_MS);
        if (afterNow - attempt.quotaWaitStartedAt < USAGE_LIMIT_READING_WAIT_MS) {
          attempt.quotaDelayReason = 'AWAITING_QUOTA_CHECK';
          this.attempts.set(cut.sourceSessionId, attempt);
          this.emitIfChanged(cut.conversationId, this.state(cut.conversationId));
          return false;
        }
      }
      if (attempt.quotaDelayReason || attempt.nextCheckAt) {
        attempt.quotaDelayReason = null;
        attempt.nextCheckAt = undefined;
        this.attempts.set(cut.sourceSessionId, attempt);
      }
    }

    // Final atomic re-verification right before sending (prevents races with manual sends/cancels).
    if (this.closed || !this.ports.isAutoContinueEnabled() || !this.ports.allowed(cut.conversationId)) {
      return false;
    }
    const freshCut = this.readCut(cut.conversationId);
    if (!freshCut || freshCut.sourceSessionId !== cut.sourceSessionId) {
      this.emitIfChanged(cut.conversationId, this.state(cut.conversationId));
      return false;
    }
    if (this.isCancelled(cut.sourceSessionId)) {
      this.emitIfChanged(cut.conversationId, this.state(cut.conversationId));
      return false;
    }
    const currentConv = this.ports.get(cut.conversationId);
    if (currentConv.active_session_id) return false;

    const targetTurnId = 'session-' + randomUUID().replace(/-/g, '').slice(0, 16);
    const idempotencyKey = `usage-limit-continue-${cut.sourceSessionId}`;
    const nextChainIndex = this.chainCount(cut.sourceSessionId) + 1;
    const rootSessionId = this.rootSessionForChain(cut.sourceSessionId);

    // Record chain lineage BEFORE send so even if the resumed turn fails immediately with another
    // usage limit, chain_count is already accurately tracked across restarts.
    this.db
      .prepare(
        `INSERT OR IGNORE INTO conversation_usage_limit_chains
         (target_turn_id,conversation_id,source_session_id,root_session_id,chain_index,created_at)
         VALUES(?,?,?,?,?,?)`,
      )
      .run(
        targetTurnId,
        cut.conversationId,
        cut.sourceSessionId,
        rootSessionId,
        nextChainIndex,
        new Date(now).toISOString(),
      );

    try {
      await this.ports.send({
        conversation_id: cut.conversationId,
        id: targetTurnId,
        idempotency_key: idempotencyKey,
        text: USAGE_LIMIT_CONTINUE_PROMPT,
        expected_revision: currentConv.revision,
      });
      this.attempts.delete(cut.sourceSessionId);
      this.emitIfChanged(cut.conversationId, null);
      return true;
    } catch (error) {
      const safe = publicError(error);
      const turnRecorded = !!this.db
        .prepare('SELECT 1 FROM conversation_turns WHERE id=?')
        .get(targetTurnId);
      if (!turnRecorded) {
        this.db.prepare('DELETE FROM conversation_usage_limit_chains WHERE target_turn_id=?').run(targetTurnId);
      }
      if (safe.code === 'BUSY' || safe.code === 'CONFLICT' || safe.code === 'VERSION_CONFLICT') {
        return false;
      }
      const attempt = this.attempts.get(cut.sourceSessionId) ?? {
        count: 0,
        lastAt: 0,
        unconfirmed: false,
      };
      attempt.lastAt = this.now();
      if (!turnRecorded && PRE_DISPATCH_ERROR_CODES.has(safe.code)) {
        attempt.count += 1;
      } else {
        // Uncertain delivery: halt auto-continue for this cut rather than risk duplicate sends.
        attempt.unconfirmed = true;
      }
      this.attempts.set(cut.sourceSessionId, attempt);
      this.emitIfChanged(cut.conversationId, this.state(cut.conversationId));
      return false;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.reconciling?.catch(() => {});
  }
}
