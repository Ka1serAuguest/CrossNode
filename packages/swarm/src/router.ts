import { fail } from '../../contracts/src/index.ts';
import { hash } from '../../p0-host/src/hash.ts';
import {
  SWARM_COORDINATOR_NAME,
  SWARM_DEFAULT_PAIR_HARD_CAP,
  SWARM_DELTA_KEEP_RECENT_POSTS,
  SWARM_DELTA_MAX_CHARS,
  SWARM_DELTA_MAX_POSTS,
  SWARM_FAIL_CMD_STREAK_LIMIT,
  SWARM_MAX_BODY_CHARS,
  SWARM_NON_WAKING_KINDS,
  SWARM_OSCILLATION_WINDOW_K,
  SWARM_PEER_WAKE_DEBOUNCE_MS,
  SWARM_RATE_LIMIT_MAX_WAKES,
  SWARM_RATE_LIMIT_WINDOW_MS,
  SWARM_SOFT_ROSTER_WORKER_LIMIT,
  SWARM_TEXT_ONLY_HARD_PAUSE_HOP,
  SWARM_TEXT_ONLY_SOFT_WARN_HOP,
  swarmBoardPostInputSchema,
} from './contracts.ts';
import type {
  SwarmAttestedEvidence,
  SwarmBoardKind,
  SwarmBoardMessage,
  SwarmBoardPostInput,
  SwarmBudgetSummary,
  SwarmDeliveryReceipt,
  SwarmDeliveryStatus,
  SwarmMemberRecord,
  SwarmMessagePriority,
  SwarmOscillationRecord,
} from './contracts.ts';
import {
  SwarmStore,
  adaptiveEpochWakeLimit as storeAdaptiveEpochWakeLimit,
  computeSwarmBudgetSummary,
} from './store.ts';
import { formatSwarmMemberErrorSummary, sanitizeSwarmMemberError } from './member-error.ts';

export function adaptiveEpochWakeLimit(activeWorkers: number): number {
  return storeAdaptiveEpochWakeLimit(activeWorkers);
}

export function canonicalPairKey(memberA: string, memberB: string): string {
  return memberA <= memberB ? `${memberA}|${memberB}` : `${memberB}|${memberA}`;
}

export function computeWakeDebounceMs(
  kind: SwarmBoardKind,
  isUserOrBrief = false,
  priority: SwarmMessagePriority = 'normal',
): number {
  if (isUserOrBrief || kind === 'brief' || priority === 'urgent') return 0;
  return SWARM_PEER_WAKE_DEBOUNCE_MS;
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeXmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function singleLinePreview(body: string, maxChars = 120): string {
  const collapsed = body.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1)}…`;
}

function formatAttestedEvidenceXml(evidence: SwarmAttestedEvidence): string {
  const ops = evidence.operations
    .map((op) => {
      const attrs = [
        `op_id="${escapeXmlAttr(op.op_id)}"`,
        `tool="${escapeXmlAttr(op.tool)}"`,
        `status="${escapeXmlAttr(op.status)}"`,
      ];
      if (op.exit_code !== undefined && op.exit_code !== null) {
        attrs.push(`exit_code="${op.exit_code}"`);
      }
      if (op.timed_out) attrs.push('timed_out="true"');
      if (op.cancelled) attrs.push('cancelled="true"');
      if (op.reconciled) attrs.push('reconciled="true"');
      return `      <operation ${attrs.join(' ')} />`;
    })
    .join('\n');

  const changed =
    evidence.changed_paths.length > 0
      ? `      <changed_paths>${escapeXmlText(evidence.changed_paths.join(', '))}</changed_paths>\n`
      : '';

  const attrs = [
    'trust="host_attested"',
    `stale_against_current_tree="${evidence.stale_against_current_tree ? 'true' : 'false'}"`,
  ];
  if (evidence.checkout_id) attrs.push(`checkout_id="${escapeXmlAttr(evidence.checkout_id)}"`);
  if (evidence.head_oid) attrs.push(`head_oid="${escapeXmlAttr(evidence.head_oid)}"`);
  if (evidence.tree_oid) attrs.push(`tree_oid="${escapeXmlAttr(evidence.tree_oid)}"`);
  if (evidence.captured_at) attrs.push(`captured_at="${escapeXmlAttr(evidence.captured_at)}"`);

  const inner = `${changed}${ops ? `${ops}\n` : ''}`;
  if (!inner) return `    <host_attested_evidence ${attrs.join(' ')} />`;
  return `    <host_attested_evidence ${attrs.join(' ')}>\n${inner}    </host_attested_evidence>`;
}

export interface SwarmBoardRouterOptions {
  pairHardCap?: number;
  textOnlySoftWarnHop?: number;
  textOnlyHardPauseHop?: number;
  oscillationWindowK?: number;
  failCmdStreakLimit?: number;
  rateLimitWindowMs?: number;
  rateLimitMaxWakes?: number;
  nowMs?: () => number;
}

export interface SwarmRoutePostOptions {
  had_external_evidence?: boolean;
  is_user_origin?: boolean;
}

export interface SwarmPlannedWake {
  member_name: string;
  wake_seq: number;
  debounce_ms: number;
  priority: SwarmMessagePriority;
  soft_warnings: string[];
}

export interface SwarmCircuitBreakerEvent {
  pair_key: string;
  reason: 'PING_PONG_TEXT_ONLY' | 'WRITE_EXEC_OSCILLATION' | 'PAIR_HARD_CAP' | 'EPOCH_WAKE_BUDGET_EXHAUSTED';
  escalated_to: string | null;
  converge_or_ask_user: boolean;
  system_message: SwarmBoardMessage | null;
  detail: string;
}

export interface SwarmRoutePostResult {
  message: SwarmBoardMessage;
  replayed: boolean;
  receipts: SwarmDeliveryReceipt[];
  wakes: SwarmPlannedWake[];
  soft_warnings: string[];
  circuit_breakers: SwarmCircuitBreakerEvent[];
  budget: SwarmBudgetSummary;
}

export interface SwarmTurnOutcomeInput {
  turn_seq?: number;
  tree_hash?: string | null;
  fail_cmd_signature?: string | null;
  had_external_evidence: boolean;
  peer_name?: string | null;
}

export interface SwarmTurnOutcomeResult {
  record: SwarmOscillationRecord;
  oscillation_detected: boolean;
  reason: 'WRITE_EXEC_OSCILLATION' | null;
  detail: string | null;
  paused_pair_key: string | null;
  converge_or_ask_user: boolean;
  circuit_breaker_message: SwarmBoardMessage | null;
}

export interface SwarmWakeDeltaWorkspaceInfo {
  checkout_id: string;
  is_git: boolean;
  dirty: boolean;
  worktree_available: boolean;
}

export interface SwarmWakeDeltaOptions {
  from_seq?: number;
  to_seq?: number;
  soft_warnings?: string[];
  max_chars?: number;
  max_posts?: number;
  mailbox_first?: boolean;
  workspace?: SwarmWakeDeltaWorkspaceInfo | null;
}

export interface SwarmWakeDeltaEnvelope {
  xml: string;
  from_seq: number;
  to_seq: number;
  message_count: number;
  kept_verbatim_count: number;
  folded_count: number;
  compacted: boolean;
  warnings: string[];
  messages: SwarmBoardMessage[];
}

export interface SwarmPiggybackDelta extends SwarmWakeDeltaEnvelope {
  previous_delivered_seq: number;
  new_delivered_seq: number;
}

/** Deterministic message board router, 3-layer anti-loop engine, and delta envelope builder. */
export class SwarmBoardRouter {
  readonly store: SwarmStore;
  private readonly pairHardCap: number;
  private readonly textOnlySoftWarnHop: number;
  private readonly textOnlyHardPauseHop: number;
  private readonly oscillationWindowK: number;
  private readonly failCmdStreakLimit: number;
  private readonly rateLimitWindowMs: number;
  private readonly rateLimitMaxWakes: number;
  private readonly nowMs: () => number;
  private readonly wakeTimestamps = new Map<string, number[]>();

  constructor(store: SwarmStore, options: SwarmBoardRouterOptions = {}) {
    this.store = store;
    this.pairHardCap = options.pairHardCap ?? SWARM_DEFAULT_PAIR_HARD_CAP;
    this.textOnlySoftWarnHop = options.textOnlySoftWarnHop ?? SWARM_TEXT_ONLY_SOFT_WARN_HOP;
    this.textOnlyHardPauseHop = options.textOnlyHardPauseHop ?? SWARM_TEXT_ONLY_HARD_PAUSE_HOP;
    this.oscillationWindowK = options.oscillationWindowK ?? SWARM_OSCILLATION_WINDOW_K;
    this.failCmdStreakLimit = options.failCmdStreakLimit ?? SWARM_FAIL_CMD_STREAK_LIMIT;
    this.rateLimitWindowMs = options.rateLimitWindowMs ?? SWARM_RATE_LIMIT_WINDOW_MS;
    this.rateLimitMaxWakes = options.rateLimitMaxWakes ?? SWARM_RATE_LIMIT_MAX_WAKES;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  routePost(
    swarmId: string,
    senderName: string | null,
    input: SwarmBoardPostInput,
    options: SwarmRoutePostOptions = {},
  ): SwarmRoutePostResult {
    if (typeof input.body === 'string' && input.body.length > SWARM_MAX_BODY_CHARS) {
      fail(
        'INVALID_REQUEST',
        `Board message body exceeds maximum length of ${SWARM_MAX_BODY_CHARS} characters.`,
      );
    }
    const parsed = swarmBoardPostInputSchema.parse(input);

    // Check for idempotent replay BEFORE mutating loop edges, wake counts, or rate limiter state.
    const existing = this.store.findBoardMessageByIdempotency(
      swarmId,
      senderName,
      parsed.idempotency_key,
    );
    if (existing) {
      const replayed = this.store.appendBoardMessage(swarmId, senderName, parsed);
      const swarm = this.store.getSwarm(swarmId);
      return {
        message: replayed.message,
        replayed: true,
        receipts: replayed.receipts,
        wakes: [],
        soft_warnings: [],
        circuit_breakers: [],
        budget: computeSwarmBudgetSummary(swarm),
      };
    }

    return this.store.transaction(() => {
      const swarm = this.store.getSwarm(swarmId);
      const members = this.store.listMembers(swarmId);
      const membersByName = new Map<string, SwarmMemberRecord>();
      for (const member of members) {
        membersByName.set(member.name, member);
      }

      const sender = senderName !== null ? membersByName.get(senderName) ?? null : null;
      const isPrivileged = senderName === null || (sender !== null && sender.depth === 0);
      const isNonWaking = SWARM_NON_WAKING_KINDS.has(parsed.kind);
      const isUserOrigin = Boolean(options.is_user_origin);
      const isPeerAutoRouting =
        !isNonWaking && !isUserOrigin && senderName !== null && parsed.kind !== 'brief';

      const hadExternalEvidence = this.resolveSenderExternalEvidence(
        swarmId,
        senderName,
        options.had_external_evidence,
      );

      const candidateTargets = isNonWaking
        ? []
        : this.resolveWakeTargets(parsed.mentions, senderName, membersByName, isPrivileged);

      const suppressTargets = new Map<
        string,
        { status: SwarmDeliveryStatus; reason: string }
      >();
      const targetSoftWarnings = new Map<string, string[]>();
      const globalSoftWarnings: string[] = [];
      const pendingBreakers: Array<{
        pair_key: string;
        reason: 'PING_PONG_TEXT_ONLY' | 'PAIR_HARD_CAP';
        sender: string;
        target: string;
        detail: string;
        coordinator_involved: boolean;
      }> = [];

      let projectedWakeCount = swarm.epoch_wake_count;
      let budgetExhaustedTriggered = false;
      const wakesConsumedForTargets: string[] = [];

      for (const targetName of candidateTargets) {
        const target = membersByName.get(targetName);
        if (!target) continue;
        if (
          target.member_state === 'unknown' ||
          target.member_state === 'killed' ||
          target.member_state === 'killing'
        ) {
          continue;
        }

        if (isPeerAutoRouting && senderName !== null) {
          // Layer 3: Check Epoch Total Wake Cap (skipped when mode is unlimited).
          if (swarm.wake_limit_mode !== 'unlimited' && projectedWakeCount >= swarm.epoch_wake_limit) {
            suppressTargets.set(targetName, {
              status: 'skipped_budget_exhausted',
              reason: `Epoch wake limit (${swarm.epoch_wake_limit}) exhausted; awaiting owner refill.`,
            });
            budgetExhaustedTriggered = true;
            continue;
          }

          // Layer 2A & Layer 3: Pair edge evaluation.
          const pairKey = canonicalPairKey(senderName, targetName);
          const edge = this.store.getLoopEdge(swarmId, swarm.epoch, pairKey);
          const coordinatorInvolved =
            senderName === SWARM_COORDINATOR_NAME || targetName === SWARM_COORDINATOR_NAME;

          if (edge?.paused) {
            suppressTargets.set(targetName, {
              status: 'skipped_circuit_breaker',
              reason: `Edge "${pairKey}" is paused (${edge.pause_reason ?? 'CIRCUIT_BREAKER'}).`,
            });
            continue;
          }

          const nextTotalHops = (edge?.total_pair_hops ?? 0) + 1;
          const nextTextOnlyStreak = hadExternalEvidence ? 0 : (edge?.text_only_streak ?? 0) + 1;

          if (nextTotalHops >= this.pairHardCap) {
            this.store.upsertLoopEdge(swarmId, swarm.epoch, pairKey, {
              text_only_streak: nextTextOnlyStreak,
              total_pair_hops: nextTotalHops,
              paused: true,
              pause_reason: 'PAIR_HARD_CAP',
            });
            suppressTargets.set(targetName, {
              status: 'skipped_circuit_breaker',
              reason: `PAIR_HARD_CAP reached (${nextTotalHops}/${this.pairHardCap}) for pair "${pairKey}".`,
            });
            pendingBreakers.push({
              pair_key: pairKey,
              reason: 'PAIR_HARD_CAP',
              sender: senderName,
              target: targetName,
              detail: `Pair ${pairKey} reached hard cap of ${this.pairHardCap} automatic hops in epoch ${swarm.epoch}.`,
              coordinator_involved: coordinatorInvolved,
            });
            continue;
          }

          if (!hadExternalEvidence && nextTextOnlyStreak >= this.textOnlyHardPauseHop) {
            this.store.upsertLoopEdge(swarmId, swarm.epoch, pairKey, {
              text_only_streak: nextTextOnlyStreak,
              total_pair_hops: nextTotalHops,
              paused: true,
              pause_reason: 'PING_PONG_TEXT_ONLY',
            });
            suppressTargets.set(targetName, {
              status: 'skipped_circuit_breaker',
              reason: `PING_PONG_TEXT_ONLY triggered after ${nextTextOnlyStreak} consecutive text-only hops on "${pairKey}".`,
            });
            pendingBreakers.push({
              pair_key: pairKey,
              reason: 'PING_PONG_TEXT_ONLY',
              sender: senderName,
              target: targetName,
              detail: `Pair ${pairKey} exchanged ${nextTextOnlyStreak} consecutive posts without external tool evidence.`,
              coordinator_involved: coordinatorInvolved,
            });
            continue;
          }

          this.store.upsertLoopEdge(swarmId, swarm.epoch, pairKey, {
            text_only_streak: nextTextOnlyStreak,
            total_pair_hops: nextTotalHops,
            paused: false,
            pause_reason: null,
          });

          if (!hadExternalEvidence && nextTextOnlyStreak === this.textOnlySoftWarnHop) {
            const warning = `Soft convergence warning: pair ${pairKey} has ${nextTextOnlyStreak} consecutive text-only hops without new external evidence (pauses at ${this.textOnlyHardPauseHop}). Gather concrete evidence or converge.`;
            globalSoftWarnings.push(warning);
            const list = targetSoftWarnings.get(targetName) ?? [];
            list.push(warning);
            targetSoftWarnings.set(targetName, list);
          }

          // Layer 3: Per-member 60s sliding wake rate limiter.
          if (this.isRateLimited(swarmId, targetName)) {
            suppressTargets.set(targetName, {
              status: 'skipped_rate_limited',
              reason: `Member "${targetName}" exceeded wake rate limit (${this.rateLimitMaxWakes} wakes per ${Math.round(this.rateLimitWindowMs / 1000)}s).`,
            });
            continue;
          }
        }

        if (target.member_state !== 'working') {
          projectedWakeCount += 1;
          wakesConsumedForTargets.push(targetName);
        }
      }

      const appendResult = this.store.appendBoardMessage(swarmId, senderName, parsed, {
        suppressTargets,
        unblockWaitingForUser: isUserOrigin,
      });

      const actualQueuedByTarget = new Map<string, number>();
      for (const receipt of appendResult.receipts) {
        if (receipt.status === 'queued' && receipt.wake_seq !== undefined) {
          actualQueuedByTarget.set(receipt.target_name, receipt.wake_seq);
        }
      }

      const isAutonomousSystemFallback =
        !isNonWaking && !isUserOrigin && senderName === null && parsed.kind === 'system_fallback';

      let wakesConsumed = 0;
      const nowMs = this.nowMs();
      for (const targetName of wakesConsumedForTargets) {
        const wakeSeq = actualQueuedByTarget.get(targetName);
        if (wakeSeq === undefined) continue;
        if (isPeerAutoRouting) {
          wakesConsumed += 1;
          this.recordWakeTimestamp(swarmId, targetName, nowMs);
          this.store.markMemberWakeCounted(swarmId, targetName, wakeSeq);
        } else if (isAutonomousSystemFallback) {
          wakesConsumed += 1;
          this.store.markMemberWakeCounted(swarmId, targetName, wakeSeq);
        }
      }

      if (isUserOrigin || (senderName === null && parsed.kind === 'directive')) {
        for (const receipt of appendResult.receipts) {
          if (
            (receipt.status === 'queued' || receipt.status === 'deferred_working') &&
            receipt.wake_seq !== undefined
          ) {
            this.store.markMemberWakeCounted(swarmId, receipt.target_name, receipt.wake_seq);
          }
        }
      }

      const updatedSwarm =
        wakesConsumed > 0
          ? this.store.incrementEpochWakeCount(swarmId, wakesConsumed)
          : this.store.getSwarm(swarmId);

      const budget = computeSwarmBudgetSummary(updatedSwarm);
      if (budget.warning_80pct) {
        globalSoftWarnings.push(
          `Epoch wake budget warning: ${budget.wake_count}/${budget.wake_limit} automatic wakes used (${Math.round(budget.utilization_ratio * 100)}%).`,
        );
      }

      const debounceMs = computeWakeDebounceMs(
        appendResult.message.kind,
        isUserOrigin || (senderName === null && parsed.kind === 'directive'),
        appendResult.message.priority,
      );

      const wakes: SwarmPlannedWake[] = appendResult.receipts
        .filter((receipt) => receipt.status === 'queued' && receipt.wake_seq !== undefined)
        .map((receipt) => {
          const perTarget = [...(targetSoftWarnings.get(receipt.target_name) ?? [])];
          if (budget.warning_80pct) {
            perTarget.push(
              `Epoch wake budget is at ${budget.wake_count}/${budget.wake_limit} (>=80%).`,
            );
          }
          return {
            member_name: receipt.target_name,
            wake_seq: receipt.wake_seq!,
            debounce_ms: debounceMs,
            priority: appendResult.message.priority,
            soft_warnings: perTarget,
          };
        });

      const circuitBreakers: SwarmCircuitBreakerEvent[] = [];

      for (const breaker of pendingBreakers) {
        const escalateMentions =
          breaker.coordinator_involved || !membersByName.has(SWARM_COORDINATOR_NAME)
            ? [SWARM_COORDINATOR_NAME]
            : [SWARM_COORDINATOR_NAME];
        const actionNote = breaker.coordinator_involved
          ? 'Coordinator is part of the paused pair: converge directly or transition to waiting_for_user to ask the owner.'
          : 'Escalated to Coordinator to intervene, redirect, or summarize.';
        const cbKey = this.makeSystemKey(
          `cb_${appendResult.message.seq}_${breaker.reason}_${breaker.pair_key}`,
        );
        const cbPost = this.store.appendBoardMessage(swarmId, null, {
          idempotency_key: cbKey,
          kind: 'circuit_breaker',
          body: `[Circuit Breaker: ${breaker.reason}] ${breaker.detail} ${actionNote}`,
          mentions: membersByName.has(SWARM_COORDINATOR_NAME) ? escalateMentions : [],
          priority: 'normal',
          reply_to_seq: appendResult.message.seq,
          artifact_ids: [],
          evidence_op_ids: [],
        });

        circuitBreakers.push({
          pair_key: breaker.pair_key,
          reason: breaker.reason,
          escalated_to: membersByName.has(SWARM_COORDINATOR_NAME) ? SWARM_COORDINATOR_NAME : null,
          converge_or_ask_user: breaker.coordinator_involved,
          system_message: cbPost.message,
          detail: breaker.detail,
        });

        for (const receipt of cbPost.receipts) {
          if (
            (receipt.status === 'queued' || receipt.status === 'deferred_working') &&
            receipt.wake_seq !== undefined
          ) {
            this.store.markMemberWakeCounted(swarmId, receipt.target_name, receipt.wake_seq);
          }
          if (receipt.status === 'queued' && receipt.wake_seq !== undefined) {
            wakes.push({
              member_name: receipt.target_name,
              wake_seq: receipt.wake_seq,
              debounce_ms: 0,
              priority: 'normal',
              soft_warnings: [breaker.detail],
            });
          }
        }
      }

      if (budgetExhaustedTriggered || (isPeerAutoRouting && budget.exhausted)) {
        const currentSwarm = this.store.getSwarm(swarmId);
        const alreadyExhausted =
          currentSwarm.status === 'needs_attention' &&
          currentSwarm.attention_reason === 'EPOCH_WAKE_BUDGET_EXHAUSTED';

        let budgetSystemMessage: SwarmBoardMessage | null = null;
        if (!alreadyExhausted) {
          this.store.setSwarmAttention(swarmId, 'EPOCH_WAKE_BUDGET_EXHAUSTED');
          const budgetMsg = this.store.appendBoardMessage(swarmId, null, {
            idempotency_key: this.makeSystemKey(
              `cb_budget_${currentSwarm.epoch}_${appendResult.message.seq}`,
            ),
            kind: 'circuit_breaker',
            body: `[Circuit Breaker: EPOCH_WAKE_BUDGET_EXHAUSTED] Epoch ${currentSwarm.epoch} reached its automatic wake limit (${updatedSwarm.epoch_wake_count}/${updatedSwarm.epoch_wake_limit}). Automatic peer wakes are paused pending owner budget refill or a new epoch.`,
            mentions: [],
            priority: 'normal',
            reply_to_seq: appendResult.message.seq,
            artifact_ids: [],
            evidence_op_ids: [],
          });
          budgetSystemMessage = budgetMsg.message;
        }

        circuitBreakers.push({
          pair_key: '*',
          reason: 'EPOCH_WAKE_BUDGET_EXHAUSTED',
          escalated_to: null,
          converge_or_ask_user: true,
          system_message: budgetSystemMessage,
          detail: `Epoch ${currentSwarm.epoch} exhausted wake limit (${updatedSwarm.epoch_wake_count}/${updatedSwarm.epoch_wake_limit}).`,
        });
      }

      return {
        message: appendResult.message,
        replayed: appendResult.replayed,
        receipts: appendResult.receipts,
        wakes,
        soft_warnings: globalSoftWarnings,
        circuit_breakers: circuitBreakers,
        budget: computeSwarmBudgetSummary(this.store.getSwarm(swarmId)),
      };
    });
  }

  recordTurnOutcome(
    swarmId: string,
    memberName: string,
    outcome: SwarmTurnOutcomeInput,
  ): SwarmTurnOutcomeResult {
    return this.store.transaction(() => {
      const swarm = this.store.getSwarm(swarmId);
      const record = this.store.recordTurnOscillation(swarmId, memberName, {
        turn_seq: outcome.turn_seq,
        tree_hash: outcome.tree_hash ?? null,
        fail_cmd_signature: outcome.fail_cmd_signature ?? null,
        had_external_evidence: outcome.had_external_evidence,
      });

      const windowSize = Math.max(this.oscillationWindowK, this.failCmdStreakLimit);
      const recent = this.store.recentOscillations(swarmId, memberName, windowSize);
      const treeWindow = recent.slice(0, this.oscillationWindowK);

      let oscillationDetail: string | null = null;

      // Condition 1: tree_hash revisits an earlier state in the last K turns (X -> Y -> X).
      const currentTree = treeWindow[0]?.tree_hash ?? null;
      if (currentTree !== null && treeWindow.length >= 3) {
        for (let idx = 2; idx < treeWindow.length; idx += 1) {
          if (treeWindow[idx]?.tree_hash !== currentTree) continue;
          let sawDifferentIntermediate = false;
          for (let mid = 1; mid < idx; mid += 1) {
            const midHash = treeWindow[mid]?.tree_hash ?? null;
            if (midHash !== null && midHash !== currentTree) {
              sawDifferentIntermediate = true;
              break;
            }
          }
          if (sawDifferentIntermediate) {
            oscillationDetail = `Worktree tree_hash revisited "${currentTree}" within the last ${this.oscillationWindowK} turns (X -> Y -> X state oscillation).`;
            break;
          }
        }
      }

      // Condition 2: same fail_cmd_signature repeats >= failCmdStreakLimit consecutive hops.
      if (!oscillationDetail) {
        const currentFailSig = recent[0]?.fail_cmd_signature ?? null;
        if (currentFailSig !== null) {
          let streak = 0;
          for (const entry of recent) {
            if (entry.fail_cmd_signature === currentFailSig) {
              streak += 1;
            } else {
              break;
            }
          }
          if (streak >= this.failCmdStreakLimit) {
            oscillationDetail = `Identical failing command signature "${currentFailSig}" repeated ${streak} consecutive turns (threshold ${this.failCmdStreakLimit}).`;
          }
        }
      }

      if (!oscillationDetail) {
        return {
          record,
          oscillation_detected: false,
          reason: null,
          detail: null,
          paused_pair_key: null,
          converge_or_ask_user: false,
          circuit_breaker_message: null,
        };
      }

      const peerName = outcome.peer_name ?? memberName;
      const pairKey = canonicalPairKey(memberName, peerName);
      const existingEdge = this.store.getLoopEdge(swarmId, swarm.epoch, pairKey);
      this.store.upsertLoopEdge(swarmId, swarm.epoch, pairKey, {
        text_only_streak: existingEdge?.text_only_streak ?? 0,
        total_pair_hops: existingEdge?.total_pair_hops ?? 0,
        paused: true,
        pause_reason: 'WRITE_EXEC_OSCILLATION',
      });

      const convergeOrAskUser = memberName === SWARM_COORDINATOR_NAME;
      const actionNote = convergeOrAskUser
        ? 'Coordinator hit write/exec oscillation: change approach or ask the user.'
        : 'Escalated to Coordinator to change approach, switch model, or ask the user.';

      const cbPost = this.store.appendBoardMessage(swarmId, null, {
        idempotency_key: this.makeSystemKey(`cb_osc_${memberName}_${record.turn_seq}`),
        kind: 'circuit_breaker',
        body: `[Circuit Breaker: WRITE_EXEC_OSCILLATION] Member "${memberName}": ${oscillationDetail} ${actionNote}`,
        mentions: [SWARM_COORDINATOR_NAME],
        priority: 'normal',
        artifact_ids: [],
        evidence_op_ids: [],
      });
      for (const receipt of cbPost.receipts) {
        if (
          (receipt.status === 'queued' || receipt.status === 'deferred_working') &&
          receipt.wake_seq !== undefined
        ) {
          this.store.markMemberWakeCounted(swarmId, receipt.target_name, receipt.wake_seq);
        }
      }

      return {
        record,
        oscillation_detected: true,
        reason: 'WRITE_EXEC_OSCILLATION',
        detail: oscillationDetail,
        paused_pair_key: pairKey,
        converge_or_ask_user: convergeOrAskUser,
        circuit_breaker_message: cbPost.message,
      };
    });
  }

  consumePiggybackDelta(swarmId: string, memberName: string): SwarmPiggybackDelta | null {
    return this.store.transaction(() => {
      const swarm = this.store.getSwarm(swarmId);
      const member = this.store.getMember(swarmId, memberName);
      if (swarm.board_head_seq <= member.delivered_seq) {
        return null;
      }

      const previousDelivered = member.delivered_seq;
      const envelope = this.buildWakeDeltaEnvelope(swarmId, memberName, {
        from_seq: previousDelivered + 1,
        to_seq: swarm.board_head_seq,
      });

      this.store.advanceDeliveredSeq(swarmId, memberName, swarm.board_head_seq);
      this.store.markMemberWakeCounted(swarmId, memberName, swarm.board_head_seq);
      if (envelope.messages.length === 0 || envelope.messages.every((msg) => msg.sender_name === memberName)) {
        return null;
      }
      return {
        ...envelope,
        previous_delivered_seq: previousDelivered,
        new_delivered_seq: swarm.board_head_seq,
      };
    });
  }

  buildWakeDeltaEnvelope(
    swarmId: string,
    memberName: string,
    options: SwarmWakeDeltaOptions = {},
  ): SwarmWakeDeltaEnvelope {
    const swarm = this.store.getSwarm(swarmId);
    const member = this.store.getMember(swarmId, memberName);
    const members = this.store.listMembers(swarmId);
    const activeEdges = this.store.listLoopEdges(swarmId, swarm.epoch);
    const budget = computeSwarmBudgetSummary(swarm);

    const fromSeq = options.from_seq ?? member.delivered_seq + 1;
    const toSeq = options.to_seq ?? swarm.board_head_seq;
    const maxChars = options.max_chars ?? SWARM_DELTA_MAX_CHARS;
    const maxPosts = options.max_posts ?? SWARM_DELTA_MAX_POSTS;

    const unreadMessages =
      toSeq >= fromSeq
        ? this.readAllRange(swarmId, fromSeq, toSeq)
        : [];

    const warnings: string[] = [...(options.soft_warnings ?? [])];
    if (budget.warning_80pct) {
      warnings.push(
        `Epoch wake budget warning: ${budget.wake_count}/${budget.wake_limit} automatic wakes used (>=80%).`,
      );
    }
    if (budget.exhausted) {
      warnings.push(
        `Epoch wake budget exhausted (${budget.wake_count}/${budget.wake_limit}). Automatic peer wakes are paused.`,
      );
    }
    for (const edge of activeEdges) {
      const [left, right] = edge.pair_key.split('|');
      if (left !== memberName && right !== memberName) continue;
      if (edge.paused) {
        warnings.push(
          `Loop guard paused edge ${edge.pair_key} (${edge.pause_reason ?? 'CIRCUIT_BREAKER'}).`,
        );
      } else if (edge.text_only_streak >= this.textOnlySoftWarnHop) {
        warnings.push(
          `Soft convergence warning on ${edge.pair_key}: ${edge.text_only_streak} consecutive text-only hops without new external evidence (hard pause at ${this.textOnlyHardPauseHop}).`,
        );
      }
    }

    const mailboxFirst = options.mailbox_first !== false;
    const totalBodyChars = unreadMessages.reduce((sum, msg) => sum + msg.body.length, 0);
    const needsCompaction = unreadMessages.length > maxPosts || totalBodyChars > maxChars;

    const senderBySeq = new Map<number, string | null>();
    for (const msg of unreadMessages) {
      senderBySeq.set(msg.seq, msg.sender_name);
    }
    const replyToSender = (replyToSeq: number): string | null => {
      if (replyToSeq < 1) return null;
      if (senderBySeq.has(replyToSeq)) {
        return senderBySeq.get(replyToSeq) ?? null;
      }
      const found = this.store.readBoardMessages(swarmId, {
        from_seq: replyToSeq,
        to_seq: replyToSeq,
        limit: 1,
      });
      const sender = found.messages[0]?.sender_name ?? null;
      senderBySeq.set(replyToSeq, sender);
      return sender;
    };

    const verbatimSeqs = new Set<number>();
    const recentStart = Math.max(0, unreadMessages.length - SWARM_DELTA_KEEP_RECENT_POSTS);
    for (let i = 0; i < unreadMessages.length; i += 1) {
      const msg = unreadMessages[i]!;
      if (!needsCompaction && !mailboxFirst) {
        verbatimSeqs.add(msg.seq);
        continue;
      }

      const isDirectMention =
        msg.mentions.includes(memberName) || msg.mentions.includes('all');
      const isSelf = msg.sender_name === memberName;
      const isReplyToViewer =
        msg.reply_to_seq !== null && replyToSender(msg.reply_to_seq) === memberName;
      const isSameEpoch = msg.epoch === swarm.epoch;
      const isSystemOrAlert =
        msg.sender_name === null ||
        msg.kind === 'system_notice' ||
        msg.kind === 'system_fallback' ||
        msg.kind === 'circuit_breaker' ||
        msg.kind === 'blocker';
      const isCoordinatorBroadcastOrBrief =
        msg.sender_name === SWARM_COORDINATOR_NAME &&
        (msg.kind === 'directive' || msg.kind === 'brief');
      const isAddressedToOthersOnly =
        msg.mentions.length > 0 && !isDirectMention && !isSelf && !isReplyToViewer;

      const shouldFoldByMailboxFirst =
        mailboxFirst &&
        ((isAddressedToOthersOnly && !isSystemOrAlert) ||
          (!isSameEpoch && !isDirectMention && !isReplyToViewer && !isSelf));

      if (!needsCompaction) {
        if (!shouldFoldByMailboxFirst) {
          verbatimSeqs.add(msg.seq);
        }
        continue;
      }

      const isNewest = i >= recentStart;
      if (
        !shouldFoldByMailboxFirst &&
        (isDirectMention ||
          isReplyToViewer ||
          (isNewest && !isAddressedToOthersOnly) ||
          (isSameEpoch && (isCoordinatorBroadcastOrBrief || isSystemOrAlert)))
      ) {
        verbatimSeqs.add(msg.seq);
      }
    }

    const activeMembers = members.filter((m) => m.member_state !== 'killed');
    const killedCount = members.length - activeMembers.length;
    const enrolledWorkers = this.store.countEnrolledWorkers(swarmId);
    const capacityLine = `    <capacity enrolled_workers="${enrolledWorkers}" max_concurrent_workers="${swarm.max_active_workers}" soft_roster_limit="${SWARM_SOFT_ROSTER_WORKER_LIMIT}" />`;
    const workspaceLine = options.workspace
      ? `    <workspace checkout_id="${escapeXmlAttr(options.workspace.checkout_id)}" is_git="${options.workspace.is_git ? 'true' : 'false'}" dirty="${options.workspace.dirty ? 'true' : 'false'}" worktree_available="${options.workspace.worktree_available ? 'true' : 'false'}" />`
      : '';
    const rosterOpenTag =
      killedCount > 0 ? `    <roster killed_count="${killedCount}">` : `    <roster>`;
    const rosterLines = activeMembers
      .map((m) => {
        // Only failed/unknown members carry an error summary so healthy roster lines stay byte-identical.
        const errorSummary =
          m.member_state === 'failed' || m.member_state === 'unknown'
            ? formatSwarmMemberErrorSummary(sanitizeSwarmMemberError(m.last_error))
            : null;
        const errorAttr = errorSummary ? ` error="${escapeXmlAttr(errorSummary)}"` : '';
        return `    <member name="${escapeXmlAttr(m.name)}" role="${escapeXmlAttr(m.role)}" depth="${m.depth}" provider="${escapeXmlAttr(m.provider)}" permission="${escapeXmlAttr(m.permission)}" state="${escapeXmlAttr(m.member_state)}" runtime="${escapeXmlAttr(m.runtime_state)}" checkout_id="${escapeXmlAttr(m.checkout_id)}"${errorAttr} />`;
      })
      .join('\n');

    const warningLines =
      warnings.length > 0
        ? `  <warnings>\n${warnings
            .map((warning) => `    <warning>${escapeXmlText(warning)}</warning>`)
            .join('\n')}\n  </warnings>\n`
        : '';

    let keptVerbatimCount = 0;
    let foldedCount = 0;
    const messageLines = unreadMessages
      .map((msg) => {
        const senderAttr = msg.sender_name ?? 'host_system';
        const mentionsAttr = msg.mentions.join(',');
        if (verbatimSeqs.has(msg.seq)) {
          keptVerbatimCount += 1;
          const attrs = [
            `seq="${msg.seq}"`,
            `sender="${escapeXmlAttr(senderAttr)}"`,
            `kind="${escapeXmlAttr(msg.kind)}"`,
            `priority="${escapeXmlAttr(msg.priority)}"`,
            `mentions="${escapeXmlAttr(mentionsAttr)}"`,
            `created_at="${escapeXmlAttr(msg.created_at)}"`,
          ];
          if (msg.sender_provider) attrs.push(`provider="${escapeXmlAttr(msg.sender_provider)}"`);
          if (msg.sender_depth !== null) attrs.push(`depth="${msg.sender_depth}"`);
          if (msg.reply_to_seq !== null) attrs.push(`reply_to_seq="${msg.reply_to_seq}"`);
          if (msg.artifact_ids.length > 0) {
            attrs.push(`artifact_ids="${escapeXmlAttr(msg.artifact_ids.join(','))}"`);
          }

          const bodyTag =
            msg.sender_name === null
              ? `    <system>${escapeXmlText(msg.body)}</system>`
              : `    <body>${escapeXmlText(msg.body)}</body>`;
          const evidenceTag = msg.attested_evidence
            ? `\n${formatAttestedEvidenceXml(msg.attested_evidence)}`
            : '';

          return `  <post ${attrs.join(' ')}>\n${bodyTag}${evidenceTag}\n  </post>`;
        }

        foldedCount += 1;
        return `  <folded_post seq="${msg.seq}" sender="${escapeXmlAttr(senderAttr)}" kind="${escapeXmlAttr(msg.kind)}" mentions="${escapeXmlAttr(mentionsAttr)}" preview="${escapeXmlAttr(singleLinePreview(msg.body))}" note="Use swarm_read_board to inspect full text" />`;
      })
      .join('\n');

    const compacted = foldedCount > 0;
    const xml = [
      `<swarm_board_delta swarm_id="${escapeXmlAttr(swarm.id)}" epoch="${swarm.epoch}" viewer="${escapeXmlAttr(memberName)}" from_seq="${fromSeq}" to_seq="${toSeq}" compacted="${compacted ? 'true' : 'false'}">`,
      `  <control>`,
      `    <budget epoch="${budget.epoch}" mode="${budget.wake_limit_mode}" unlimited="${budget.unlimited ? 'true' : 'false'}" wake_count="${budget.wake_count}" wake_limit="${budget.wake_limit}" remaining="${budget.remaining}" warning_80pct="${budget.warning_80pct ? 'true' : 'false'}" exhausted="${budget.exhausted ? 'true' : 'false'}" />`,
      capacityLine,
      workspaceLine,
      rosterOpenTag,
      rosterLines,
      `    </roster>`,
      `  </control>`,
      warningLines.trimEnd(),
      `  <messages>`,
      messageLines,
      `  </messages>`,
      `</swarm_board_delta>`,
    ]
      .filter((line) => line.length > 0)
      .join('\n');

    return {
      xml,
      from_seq: fromSeq,
      to_seq: toSeq,
      message_count: unreadMessages.length,
      kept_verbatim_count: keptVerbatimCount,
      folded_count: foldedCount,
      compacted,
      warnings,
      messages: unreadMessages,
    };
  }

  handleSilentTurnEnd(
    swarmId: string,
    memberName: string,
    finalAssistantText: string,
    wakeOriginMember?: string | null,
    idempotencyKey?: string,
  ): SwarmRoutePostResult {
    return this.store.transaction(() => {
      const swarm = this.store.getSwarm(swarmId);
      const member = this.store.getMember(swarmId, memberName);
      const members = this.store.listMembers(swarmId);
      const membersByName = new Map(members.map((m) => [m.name, m]));

      const mentions: string[] = [];
      const isValidNotifyTarget = (candidate: string | null | undefined): candidate is string => {
        if (!candidate || candidate === memberName) return false;
        const target = membersByName.get(candidate);
        if (!target) return false;
        return (
          target.member_state !== 'killed' &&
          target.member_state !== 'killing' &&
          target.member_state !== 'unknown'
        );
      };

      if (isValidNotifyTarget(wakeOriginMember)) {
        mentions.push(wakeOriginMember);
      } else if (isValidNotifyTarget(member.spawned_by)) {
        mentions.push(member.spawned_by);
      } else if (isValidNotifyTarget(SWARM_COORDINATOR_NAME)) {
        mentions.push(SWARM_COORDINATOR_NAME);
      }

      const trimmed = finalAssistantText.trim();
      const prefix = `[Host system_fallback: member "${memberName}" ended its turn without calling swarm_post]\n\n`;
      const payloadText =
        trimmed.length > 0 ? trimmed : '[Silent turn ended with empty assistant output]';
      const maxPayloadChars = Math.max(1, SWARM_MAX_BODY_CHARS - prefix.length);
      const body =
        payloadText.length <= maxPayloadChars
          ? `${prefix}${payloadText}`
          : `${prefix}${payloadText.slice(0, maxPayloadChars - 1)}…`;

      const idemKey =
        idempotencyKey ??
        this.makeSystemKey(`silent_fallback_${memberName}_${swarm.board_head_seq}`);

      return this.routePost(
        swarmId,
        null,
        {
          idempotency_key: idemKey,
          kind: 'system_fallback',
          body,
          mentions,
          priority: 'normal',
          artifact_ids: [],
          evidence_op_ids: [],
        },
        { is_user_origin: false },
      );
    });
  }

  resetEdge(swarmId: string, memberA: string, memberB: string): void {
    const swarm = this.store.getSwarm(swarmId);
    this.store.resetLoopEdge(swarmId, swarm.epoch, canonicalPairKey(memberA, memberB));
  }

  clearRateLimitState(swarmId?: string, memberName?: string): void {
    if (!swarmId) {
      this.wakeTimestamps.clear();
      return;
    }
    if (memberName) {
      this.wakeTimestamps.delete(this.rateLimitKey(swarmId, memberName));
      return;
    }
    const prefix = `${swarmId}|`;
    for (const key of this.wakeTimestamps.keys()) {
      if (key.startsWith(prefix)) this.wakeTimestamps.delete(key);
    }
  }

  private resolveSenderExternalEvidence(
    swarmId: string,
    senderName: string | null,
    explicitFlag: boolean | undefined,
  ): boolean {
    if (explicitFlag !== undefined) return explicitFlag;
    if (senderName === null) return true;
    const latest = this.store.recentOscillations(swarmId, senderName, 1)[0];
    return latest ? latest.had_external_evidence : true;
  }

  private resolveWakeTargets(
    mentions: string[],
    senderName: string | null,
    membersByName: Map<string, SwarmMemberRecord>,
    isPrivileged: boolean,
  ): string[] {
    const resolved: string[] = [];
    const seen = new Set<string>();
    const add = (name: string) => {
      if (name === senderName || seen.has(name)) return;
      seen.add(name);
      resolved.push(name);
    };

    for (const target of mentions) {
      if (target === 'all') {
        if (!isPrivileged) continue;
        for (const member of membersByName.values()) {
          if (member.name === senderName) continue;
          if (member.member_state === 'killed' || member.member_state === 'killing') continue;
          add(member.name);
        }
      } else {
        add(target);
      }
    }
    return resolved;
  }

  private readAllRange(swarmId: string, fromSeq: number, toSeq: number): SwarmBoardMessage[] {
    const all: SwarmBoardMessage[] = [];
    let cursor = fromSeq;
    while (cursor <= toSeq) {
      const page = this.store.readBoardMessages(swarmId, {
        from_seq: cursor,
        to_seq: toSeq,
        limit: 200,
      });
      if (page.messages.length === 0) break;
      all.push(...page.messages);
      const lastSeq = page.messages[page.messages.length - 1]!.seq;
      if (!page.has_more || lastSeq >= toSeq) break;
      cursor = lastSeq + 1;
    }
    return all;
  }

  private rateLimitKey(swarmId: string, memberName: string): string {
    return `${swarmId}|${memberName}`;
  }

  private isRateLimited(swarmId: string, memberName: string): boolean {
    const key = this.rateLimitKey(swarmId, memberName);
    const cutoff = this.nowMs() - this.rateLimitWindowMs;
    const list = (this.wakeTimestamps.get(key) ?? []).filter((ts) => ts > cutoff);
    this.wakeTimestamps.set(key, list);
    return list.length >= this.rateLimitMaxWakes;
  }

  private recordWakeTimestamp(swarmId: string, memberName: string, timestampMs: number): void {
    const key = this.rateLimitKey(swarmId, memberName);
    const cutoff = timestampMs - this.rateLimitWindowMs;
    const list = (this.wakeTimestamps.get(key) ?? []).filter((ts) => ts > cutoff);
    list.push(timestampMs);
    this.wakeTimestamps.set(key, list);
  }

  private makeSystemKey(raw: string): string {
    const sanitized = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
    if (sanitized.length <= 100) return sanitized;
    const digest = hash(raw).slice(7, 23);
    return `${sanitized.slice(0, 100 - digest.length - 1)}_${digest}`;
  }
}
