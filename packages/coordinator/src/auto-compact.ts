import type { AutoCompactOption } from '../../agent-host/src/inference-options.ts';
import type { DashboardUpdate } from '../../contracts/src/dashboard.ts';

export interface AutoCompactReading {
  enabled: boolean;
  threshold_tokens: number | null;
  source: 'native' | 'host';
  ineffective?: boolean;
  pending_restart?: boolean;
}

export type AutoCompactTriggerFn = (input: {
  conversation_id: string;
  session_id: string;
  threshold_tokens: number;
  used_tokens: number;
  idempotency_key: string;
}) => Promise<void>;

interface ConversationAutoCompactState {
  /** Threshold key (`window:200000`) that last proved ineffective after compaction. */
  ineffective_key: string | null;
  /** Session IDs for which host auto-compact has already been triggered (prevents duplicate fires). */
  triggered_sessions: Set<string>;
  /** Currently in-flight auto-compact key, if any. */
  in_flight_key: string | null;
  /** Threshold key pending post-compact effectiveness check once next reading arrives. */
  pending_check: {
    threshold_key: string;
    threshold_tokens: number;
    pre_tokens: number;
  } | null;
}

export function autoCompactKey(option: AutoCompactOption | null | undefined): string {
  if (!option || option.mode === 'default') return 'default';
  if (option.mode === 'off') return 'off';
  return `window:${Math.round(option.window_tokens ?? 0)}`;
}

export function sameAutoCompactOption(
  a: AutoCompactOption | null | undefined,
  b: AutoCompactOption | null | undefined,
): boolean {
  return autoCompactKey(a) === autoCompactKey(b);
}

/**
 * Determines whether the provider natively enforces the requested `auto_compact` setting
 * for the current resident runtime without needing Coordinator host-side compaction.
 */
export function isNativelyAutoCompacted(
  provider: DashboardUpdate['provider'] | null,
  configured: AutoCompactOption | null | undefined,
  runtimeLaunchedWith?: AutoCompactOption | null,
  hasActiveRuntime = false,
): { native: boolean; pending_restart: boolean } {
  if (!configured || configured.mode === 'default' || configured.mode === 'off') {
    const mismatch =
      hasActiveRuntime &&
      (provider === 'claude' || provider === 'codex') &&
      !sameAutoCompactOption(configured, runtimeLaunchedWith);
    return { native: true, pending_restart: mismatch };
  }
  // Custom thresholds are enforced by the host for every provider.
  return { native: false, pending_restart: false };
}

/**
 * Per-conversation Coordinator host-side auto-compact state machine.
 *
 * Guarantees:
 * - Never fires when `mode` is `'default'` or `'off'`.
 * - Never recursively compacts a compact turn.
 * - Triggers only after a normal user turn finishes idle AND `used_tokens >= threshold * 0.95`.
 * - Circuit breaker: if post-compaction usage remains `>= threshold`, sets `ineffective` and halts
 *   automatic triggers until the user changes threshold or runs manual compaction.
 */
export class AutoCompactController {
  private readonly states = new Map<string, ConversationAutoCompactState>();
  private readonly triggerCompact: AutoCompactTriggerFn;
  private readonly triggerRatio: number;

  constructor(options: { triggerCompact: AutoCompactTriggerFn; triggerRatio?: number }) {
    this.triggerCompact = options.triggerCompact;
    this.triggerRatio = options.triggerRatio ?? 0.95;
  }

  private stateFor(conversationId: string): ConversationAutoCompactState {
    let state = this.states.get(conversationId);
    if (!state) {
      state = {
        ineffective_key: null,
        triggered_sessions: new Set(),
        in_flight_key: null,
        pending_check: null,
      };
      this.states.set(conversationId, state);
    }
    return state;
  }

  describe(input: {
    conversationId: string;
    provider: DashboardUpdate['provider'] | null;
    configured: AutoCompactOption | null | undefined;
    runtimeLaunchedWith?: AutoCompactOption | null;
    hasActiveRuntime?: boolean;
    nativeReported?: AutoCompactReading;
  }): AutoCompactReading {
    const state = this.states.get(input.conversationId);
    const key = autoCompactKey(input.configured);
    const ineffective = !!state && state.ineffective_key === key && key.startsWith('window:');
    const { native, pending_restart } = isNativelyAutoCompacted(
      input.provider,
      input.configured,
      input.runtimeLaunchedWith,
      input.hasActiveRuntime ?? false,
    );

    if (input.configured?.mode === 'off') {
      return {
        enabled: false,
        threshold_tokens: null,
        source: input.provider === 'claude' || input.provider === 'codex' ? 'native' : 'host',
        ...(pending_restart ? { pending_restart: true } : {}),
      };
    }
    if (
      input.configured?.mode === 'window' &&
      typeof input.configured.window_tokens === 'number' &&
      input.configured.window_tokens >= 16_000
    ) {
      return {
        enabled: true,
        threshold_tokens: Math.round(input.configured.window_tokens),
        source: native ? 'native' : 'host',
        ...(ineffective ? { ineffective: true } : {}),
        ...(pending_restart ? { pending_restart: true } : {}),
      };
    }
    if (input.nativeReported) {
      return {
        ...input.nativeReported,
        ...(pending_restart ? { pending_restart: true } : {}),
      };
    }
    return {
      enabled: input.provider === 'claude' || input.provider === 'codex',
      threshold_tokens: null,
      source: input.provider === 'claude' || input.provider === 'codex' ? 'native' : 'host',
      ...(pending_restart ? { pending_restart: true } : {}),
    };
  }

  onOptionsChanged(conversationId: string, nextOption: AutoCompactOption | null | undefined): void {
    const state = this.states.get(conversationId);
    if (!state) return;
    const nextKey = autoCompactKey(nextOption);
    if (state.ineffective_key && state.ineffective_key !== nextKey) {
      state.ineffective_key = null;
    }
    state.pending_check = null;
  }

  onManualCompact(conversationId: string): void {
    const state = this.states.get(conversationId);
    if (!state) return;
    state.ineffective_key = null;
    state.pending_check = null;
  }

  observePostCompactUsage(conversationId: string, usedTokens: number | null): void {
    const state = this.states.get(conversationId);
    if (!state?.pending_check || usedTokens === null) return;
    const check = state.pending_check;
    state.pending_check = null;
    if (usedTokens >= check.threshold_tokens) {
      state.ineffective_key = check.threshold_key;
    } else {
      state.ineffective_key = null;
    }
  }

  async onTurnSucceeded(input: {
    conversationId: string;
    sessionId: string;
    provider: DashboardUpdate['provider'] | null;
    configured: AutoCompactOption | null | undefined;
    runtimeLaunchedWith?: AutoCompactOption | null;
    hasActiveRuntime?: boolean;
    usedTokens: number | null;
    isCompactTurn?: boolean;
    isIdle: boolean;
  }): Promise<{ triggered: boolean; reason?: string }> {
    if (input.isCompactTurn) {
      this.observePostCompactUsage(input.conversationId, input.usedTokens);
      return { triggered: false, reason: 'compact_turn' };
    }
    if (!input.isIdle) return { triggered: false, reason: 'not_idle' };
    if (
      !input.configured ||
      input.configured.mode !== 'window' ||
      typeof input.configured.window_tokens !== 'number' ||
      input.configured.window_tokens < 16_000
    ) {
      return { triggered: false, reason: 'not_window_mode' };
    }
    const { native } = isNativelyAutoCompacted(
      input.provider,
      input.configured,
      input.runtimeLaunchedWith,
      input.hasActiveRuntime ?? false,
    );
    if (native) return { triggered: false, reason: 'native_handled' };
    if (input.usedTokens === null || !Number.isFinite(input.usedTokens)) {
      return { triggered: false, reason: 'usage_unavailable' };
    }

    const threshold = Math.round(input.configured.window_tokens);
    const key = autoCompactKey(input.configured);
    const state = this.stateFor(input.conversationId);
    if (state.ineffective_key === key) {
      return { triggered: false, reason: 'compact_ineffective' };
    }
    if (state.in_flight_key) {
      return { triggered: false, reason: 'in_flight' };
    }
    if (state.triggered_sessions.has(input.sessionId)) {
      return { triggered: false, reason: 'already_triggered' };
    }
    const triggerAt = Math.floor(threshold * this.triggerRatio);
    if (input.usedTokens < triggerAt) {
      return { triggered: false, reason: 'below_threshold' };
    }

    state.triggered_sessions.add(input.sessionId);
    if (state.triggered_sessions.size > 64) {
      const oldest = state.triggered_sessions.values().next().value;
      if (oldest) state.triggered_sessions.delete(oldest);
    }
    state.in_flight_key = key;
    state.pending_check = {
      threshold_key: key,
      threshold_tokens: threshold,
      pre_tokens: Math.round(input.usedTokens),
    };
    try {
      await this.triggerCompact({
        conversation_id: input.conversationId,
        session_id: input.sessionId,
        threshold_tokens: threshold,
        used_tokens: Math.round(input.usedTokens),
        idempotency_key: `autocompact:${input.sessionId}:${key}`,
      });
      return { triggered: true };
    } catch {
      state.pending_check = null;
      return { triggered: false, reason: 'trigger_failed' };
    } finally {
      if (state.in_flight_key === key) state.in_flight_key = null;
    }
  }

  deleteConversation(conversationId: string): void {
    this.states.delete(conversationId);
  }
}
