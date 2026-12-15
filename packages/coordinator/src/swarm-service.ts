import { extractNextStepsFromText } from '../../contracts/src/next-steps.ts';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  fail,
  publicError,
  swarmToolSchemas,
  type Grant,
  type SwarmGrantMetadata,
} from '../../contracts/src/index.ts';
import { nativePermissionAuthoritySchema } from '../../contracts/src/permissions.ts';
import type { AssistantOutput } from '../../contracts/src/assistant-output.ts';
import { withInterleavedCommentary } from '../../contracts/src/interleaved-commentary.ts';
import { markRequestRejected } from '../../contracts/src/request-outcome.ts';
import { defaultNativeControls } from '../../agent-host/src/native-controls.ts';
import type {
  NativeInterjectionCapability,
  NativeInterjectionResult,
} from '../../agent-host/src/native-interjection.ts';
import {
  clampSwarmNativeControls,
  cleanupEphemeralDshHome,
  type SwarmRuntimeControls,
} from '../../agent-host/src/swarm-controls.ts';
import { PRIMARY_CHECKOUT_ID } from '../../p0-host/src/checkouts.ts';
import { gitHashObjectBatch, gitStatus, gitSummary } from '../../p0-host/src/git.ts';
import { canonical, hash } from '../../p0-host/src/hash.ts';
import type { Host } from '../../p0-host/src/host.ts';
import type { AgentProfiles } from './agent-profiles.ts';
import { AssistantOutputStore } from './assistant-output-store.ts';
import type { CheckoutLeases } from './checkout-leases.ts';
import type { ConversationTurnSwarmMeta, ConversationTurnSwarmSlot } from './conversations.ts';
import { verifyLocalRuntimeStopped } from './conversation-runtimes.ts';
import type { ExecutionPriority, ExecutionScheduler } from './execution-scheduler.ts';
import { providerCapabilities } from './provider-capabilities.ts';
import type { Sessions } from './sessions.ts';
import type { Workspaces } from './workspaces.ts';
import {
  SWARM_COORDINATOR_NAME,
  SWARM_SOFT_ROSTER_WORKER_LIMIT,
  SWARM_DEFAULT_MAX_ACTIVE_WORKERS,
  SWARM_WATCHDOG_DEFAULT_INTERVAL_MS,
  SwarmBoardRouter,
  SwarmQuotaCooldownTracker,
  SwarmStore,
  abortSwarmLanding,
  buildForkBoundaryDelta,
  buildSelfHandoffPack,
  buildStructuredHandoffPack,
  collectPostAttestedEvidence,
  computeSwarmStallFingerprint,
  computeWakeDebounceMs,
  confirmHeldLanding,
  createGitLandingPort,
  evaluateRestartMemberRecovery,
  evaluateSwarmWatchdogTick,
  executeSwarmLanding,
  extractTurnEvidenceSignals,
  formatAuthorizedSlotsXml,
  formatQuotaBucketKey,
  inspectSwarmMemberEvidence,
  isQuotaOrRateLimitError,
  planSwarmLanding,
  resolveContextTransfer,
  sanitizeSwarmMemberError,
  swarmOwnerProcedures,
  swarmProviderSchema,
  swarmSpawnInputSchema,
  type CheckoutTreeSnapshot,
  type HostCommandOutputSnapshot,
  type HostOperationSnapshot,
  type SwarmBoardMessage,
  type SwarmDeliveryReceipt,
  type SwarmEvidenceHostPort,
  type SwarmLandingGitPort,
  type SwarmLandingLeasePort,
  type SwarmLandingPipelineDeps,
  type SwarmMemberRecord,
  type SwarmPendingModelSwitch,
  type SwarmProfileBadgeSummary,
  type SwarmProvider,
  type SwarmRecord,
  type SwarmRestartLocalProcessProof,
  type SwarmRestartRecoveryDecision,
  type SwarmScheduleRecord,
  type SwarmSnapshot,
  type SwarmWatchdogMemberProbe,
  type SwarmWatchdogSchedulerInfo,
  type SwarmWatchdogThresholds,
  type SwarmWatchdogTickResult,
  type SwarmWakeDeltaWorkspaceInfo,
  type SwarmWorkspaceStateSnapshot,
  type SwarmWorktreeAction,
} from '../../swarm/src/index.ts';

export interface SwarmProjectRecoverySummary {
  project_id: string;
  durable_reconnecting: Array<{ swarm_id: string; member_name: string; session_id: string }>;
  auto_reconciled: Array<{
    swarm_id: string;
    member_name: string;
    decision: SwarmRestartRecoveryDecision;
  }>;
  fenced_unknown: Array<{
    swarm_id: string;
    member_name: string;
    decision: SwarmRestartRecoveryDecision;
  }>;
  downgraded_warm: Array<{ swarm_id: string; member_name: string }>;
}

export interface SwarmTurnDispatchContext {
  swarm: SwarmRecord;
  member: SwarmMemberRecord;
  session_id: string;
  grant_id: string;
  prompt: string;
  attachments?: Array<{ artifact_id: string }>;
  swarm_controls: SwarmRuntimeControls;
  scheduling_priority?: ExecutionPriority;
  wake_origin_member: string | null;
  resume_from?: string;
  fork_from?: { session_id: string; boundary: 'after' };
}

const NON_RESUMABLE_ERRORS = new Set([
  'EXTENSIONS_CHANGED',
  'AGENT_PROFILE_CHANGED',
  'NODE_CONFIG_CHANGED',
  'SCOPE_DENIED',
  'STATE_UNKNOWN',
  'NATIVE_SESSION_MISMATCH',
  'NATIVE_SESSION_UNCONFIRMED',
]);

// Subset of NON_RESUMABLE_ERRORS that specifically indicates the retained native
// session itself cannot be resumed (as opposed to policy/scope/config mismatches).
const UNRESUMABLE_NATIVE_SESSION_ERRORS = new Set([
  'NATIVE_SESSION_MISMATCH',
  'NATIVE_SESSION_UNCONFIRMED',
]);

import { dshFailureCause } from '../../contracts/src/dsh-failure.ts';

export interface SwarmTurnSettlement {
  outcome: 'succeeded' | 'failed' | 'cancelled' | 'unknown';
  final_assistant_text?: string;
  had_external_evidence?: boolean;
  tree_hash?: string | null;
  fail_cmd_signature?: string | null;
  native_session_id?: string | null;
  error?: { code: string; message: string; subcode?: string } | null;
}

export interface SwarmUrgentDeliveryReceipt {
  target_name: string;
  delivery:
    | 'mid_turn_steer'
    | 'queued_next_turn'
    | 'cancelled_and_requeued'
    | 'unknown_fenced';
  status: 'accepted' | 'rejected' | 'unknown' | 'cancelled_requeued';
  native_steer?: 'supported' | 'unsupported_by_provider';
  native_message_id?: string;
  reason?: string;
}

export interface SwarmMemberSessionEntry {
  session_id: string;
  swarm_id: string;
  member_id: string;
  member_name: string;
  conversation_id: string;
  grant_id: string;
  status: string;
  board_seq_at_settle: number | null;
  created_at: string;
  updated_at: string;
  assistant_text?: string;
  assistant_output?: AssistantOutput | null;
  assistant_output_seq?: number;
}

export interface SwarmMemberSessionsResult {
  swarm_id: string;
  member: SwarmMemberRecord;
  full_brief: string | null;
  brief_seq: number | null;
  sessions: SwarmMemberSessionEntry[];
}

export interface SwarmMemberMessageResult {
  replayed: boolean;
  post: SwarmBoardMessage;
  delivery_receipts: SwarmDeliveryReceipt[];
  urgent_receipts: SwarmUrgentDeliveryReceipt[];
  snapshot: SwarmSnapshot;
}

export interface SwarmMemberTelemetryTarget {
  projectId: string;
  swarmId: string;
  memberName: string;
  sessionId: string | null;
  agentProfileId: string;
  provider: SwarmProvider;
  model: string | null;
  reasoningEffort: string | null;
  conversationId: string;
}

export interface SwarmServicePorts {
  host: (projectId: string) => Host;
  profiles: Pick<AgentProfiles, 'get'>;
  /** Refreshes data-only DSH configuration pins before a DSH member launches (owner parity). */
  refreshDshConfiguration?: (profileId: string) => Promise<unknown>;
  sessions: Pick<Sessions, 'create' | 'cancel' | 'get' | 'extensions'> & {
    live?: Sessions['live'];
    forkEligibility?: Sessions['forkEligibility'];
    conversationRuntimes?: Pick<
      Sessions['conversationRuntimes'],
      'interjectionCapabilityForSession' | 'interjectForSession'
    > & Partial<Pick<Sessions['conversationRuntimes'], 'localProcessAliveForSession'>>;
  };
  issueGrant: (input: {
    project_id: string;
    session_id: string;
    permission_mode: 'read_only' | 'full_access';
    modes: Array<'read' | 'edit' | 'execute'>;
    command_profiles: string[];
    browser_ids: string[];
    visual_origins: string[];
    artifact_ids: string[];
    approval_tools: [];
    ttl_seconds: number;
    full_access_confirmed?: boolean;
    checkout_id?: string;
    workspace_jailed?: boolean;
    swarm: SwarmGrantMetadata;
    native_permissions?: Grant['native_permissions'];
  }) => Promise<{ id: string }>;
  resolveHostConversation?: (conversationId: string) => {
    agent_profile_id: string;
    checkout_id: string;
    model?: string | null;
    model_provider?: string | null;
    reasoning_effort?: string | null;
  };
  hasUnlandedChanges?: (projectId: string, checkoutId: string) => Promise<boolean> | boolean;
  listModels?: (profileId: string) => Promise<unknown> | unknown;
  getSwarmAutoBootstrapMode?: () => 'on_user_request' | 'always' | 'manual_only';
  /** Whether user-visible @coordinator main turns append interleaved progress commentary guidance (defaults to true). */
  progressCommentary?: () => boolean;
  syncCoordinatorRuntimeOptionsToHost?: (
    conversationId: string,
    options: {
      model: string | null;
      model_provider?: string | null;
      reasoning_effort: string | null;
    },
  ) => void;
  event?: (kind: string, payload: Record<string, unknown>) => void;
  /** Optional hook for deterministic isolated tests; defaults to real Sessions dispatch. */
  dispatchTurn?: (context: SwarmTurnDispatchContext) => Promise<SwarmTurnSettlement | void>;
  /** Optional override for native interjection capability/delivery in isolated tests. */
  interjectionCapability?: (sessionId: string) => NativeInterjectionCapability;
  interjectSession?: (
    sessionId: string,
    input: { id: string; text: string },
  ) => Promise<NativeInterjectionResult>;
  /** Optional override for checkout workspace snapshot in isolated tests. */
  readWorkspaceSnapshot?: (
    projectId: string,
    checkoutId: string,
  ) => Promise<SwarmWorkspaceStateSnapshot>;
  /** Managed Git worktree lifecycle service (Batch C). */
  workspaces?: Pick<
    Workspaces,
    'create' | 'rollbackCreated' | 'remove' | 'get' | 'compare' | 'integrate'
  >;
  /** Physical checkout write leases (Batch C). */
  checkoutLeases?: CheckoutLeases;
  /** Execution scheduler for P0–P3 observability & wake nudges (Batch D). */
  scheduler?: Pick<ExecutionScheduler, 'session' | 'wake'>;
  /** Optional overrides for landing git/lease ports in isolated tests. */
  landingGitPort?: (projectId: string) => SwarmLandingGitPort;
  landingLeasePort?: (projectId: string) => SwarmLandingLeasePort;
  /** Optional local OS process stop verifier override for deterministic restart recovery tests (Batch D). */
  verifyLocalStopped?: (input: {
    session_id: string;
    member: SwarmMemberRecord;
    runtime_directory: string | null;
  }) => Promise<SwarmRestartLocalProcessProof>;
  /** Optional account identity resolver for per-(provider, account_identity) 429 cooldown isolation (Batch D). */
  resolveAccountIdentity?: (profileId: string) => string | null;
  /** Optional deterministic clock & Watchdog configuration (Batch D). */
  nowMs?: () => number;
  watchdogIntervalMs?: number;
  watchdogThresholds?: SwarmWatchdogThresholds;
  /** Optional hooks projecting @coordinator turns into the host main conversation. */
  attachCoordinatorMainTurn?: (input: {
    conversationId: string;
    sessionId: string;
    grantId: string;
    userText: string;
    swarm: ConversationTurnSwarmMeta;
    titleHint?: string;
    attachments?: Array<{ artifact_id: string }>;
    resumeFrom?: string | null;
    /** The coordinator starts a fresh native context; record it as a context break. */
    contextReset?: boolean;
  }) => { parentSessionId: string | null };
  failCoordinatorMainTurn?: (
    sessionId: string,
    error: { code: string; message: string },
  ) => void;
  recoverHostConversationIfInterrupted?: (conversationId: string) => Promise<void>;
  pendingHandoff?: (id: string) => string | null;
  buildHostHandoffSummary?: (conversationId: string) => string | null;
  resolveHostConversationContext?: (conversationId: string) => {
    agent_profile_id?: string;
    agent_profile_name?: string;
    provider?: SwarmProvider | null;
    node_id?: string | null;
    model?: string | null;
    reasoning_effort?: string | null;
    auto_compact?: import('../../agent-host/src/inference-options.ts').AutoCompactOption | null;
    cc_handoff_summary?: string | null;
    last_session_id: string | null;
    extension_ids?: string[];
    disabled_extension_ids?: string[];
    browser_ids?: string[];
    visual_origins?: string[];
    permission_mode?: string;
  } | null;
  validateAttachments?: (
    projectId: string,
    provider: string,
    attachments: ReadonlyArray<{ artifact_id: string }>,
  ) => void;
  listHostContextArtifactIds?: (conversationId: string) => string[];
}

type PendingContextTransfer =
  | {
      kind: 'native_fork';
      source_session_id: string;
      boundary: 'after';
      prefix_xml?: string;
    }
  | {
      kind: 'structured_handoff' | 'self_handoff';
      prefix_xml: string;
      covered_board_seq?: number;
    };

const COORDINATOR_ONLY_TOOLS = new Set([
  'swarm_overview_update',
  'swarm_land_plan',
  'swarm_land_execute',
]);
const DEPTH_0_OR_1_TOOLS = new Set([
  'swarm_models',
  'swarm_spawn',
  'swarm_switch_model',
  'swarm_cancel_turn',
  'swarm_kill',
  'swarm_schedule',
]);

function normalizeProvider(provider: string): SwarmProvider {
  if (
    provider === 'claude' ||
    provider === 'codex' ||
    provider === 'antigravity' ||
    provider === 'dsh' ||
    provider === 'minimax' ||
    provider === 'zcode' ||
    provider === 'grok'
  ) {
    return provider;
  }
  fail('UNSUPPORTED', `Provider "${provider}" is not supported in Swarm mode.`);
}

function buildSwarmRuntimeControls(member: SwarmMemberRecord): SwarmRuntimeControls {
  const unattended = member.role === 'worker';
  return {
    role: member.role,
    depth: member.depth,
    unattended,
    worktree_jailed_writes:
      unattended &&
      member.permission === 'workspace_full' &&
      member.workspace_mode === 'worktree',
    ...(member.ephemeral_dsh_home ? { ephemeral_dsh_home: member.ephemeral_dsh_home } : {}),
  };
}

function buildGrantMetadata(member: SwarmMemberRecord): SwarmGrantMetadata {
  return {
    swarm_id: member.swarm_id,
    member_id: member.member_id,
    member_name: member.name,
    role: member.role,
    depth: member.depth,
    unattended: member.role === 'worker',
  };
}

/**
 * Strictly non-mutating Git/non-Git checkout state snapshot for handoff & evidence.
 * Never touches `.git/index` or `.git/objects`, and gracefully falls back on non-Git dirs.
 */
export async function readCheckoutWorkspaceSnapshot(
  host: Host,
  checkoutId: string,
): Promise<SwarmWorkspaceStateSnapshot> {
  let files = host.files;
  let codeRoot = host.config.workspace.root;
  let identityKey = checkoutId;
  if (host.checkouts && typeof host.checkouts.resolveContext === 'function') {
    try {
      const ctx = await host.checkouts.resolveContext(undefined, checkoutId);
      files = ctx.files;
      codeRoot = ctx.root;
      identityKey = ctx.physical_key;
    } catch {
      if (checkoutId !== 'primary') {
        return {
          checkout_id: checkoutId,
          is_git: false,
          branch: null,
          head_oid: null,
          tree_oid: null,
          dirty_files: [],
        };
      }
    }
  }
  if (!files) {
    return {
      checkout_id: checkoutId,
      is_git: false,
      branch: null,
      head_oid: null,
      tree_oid: null,
      dirty_files: [],
    };
  }
  try {
    const summary = await gitSummary(files, { bypassCache: true });
    if (!summary.is_git_repo || summary.state === 'unavailable') {
      return {
        checkout_id: checkoutId,
        is_git: false,
        branch: null,
        head_oid: null,
        tree_oid: null,
        dirty_files: [],
      };
    }
    const headOid = summary.branch.oid ?? null;
    const branch = summary.branch.head ?? null;
    if (!summary.dirty && !summary.branch.unborn && headOid) {
      return {
        checkout_id: checkoutId,
        is_git: true,
        branch,
        head_oid: headOid,
        tree_oid: headOid,
        dirty_files: [],
      };
    }
    const status = await gitStatus(files, 500);
    const dirtyFiles = status.entries.slice(0, 50).map((entry) => ({
      path: entry.path,
      status: entry.status,
      hash: null as string | null,
    }));
    const existingPaths = status.entries
      .filter((entry) => !entry.status.includes('D') && !/[\0\r\n]/.test(entry.path))
      .slice(0, 200)
      .map((entry) => entry.path);
    let fileHashes: Record<string, string> = {};
    if (existingPaths.length > 0) {
      try {
        const hashed = await gitHashObjectBatch(codeRoot, identityKey, existingPaths);
        fileHashes = Object.fromEntries(hashed.entries());
        for (const df of dirtyFiles) {
          if (fileHashes[df.path]) df.hash = fileHashes[df.path]!;
        }
      } catch {
        /* Best-effort blob hashing; status entries still fingerprint dirty state. */
      }
    }
    const fingerprint = hash(
      canonical({
        head_oid: headOid,
        entries: status.entries.map((entry) => [entry.status, entry.path]),
        hashes: fileHashes,
      }),
    );
    return {
      checkout_id: checkoutId,
      is_git: true,
      branch,
      head_oid: headOid,
      tree_oid: fingerprint,
      dirty_files: dirtyFiles,
    };
  } catch {
    return {
      checkout_id: checkoutId,
      is_git: false,
      branch: null,
      head_oid: null,
      tree_oid: null,
      dirty_files: [],
    };
  }
}

function toConversationTurnSwarmSlot(slot: {
  slot_id?: string;
  agent_profile_id: string;
  provider: string;
  node_id?: string;
  model?: string | null;
  model_provider?: string | null;
  reasoning_effort?: string | null;
  max_instances?: number;
  display_label: string;
}): ConversationTurnSwarmSlot {
  return {
    ...(slot.slot_id ? { slot_id: slot.slot_id } : {}),
    agent_profile_id: slot.agent_profile_id,
    provider: slot.provider,
    ...(slot.node_id ? { node_id: slot.node_id } : {}),
    ...(slot.model !== undefined ? { model: slot.model } : {}),
    ...(slot.model_provider !== undefined ? { model_provider: slot.model_provider } : {}),
    ...(slot.reasoning_effort !== undefined ? { reasoning_effort: slot.reasoning_effort } : {}),
    ...(slot.max_instances !== undefined ? { max_instances: slot.max_instances } : {}),
    display_label: slot.display_label,
  };
}

function mergePendingMainTurnSlots(
  existing: readonly ConversationTurnSwarmSlot[],
  incoming: readonly ConversationTurnSwarmSlot[],
): ConversationTurnSwarmSlot[] {
  const keyOf = (s: ConversationTurnSwarmSlot): string =>
    `${s.agent_profile_id}|${s.provider}|${s.model ?? ''}|${s.model_provider ?? ''}|${s.reasoning_effort ?? ''}|${s.display_label}`;
  const seen = new Set<string>();
  const merged: ConversationTurnSwarmSlot[] = [];
  for (const slot of existing) {
    const key = keyOf(slot);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(slot);
  }
  for (const slot of incoming) {
    const key = keyOf(slot);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(slot);
  }
  return merged;
}

/**
 * Coordinator-side Swarm orchestration service (Batch A + Batch B:
 * cross-vendor persistent runtime closure, Two-Tier native fork / Structured Handoff Pack,
 * DSH atomic self-handoff reincarnation, `<host_attested_evidence>` truth separation,
 * unbounded cursor-paginated `swarm_inspect_evidence`, and `priority='urgent'` two-track delivery).
 */
export class SwarmService {
  readonly db: DatabaseSync;
  readonly store: SwarmStore;
  readonly router: SwarmBoardRouter;
  readonly ports: SwarmServicePorts;
  readonly quotaTracker: SwarmQuotaCooldownTracker;
  private assistantOutputs: AssistantOutputStore | null = null;
  private wakeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private wakeOrigin = new Map<string, string | null>();
  private turnPostCount = new Map<string, number>();
  private inFlightTurns = new Set<string>();
  private sessionToConversation = new Map<string, string>();
  private readonly activeSessionToMember = new Map<string, { swarmId: string; memberName: string }>();
  private authorizedForks = new Map<string, string>();
  private pendingTransfer = new Map<string, PendingContextTransfer>();
  private memberActivityMs = new Map<string, number>();
  private pendingMainTurnText = new Map<string, string>();
  private readonly pendingMainTurnAttachments = new Map<string, Array<{ artifact_id: string }>>();
  private readonly pendingMainTurnSlots = new Map<string, ConversationTurnSwarmSlot[]>();
  private pendingMainTurnTitleHint = new Map<string, string>();
  private pendingMainTurnSessionId = new Map<string, string>();
  private hostParentSessionBySwarm = new Map<string, string>();
  private pendingWatchdogNudge = new Map<string, string>();
  private mainAttachedSessions = new Set<string>();
  private shuttingDownSwarms = new Set<string>();
  private deferredUncountedWakes = new Set<string>();
  private resumedSessions = new Set<string>();
  private coldFallbackAttempted = new Set<string>();
  private targetedRetryAllowed = new Set<string>();
  private busyRetryCount = new Map<string, number>();
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private scheduleTimer: ReturnType<typeof setTimeout> | null = null;
  private scheduleTickPromise: Promise<SwarmScheduleRecord[]> | null = null;
  private nowMs: () => number;
  private closed = false;

  constructor(db: DatabaseSync, store: SwarmStore, ports: SwarmServicePorts) {
    this.db = db;
    this.store = store;
    this.router = new SwarmBoardRouter(store);
    this.ports = ports;
    this.nowMs = ports.nowMs ?? (() => Date.now());
    this.quotaTracker = new SwarmQuotaCooldownTracker({ nowMs: this.nowMs });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS swarm_member_sessions (
        session_id TEXT PRIMARY KEY,
        swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
        member_id TEXT NOT NULL,
        member_name TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        board_seq_at_settle INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS swarm_member_sessions_member
        ON swarm_member_sessions(swarm_id, member_name, created_at DESC);
      CREATE TABLE IF NOT EXISTS swarm_member_landed_trees (
        swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
        member_name TEXT NOT NULL,
        checkout_id TEXT NOT NULL,
        landed_tree_oid TEXT NOT NULL,
        landing_id TEXT NOT NULL,
        landed_at TEXT NOT NULL,
        PRIMARY KEY (swarm_id, member_name)
      );
    `);
    try {
      const hasSessionEvents = this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_events'")
        .get();
      if (hasSessionEvents) {
        this.assistantOutputs = new AssistantOutputStore(this.db);
      }
    } catch {
      this.assistantOutputs = null;
    }
  }

  private recordSwarmTurnInputEvent(input: {
    sessionId: string;
    swarmId: string;
    member: SwarmMemberRecord;
    promptText: string;
    boardFromSeq: number;
    boardToSeq: number;
  }): void {
    try {
      const hasSessionEvents = this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_events'")
        .get();
      if (!hasSessionEvents) return;
      const existing = this.db
        .prepare("SELECT 1 FROM session_events WHERE session_id = ? AND kind = 'swarm.turn_input' LIMIT 1")
        .get(input.sessionId);
      if (existing) return;
      const maxChars = 32_768;
      const truncated = input.promptText.length > maxChars;
      const prompt = truncated ? input.promptText.slice(0, maxChars) : input.promptText;
      this.db
        .prepare(
          'INSERT INTO session_events(session_id, kind, payload_json, created_at) VALUES(?, ?, ?, ?)',
        )
        .run(
          input.sessionId,
          'swarm.turn_input',
          JSON.stringify({
            swarm_id: input.swarmId,
            member_name: input.member.name,
            role: input.member.role,
            model: input.member.model,
            reasoning_effort: input.member.reasoning_effort,
            member_epoch: input.member.member_epoch,
            board_from_seq: input.boardFromSeq,
            board_to_seq: input.boardToSeq,
            prompt_text: prompt,
            truncated,
          }),
          new Date().toISOString(),
        );
    } catch {
      /* session_events may not exist in isolated unit-test DBs. */
    }
  }

  /** Resolves persistent resident runtime key for Sessions.conversationForSession. */
  conversationForSession(sessionId: string): string | null {
    const cached = this.sessionToConversation.get(sessionId);
    if (cached) return cached;
    try {
      const row = this.db
        .prepare('SELECT conversation_id FROM swarm_member_sessions WHERE session_id = ?')
        .get(sessionId) as { conversation_id?: unknown } | undefined;
      if (typeof row?.conversation_id === 'string' && row.conversation_id) {
        this.sessionToConversation.set(sessionId, row.conversation_id);
        return row.conversation_id;
      }
    } catch {
      /* Ignore lookup error on closed DB. */
    }
    return null;
  }

  /** Authorizes Swarm parent -> child Tier-1 native forks in Sessions.create. */
  isAuthorizedFork(targetSessionId: string, sourceSessionId: string): boolean {
    return this.authorizedForks.get(targetSessionId) === sourceSessionId;
  }

  /**
   * Returns the open (non-paused, non-closed, non-shutting-down) Swarm bound to
   * `hostConversationId` for seamless main-chat follow-up routing (Option A).
   */
  findOpenSwarmForConversation(conversationId: string): SwarmRecord | null {
    try {
      const swarm = this.store.getSwarmByConversation(conversationId);
      if (!swarm) return null;
      if (this.shuttingDownSwarms.has(swarm.id)) return null;
      if (swarm.status !== 'active' && swarm.status !== 'needs_attention') return null;
      return swarm;
    } catch {
      return null;
    }
  }

  private isHostSessionResumable(
    sessionId: string,
    swarm: SwarmRecord,
    member: SwarmMemberRecord,
  ): boolean {
    if (this.ports.sessions.live?.has(sessionId)) return false;
    try {
      const row = this.db
        .prepare(
          `SELECT id, project_id, node_id, provider, status, native_session_id,
                  runtime_directory, agent_profile_json
           FROM agent_sessions WHERE id = ?`,
        )
        .get(sessionId) as
        | {
            id?: unknown;
            project_id?: unknown;
            node_id?: unknown;
            provider?: unknown;
            status?: unknown;
            native_session_id?: unknown;
            runtime_directory?: unknown;
            agent_profile_json?: unknown;
          }
        | undefined;
      if (!row) return false;
      if (typeof row.native_session_id !== 'string' || !row.native_session_id) return false;
      if (typeof row.runtime_directory !== 'string' || !row.runtime_directory) return false;
      if (!['succeeded', 'failed', 'cancelled'].includes(String(row.status))) return false;
      if (String(row.project_id) !== swarm.project_id) return false;
      if (String(row.provider) !== member.provider) return false;
      if (String(row.node_id) !== member.node_id) return false;
      if (typeof row.agent_profile_json === 'string' && row.agent_profile_json) {
        const parsed = JSON.parse(row.agent_profile_json) as { profile_id?: unknown };
        if (parsed.profile_id !== member.agent_profile_id) return false;
      } else {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  private isSessionIdUnused(sessionId: string): boolean {
    try {
      if (
        this.db.prepare('SELECT 1 FROM swarm_member_sessions WHERE session_id = ?').get(sessionId)
      ) {
        return false;
      }
    } catch {
      /* Table check non-fatal. */
    }
    try {
      if (this.db.prepare('SELECT 1 FROM conversation_turns WHERE id = ?').get(sessionId)) {
        return false;
      }
    } catch {
      /* conversation_turns may not exist in isolated unit-test DBs. */
    }
    try {
      if (this.db.prepare('SELECT 1 FROM agent_sessions WHERE id = ?').get(sessionId)) {
        return false;
      }
    } catch {
      /* agent_sessions may not exist in isolated unit-test DBs. */
    }
    return true;
  }

  private nextTransientBusyRetryDelayMs(
    swarmId: string,
    key: string,
    errObj: { code: string; message: string },
  ): number | null {
    if (errObj.code !== 'BUSY' || this.closed) return null;
    try {
      const swarm = this.store.getSwarm(swarmId);
      if (swarm.status !== 'active' && swarm.status !== 'needs_attention') return null;
    } catch {
      return null;
    }
    const attempts = (this.busyRetryCount.get(key) ?? 0) + 1;
    if (attempts > 5) {
      this.busyRetryCount.delete(key);
      return null;
    }
    this.busyRetryCount.set(key, attempts);
    const delays = [1500, 3000, 5000, 5000, 5000];
    return delays[attempts - 1] ?? 5000;
  }

  private memberKey(swarmId: string, memberName: string): string {
    return swarmId + ':' + memberName;
  }

  private emit(kind: string, payload: Record<string, unknown>): void {
    try {
      this.ports.event?.(kind, payload);
    } catch {
      /* Durable swarm state never fails because an observer threw. */
    }
  }

  private updateMemberStateAndEmit(
    swarmId: string,
    memberName: string,
    patch: Parameters<SwarmStore['updateMemberState']>[2],
    projectId?: string,
  ): SwarmMemberRecord {
    const prev = this.store.getMember(swarmId, memberName);
    const updated = this.store.runInSavepoint('member_transition', () => {
      const next = this.store.updateMemberState(swarmId, memberName, patch);
      if (next.role === 'worker' && next.member_state === 'failed' && !next.acked_seq &&
          !next.delivered_seq && !next.native_session_id &&
          !this.db.prepare("SELECT 1 FROM swarm_member_sessions WHERE member_id=? AND status='succeeded'").get(next.member_id) &&
          !this.db.prepare('SELECT 1 FROM swarm_board_messages WHERE swarm_id=? AND sender_name=?').get(swarmId, memberName))
        this.store.setWorkerRefund(next, true);
      return next;
    });
    if (
      prev.member_state !== updated.member_state ||
      prev.runtime_state !== updated.runtime_state
    ) {
      let pid = projectId;
      if (!pid) {
        try {
          pid = this.store.getSwarm(swarmId).project_id;
        } catch {
          pid = undefined;
        }
      }
      this.emit('swarm.member.state_changed', {
        swarm_id: swarmId,
        ...(pid ? { project_id: pid } : {}),
        member_name: memberName,
        previous_member_state: prev.member_state,
        member_state: updated.member_state,
        previous_runtime_state: prev.runtime_state,
        runtime_state: updated.runtime_state,
        active_session_id: updated.active_session_id,
      });
    }
    return updated;
  }

  private async executeMemberKill(
    swarm: SwarmRecord,
    callerName: string | null,
    params: {
      target_name: string;
      idempotency_key: string;
      worktree_action: SwarmWorktreeAction;
    },
  ): Promise<{
    replayed: boolean;
    killed: ReturnType<SwarmStore['killMember']>;
    worktree_cleanup: {
      removed: boolean;
      preserved: boolean;
      warning: string | null;
    } | null;
  }> {
    const target = this.store.getMember(swarm.id, params.target_name);
    if (callerName !== null && !this.store.canManage(callerName, target)) {
      fail(
        'SCOPE_DENIED',
        `Member "${callerName}" is not authorized to kill "${target.name}".`,
      );
    }
    const prevMemberState = target.member_state;
    const prevRuntimeState = target.runtime_state;
    const hasUnlanded = await this.computeHasUnlandedChanges(swarm, target);
    const killed = this.store.killMember(swarm.id, callerName, target.name, {
      idempotency_key: params.idempotency_key,
      worktree_action: params.worktree_action,
      has_unlanded_changes: hasUnlanded,
    });
    this.clearWakeTimer(swarm.id, target.name);
    const targetKey = this.memberKey(swarm.id, target.name);
    this.pendingTransfer.delete(targetKey);
    this.coldFallbackAttempted.delete(targetKey);
    this.targetedRetryAllowed.delete(targetKey);
    this.busyRetryCount.delete(targetKey);
    if (target.active_session_id) {
      this.cancelActiveSessionQuietly(swarm.project_id, target);
    }
    if (target.ephemeral_dsh_home) {
      await cleanupEphemeralDshHome(target.ephemeral_dsh_home).catch(() => {});
    }
    let worktreeCleanup: {
      removed: boolean;
      preserved: boolean;
      warning: string | null;
    } | null = null;
    if (!killed.replayed && target.workspace_mode === 'worktree') {
      worktreeCleanup = await this.cleanupMemberWorktree(
        swarm.project_id,
        target.checkout_id,
        params.worktree_action,
      );
    }
    if (!killed.replayed) {
      if (
        prevMemberState !== killed.member.member_state ||
        prevRuntimeState !== killed.member.runtime_state
      ) {
        this.emit('swarm.member.state_changed', {
          swarm_id: swarm.id,
          project_id: swarm.project_id,
          member_name: target.name,
          previous_member_state: prevMemberState,
          member_state: killed.member.member_state,
          previous_runtime_state: prevRuntimeState,
          runtime_state: killed.member.runtime_state,
          active_session_id: killed.member.active_session_id,
        });
      }
      this.emit('swarm.member.killed', {
        swarm_id: swarm.id,
        project_id: swarm.project_id,
        caller: callerName ?? 'owner',
        target: target.name,
        worktree_action: params.worktree_action,
        ...(worktreeCleanup ? { worktree_cleanup: worktreeCleanup } : {}),
      });
      this.armNextScheduleTimer();
    }
    return {
      replayed: killed.replayed,
      killed,
      worktree_cleanup: worktreeCleanup,
    };
  }

  private executeMemberCancel(
    swarm: SwarmRecord,
    callerName: string | null,
    params: {
      target_name: string;
      reason: string;
    },
  ): {
    target_name: string;
    cancelled_active_session: boolean;
    reason: string;
  } {
    const target = this.store.getMember(swarm.id, params.target_name);
    if (callerName !== null && !this.store.canManage(callerName, target)) {
      fail(
        'SCOPE_DENIED',
        `Member "${callerName}" is not authorized to cancel "${target.name}".`,
      );
    }
    const key = this.memberKey(swarm.id, target.name);
    this.clearWakeTimer(swarm.id, target.name);
    this.wakeOrigin.delete(key);
    this.pendingWatchdogNudge.delete(key);
    this.deferredUncountedWakes.delete(key);
    this.coldFallbackAttempted.delete(key);
    this.targetedRetryAllowed.delete(key);
    this.busyRetryCount.delete(key);
    const cancelled = target.active_session_id
      ? this.cancelActiveSessionQuietly(swarm.project_id, target)
      : false;
    if (target.member_state !== 'killed') {
      const consumeSeq = Math.max(target.delivered_seq, target.acked_seq, target.pending_wake_seq);
      if (consumeSeq > target.delivered_seq) {
        this.store.advanceDeliveredSeq(swarm.id, target.name, consumeSeq);
      }
      if (consumeSeq > target.acked_seq) {
        this.store.advanceAckedSeq(swarm.id, target.name, consumeSeq);
      }
    }
    if (
      target.member_state === 'spawning' ||
      target.member_state === 'queued' ||
      target.member_state === 'working' ||
      target.member_state === 'failed'
    ) {
      this.updateMemberStateAndEmit(
        swarm.id,
        target.name,
        {
          member_state: 'stopped',
          runtime_state: 'cold',
          active_session_id: null,
          active_grant_id: null,
          last_error: null,
        },
        swarm.project_id,
      );
    }
    this.emit('swarm.member.turn_cancelled', {
      swarm_id: swarm.id,
      project_id: swarm.project_id,
      caller: callerName ?? 'owner',
      target_name: target.name,
      cancelled_active_session: cancelled,
      reason: params.reason,
    });
    return {
      target_name: target.name,
      cancelled_active_session: cancelled,
      reason: params.reason,
    };
  }

  private hasPendingModelSwitch(swarmId: string, memberName: string): boolean {
    try {
      return this.store.getMember(swarmId, memberName).pending_model_switch !== null;
    } catch {
      return false;
    }
  }

  private resolveHostProfileSummary(hostConversationId: string): SwarmProfileBadgeSummary | null {
    const ctx = this.ports.resolveHostConversationContext?.(hostConversationId);
    if (ctx?.agent_profile_id) {
      let profileRec: ReturnType<AgentProfiles['get']> | null = null;
      try {
        profileRec = this.ports.profiles.get(ctx.agent_profile_id);
      } catch {
        profileRec = null;
      }
      const rawProvider = ctx.provider ?? profileRec?.provider;
      const parsedProv = swarmProviderSchema.safeParse(rawProvider);
      if (parsedProv.success) {
        return {
          agent_profile_id: ctx.agent_profile_id,
          name: ctx.agent_profile_name ?? profileRec?.name ?? ctx.agent_profile_id,
          provider: parsedProv.data,
          node_id: ctx.node_id ?? profileRec?.node_id ?? 'local',
          model: ctx.model !== undefined ? ctx.model : (profileRec?.model ?? null),
          reasoning_effort: ctx.reasoning_effort ?? null,
        };
      }
    }
    try {
      const legacyHost = this.ports.resolveHostConversation?.(hostConversationId);
      if (legacyHost?.agent_profile_id) {
        const profileRec = this.ports.profiles.get(legacyHost.agent_profile_id);
        const parsedProv = swarmProviderSchema.safeParse(profileRec.provider);
        if (parsedProv.success) {
          return {
            agent_profile_id: profileRec.id,
            name: profileRec.name ?? profileRec.id,
            provider: parsedProv.data,
            node_id: profileRec.node_id,
            model: legacyHost.model !== undefined ? legacyHost.model : (profileRec.model ?? null),
            reasoning_effort: legacyHost.reasoning_effort ?? null,
          };
        }
      }
    } catch {
      /* Fall through to SQLite lookup. */
    }
    try {
      const hasConversations = Boolean(
        this.db
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversations'")
          .get(),
      );
      if (!hasConversations) return null;
      const row = this.db
        .prepare('SELECT agent_profile_id, runtime_options_json FROM conversations WHERE id = ?')
        .get(hostConversationId) as
        | { agent_profile_id?: unknown; runtime_options_json?: unknown }
        | undefined;
      if (!row || typeof row.agent_profile_id !== 'string' || !row.agent_profile_id) return null;
      const profileRec = this.ports.profiles.get(row.agent_profile_id);
      const parsedProv = swarmProviderSchema.safeParse(profileRec.provider);
      if (!parsedProv.success) return null;
      let runtimeOpts: { model?: string; reasoning_effort?: string } = {};
      if (typeof row.runtime_options_json === 'string' && row.runtime_options_json) {
        try {
          runtimeOpts = JSON.parse(row.runtime_options_json) as {
            model?: string;
            reasoning_effort?: string;
          };
        } catch {
          runtimeOpts = {};
        }
      }
      return {
        agent_profile_id: profileRec.id,
        name: profileRec.name,
        provider: parsedProv.data,
        node_id: profileRec.node_id,
        model: runtimeOpts.model ?? profileRec.model ?? null,
        reasoning_effort: runtimeOpts.reasoning_effort ?? null,
      };
    } catch {
      return null;
    }
  }

  private snapshotWithBadges(
    swarmId: string,
    options?: { recent_messages_limit?: number },
  ): SwarmSnapshot {
    const storeRef = this.store;
    const raw = storeRef.snapshot(swarmId, options);
    const hostBadge = this.resolveHostProfileSummary(raw.swarm.host_conversation_id);
    const coordinator = raw.members.find((m) => m.name === SWARM_COORDINATOR_NAME) ?? null;
    let coordinatorBadge: SwarmProfileBadgeSummary | null = null;
    if (coordinator) {
      let profileName = coordinator.agent_profile_id;
      let fallbackModel: string | null = null;
      try {
        const prof = this.ports.profiles.get(coordinator.agent_profile_id);
        profileName = prof.name;
        fallbackModel = prof.model ?? null;
      } catch {
        /* Keep profile ID as fallback display name if profile lookup fails. */
      }
      coordinatorBadge = {
        agent_profile_id: coordinator.agent_profile_id,
        name: profileName,
        provider: coordinator.provider,
        node_id: coordinator.node_id,
        model: coordinator.model ?? fallbackModel,
        reasoning_effort: coordinator.reasoning_effort,
      };
    }
    const decoupled = Boolean(
      hostBadge &&
        coordinatorBadge &&
        hostBadge.agent_profile_id !== coordinatorBadge.agent_profile_id,
    );
    return {
      ...raw,
      host_agent_profile: hostBadge,
      coordinator_profile: coordinatorBadge,
      coordinator_decoupled: decoupled,
    };
  }

  private assertSwitchCurrent(target: SwarmMemberRecord, profileId: string, revision: number) {
    const current = this.store.getMember(target.swarm_id, target.name);
    const profile = this.ports.profiles.get(profileId);
    if (this.closed || profile.archived_at || profile.revision !== revision ||
        current.member_id !== target.member_id || current.member_epoch !== target.member_epoch ||
        current.agent_profile_id !== target.agent_profile_id || current.checkout_id !== target.checkout_id ||
        current.member_state !== target.member_state || current.active_session_id !== target.active_session_id ||
        current.active_grant_id !== target.active_grant_id || current.native_session_id !== target.native_session_id ||
        current.model !== target.model || current.reasoning_effort !== target.reasoning_effort ||
        canonical(current.pending_model_switch) !== canonical(target.pending_model_switch)) {
      fail('VERSION_CONFLICT', 'Member or Agent profile changed while preparing the switch. Reload and retry.');
    }
  }

  private async applyImmediateModelSwitch(
    swarm: SwarmRecord,
    target: SwarmMemberRecord,
    input: {
      agent_profile_id?: string;
      model: string | null;
      model_provider?: string | null;
      reasoning_effort: string | null;
      reason: string;
      callerName: string | null;
      cancelActive?: boolean;
      applyingPending?: boolean;
      skipHostSync?: boolean;
    },
  ): Promise<{
    target_name: string;
    agent_profile_id: string;
    provider: SwarmProvider;
    node_id: string;
    model: string | null;
    reasoning_effort: string | null;
    previous_agent_profile_id: string;
    previous_provider: SwarmProvider;
    decoupled_from_host: boolean;
    applied: 'immediate';
    pending_model_switch: null;
    context_continuity: 'handoff_reincarnated' | 'native_session_resumed';
    member_epoch?: number;
    reason?: string;
  }> {
    const previousProfileId = target.agent_profile_id;
    const previousProvider = target.provider;
    const nextProfileId = input.agent_profile_id ?? target.agent_profile_id;
    const nextProfile = this.ports.profiles.get(nextProfileId);
    if (!nextProfile || nextProfile.archived_at) {
      fail('AGENT_PROFILE_ARCHIVED', `Target Agent profile "${nextProfileId}" is archived or unavailable.`);
    }
    const parsedNextProvider = swarmProviderSchema.parse(nextProfile.provider);
    const nextNodeId = nextProfile.node_id;
    const isProfileSwitch = nextProfile.id !== target.agent_profile_id;

    const nextModel = input.model;
    const nextModelProvider = input.model_provider;
    const nextReasoningEffort = input.reasoning_effort;
    const needsHandoff = isProfileSwitch || target.provider === 'dsh' || parsedNextProvider === 'dsh';
    const wsSnapshot = needsHandoff
      ? await this.getWorkspaceSnapshot(swarm.project_id, target.checkout_id)
      : null;
    this.assertSwitchCurrent(target, nextProfile.id, nextProfile.revision);
    // During launch, controls and the grant are already bound to the previous member.
    // A deferred switch is applied by the dispatch itself after the turn has settled.
    if (!input.applyingPending && this.inFlightTurns.has(this.memberKey(swarm.id, target.name))) {
      fail('BUSY', 'Wait for the member to finish dispatching before switching.');
    }
    const cancelActive = () => {
      if (!input.cancelActive) return;
      this.executeMemberCancel(swarm, input.callerName, {
        target_name: target.name,
        reason: `Cancelled active turn to apply model switch: ${input.reason}`,
      });
    };
    const hostBadge = this.resolveHostProfileSummary(swarm.host_conversation_id);
    const decoupledFromHost =
      target.role === 'coordinator' &&
      Boolean(hostBadge && hostBadge.agent_profile_id !== nextProfile.id);

    if (wsSnapshot) {
      const nextEpoch = target.member_epoch + 1;
      const nextDshHome =
        parsedNextProvider === 'dsh'
          ? this.ephemeralDshHomePath(
              swarm.project_id,
              swarm.id,
              `${target.member_id}_e${nextEpoch}`,
            )
          : null;
      const oldHome = target.ephemeral_dsh_home;
      const currentSwarm = this.store.getSwarm(swarm.id);
      const boardMsgs = this.store.readBoardMessages(swarm.id, { limit: 100 }).messages;
      const origBrief =
        boardMsgs.find((m) => m.kind === 'brief' && m.mentions.includes(target.name))?.body ??
        currentSwarm.goal ??
        'Continue assigned work.';
      const hostCtx =
        target.role === 'coordinator'
          ? this.ports.resolveHostConversationContext?.(swarm.host_conversation_id)
          : null;
      const selfHandoff = buildSelfHandoffPack({
        swarm_id: swarm.id,
        title: currentSwarm.title,
        goal: currentSwarm.goal,
        overview: currentSwarm.overview,
        member_name: target.name,
        member_role: target.role,
        member_permission: target.permission,
        member_workspace: target.workspace_mode,
        old_model: target.model,
        new_model: nextModel,
        old_reasoning_effort: target.reasoning_effort,
        new_reasoning_effort: nextReasoningEffort,
        old_agent_profile_id: previousProfileId,
        new_agent_profile_id: nextProfile.id,
        old_provider: previousProvider,
        new_provider: parsedNextProvider,
        cc_handoff_summary:
          hostCtx?.cc_handoff_summary ??
          (target.role === 'coordinator'
            ? (this.ports.buildHostHandoffSummary?.(swarm.host_conversation_id) ?? null)
            : null),
        member_epoch: nextEpoch,
        reason: input.reason,
        original_brief: origBrief,
        workspace_state: wsSnapshot,
        board_messages: boardMsgs,
        delivered_seq: target.delivered_seq,
        current_epoch: currentSwarm.epoch,
      });
      cancelActive();
      this.updateMemberStateAndEmit(
        swarm.id,
        target.name,
        {
          agent_profile_id: nextProfile.id,
          provider: parsedNextProvider,
          node_id: nextNodeId,
          model: nextModel,
          ...(nextModelProvider !== undefined ? { model_provider: nextModelProvider } : {}),
          reasoning_effort: nextReasoningEffort,
          pending_model_switch: null,
          member_epoch: nextEpoch,
          ephemeral_dsh_home: nextDshHome,
          native_session_id: null,
          runtime_state: 'cold',
        },
        swarm.project_id,
      );
      this.pendingTransfer.set(this.memberKey(swarm.id, target.name), {
        kind: 'self_handoff',
        prefix_xml: selfHandoff.text,
      });
      if (isProfileSwitch && target.role === 'coordinator') {
        this.hostParentSessionBySwarm.delete(swarm.id);
      }
      if (target.role === 'coordinator' && !decoupledFromHost && !input.skipHostSync) {
        this.ports.syncCoordinatorRuntimeOptionsToHost?.(swarm.host_conversation_id, {
          model: nextModel,
          ...(nextModelProvider !== undefined ? { model_provider: nextModelProvider } : {}),
          reasoning_effort: nextReasoningEffort,
        });
      }
      this.emit(
        isProfileSwitch ? 'swarm.member.profile_switched' : 'swarm.member.model_switched',
        {
          swarm_id: swarm.id,
          project_id: swarm.project_id,
          caller: input.callerName ?? 'owner',
          target_name: target.name,
          previous_agent_profile_id: previousProfileId,
          agent_profile_id: nextProfile.id,
          previous_provider: previousProvider,
          provider: parsedNextProvider,
          node_id: nextNodeId,
          model: nextModel,
          reasoning_effort: nextReasoningEffort,
          decoupled_from_host: decoupledFromHost,
          context_continuity: 'handoff_reincarnated',
          member_epoch: nextEpoch,
        },
      );
      if (oldHome && oldHome !== nextDshHome) {
        await cleanupEphemeralDshHome(oldHome).catch(() => {});
      }
      return {
        target_name: target.name,
        agent_profile_id: nextProfile.id,
        provider: parsedNextProvider,
        node_id: nextNodeId,
        model: nextModel,
        reasoning_effort: nextReasoningEffort,
        previous_agent_profile_id: previousProfileId,
        previous_provider: previousProvider,
        decoupled_from_host: decoupledFromHost,
        applied: 'immediate',
        pending_model_switch: null,
        context_continuity: 'handoff_reincarnated',
        member_epoch: nextEpoch,
        reason: isProfileSwitch ? 'cross_profile_reincarnated' : 'dsh_model_pin_incompatible',
      };
    }
    cancelActive();
    this.updateMemberStateAndEmit(
      swarm.id,
      target.name,
      {
        model: nextModel,
        ...(nextModelProvider !== undefined ? { model_provider: nextModelProvider } : {}),
        reasoning_effort: nextReasoningEffort,
        pending_model_switch: null,
        runtime_state: 'cold',
      },
      swarm.project_id,
    );
    if (target.role === 'coordinator' && !decoupledFromHost && !input.skipHostSync) {
      this.ports.syncCoordinatorRuntimeOptionsToHost?.(swarm.host_conversation_id, {
        model: nextModel,
        ...(nextModelProvider !== undefined ? { model_provider: nextModelProvider } : {}),
        reasoning_effort: nextReasoningEffort,
      });
    }
    this.emit('swarm.member.model_switched', {
      swarm_id: swarm.id,
      project_id: swarm.project_id,
      caller: input.callerName ?? 'owner',
      target_name: target.name,
      agent_profile_id: nextProfile.id,
      provider: parsedNextProvider,
      node_id: nextNodeId,
      model: nextModel,
      reasoning_effort: nextReasoningEffort,
      context_continuity: 'native_session_resumed',
    });
    return {
      target_name: target.name,
      agent_profile_id: nextProfile.id,
      provider: parsedNextProvider,
      node_id: nextNodeId,
      model: nextModel,
      reasoning_effort: nextReasoningEffort,
      previous_agent_profile_id: previousProfileId,
      previous_provider: previousProvider,
      decoupled_from_host: decoupledFromHost,
      applied: 'immediate',
      pending_model_switch: null,
      context_continuity: 'native_session_resumed',
    };
  }

  private async applyPendingModelSwitchIfAny(swarmId: string, memberName: string): Promise<void> {
    let swarm: SwarmRecord;
    let member: SwarmMemberRecord;
    try {
      swarm = this.store.getSwarm(swarmId);
      member = this.store.getMember(swarmId, memberName);
    } catch {
      return;
    }
    const pending = member.pending_model_switch;
    if (!pending) return;
    if (
      member.member_state === 'working' ||
      member.member_state === 'killed' ||
      member.member_state === 'killing' ||
      member.member_state === 'unknown'
    ) {
      return;
    }
    await this.applyImmediateModelSwitch(swarm, member, {
      ...(pending.agent_profile_id ? { agent_profile_id: pending.agent_profile_id } : {}),
      model: pending.model,
      ...(pending.model_provider !== undefined ? { model_provider: pending.model_provider } : {}),
      reasoning_effort: pending.reasoning_effort,
      reason: pending.reason,
      callerName: pending.requested_by === 'owner' ? null : pending.requested_by,
      applyingPending: true,
    });
  }

  async syncHostConversationRuntimeOptions(
    hostConversationId: string,
    runtimeOptions: {
      model?: string | null;
      model_provider?: string | null;
      reasoning_effort?: string | null;
    },
  ): Promise<void> {
    if (this.closed) return;
    let swarm: SwarmRecord | null = null;
    try {
      swarm = this.store.getSwarmByConversation(hostConversationId);
    } catch {
      return;
    }
    if (
      !swarm ||
      (swarm.status !== 'active' &&
        swarm.status !== 'paused' &&
        swarm.status !== 'needs_attention')
    ) {
      return;
    }
    let coordinator: SwarmMemberRecord;
    try {
      coordinator = this.store.getMember(swarm.id, SWARM_COORDINATOR_NAME);
    } catch {
      return;
    }
    if (
      coordinator.member_state === 'killed' ||
      coordinator.member_state === 'killing' ||
      coordinator.member_state === 'unknown'
    ) {
      return;
    }
    const hostBadge = this.resolveHostProfileSummary(hostConversationId);
    if (coordinator.pending_model_switch?.agent_profile_id &&
        coordinator.pending_model_switch.agent_profile_id !== coordinator.agent_profile_id) return;
    if (hostBadge && hostBadge.agent_profile_id !== coordinator.agent_profile_id) {
      // Decoupled background @coordinator preserves its own profile/model independently of host toolbar.
      return;
    }
    const profile = this.ports.profiles.get(coordinator.agent_profile_id);
    const nextModel = runtimeOptions.model ?? profile.model ?? null;
    const nextModelProvider =
      coordinator.provider === 'dsh'
        ? (runtimeOptions.model_provider ?? profile.model_provider ?? null)
        : null;
    const nextReasoningEffort = runtimeOptions.reasoning_effort ?? null;
    const currentEffective = coordinator.pending_model_switch
      ? {
          model: coordinator.pending_model_switch.model ?? profile.model ?? null,
          model_provider:
            coordinator.provider === 'dsh'
              ? (coordinator.pending_model_switch.model_provider ??
                coordinator.model_provider ??
                profile.model_provider ??
                null)
              : null,
          reasoning_effort: coordinator.pending_model_switch.reasoning_effort ?? null,
        }
      : {
          model: coordinator.model ?? profile.model ?? null,
          model_provider:
            coordinator.provider === 'dsh'
              ? (coordinator.model_provider ?? profile.model_provider ?? null)
              : null,
          reasoning_effort: coordinator.reasoning_effort ?? null,
        };
    if (
      currentEffective.model === nextModel &&
      currentEffective.model_provider === nextModelProvider &&
      currentEffective.reasoning_effort === nextReasoningEffort
    ) {
      return;
    }
    await this.executeMemberSwitchModel(swarm, null, {
      target_name: SWARM_COORDINATOR_NAME,
      model: nextModel,
      ...(coordinator.provider === 'dsh' ? { model_provider: nextModelProvider } : {}),
      reasoning_effort: nextReasoningEffort,
      reason: 'Synced from host conversation toolbar.',
      skipHostSync: true,
    });
  }

  private async executeMemberSwitchModel(
    swarm: SwarmRecord,
    callerName: string | null,
    params: {
      target_name: string;
      agent_profile_id?: string;
      model?: string | null;
      model_provider?: string | null;
      reasoning_effort?: string | null;
      cancel_active_turn?: boolean;
      reason: string;
      skipHostSync?: boolean;
      idempotency_key?: string;
    },
  ): Promise<{
    target_name: string;
    agent_profile_id: string;
    provider: SwarmProvider;
    node_id: string;
    model: string | null;
    reasoning_effort: string | null;
    previous_agent_profile_id: string;
    previous_provider: SwarmProvider;
    decoupled_from_host: boolean;
    applied: 'immediate' | 'deferred';
    pending_model_switch?: SwarmPendingModelSwitch | null;
    context_continuity: 'handoff_reincarnated' | 'native_session_resumed' | 'deferred';
    member_epoch?: number;
    reason?: string;
  }> {
    const intentActor = callerName ?? '__owner__';
    const requestHash = params.idempotency_key
      ? hash(
          canonical({
            operation: 'swarm_member_switch_profile_or_model',
            swarm_id: swarm.id,
            caller: intentActor,
            target_name: params.target_name,
            agent_profile_id: params.agent_profile_id ?? null,
            model: params.model !== undefined ? params.model : '__omitted__',
            reasoning_effort:
              params.reasoning_effort !== undefined ? params.reasoning_effort : '__omitted__',
            cancel_active_turn: params.cancel_active_turn ?? false,
            reason: params.reason,
          }),
        )
      : null;

    if (params.idempotency_key && requestHash) {
      const prior = this.store.lookupIntent(swarm.id, intentActor, params.idempotency_key);
      if (prior) {
        if (prior.request_hash !== requestHash) {
          fail(
            'IDEMPOTENCY_CONFLICT',
            `Idempotency key "${params.idempotency_key}" was already used for another switch request.`,
          );
        }
        return JSON.parse(prior.result_json) as Awaited<
          ReturnType<SwarmService['executeMemberSwitchModel']>
        >;
      }
    }

    const target = this.store.getMember(swarm.id, params.target_name);
    if (callerName !== null && !this.store.canManage(callerName, target)) {
      fail(
        'SCOPE_DENIED',
        `Member "${callerName}" is not authorized to switch model for "${target.name}".`,
      );
    }
    if (
      target.member_state === 'unknown' ||
      target.member_state === 'killed' ||
      target.member_state === 'killing'
    ) {
      fail(
        'CONFLICT',
        `Cannot switch model while "${target.name}" is in state "${target.member_state}".`,
      );
    }

    const currentProfile = this.ports.profiles.get(target.agent_profile_id);
    const nextProfileId =
      params.agent_profile_id ??
      target.pending_model_switch?.agent_profile_id ??
      target.agent_profile_id;
    if (callerName !== null && nextProfileId !== target.agent_profile_id) {
      fail('SCOPE_DENIED', `Cross-profile switching for "${target.name}" requires Owner authority.`);
    }
    const nextProfile = this.ports.profiles.get(nextProfileId);
    if (!nextProfile || nextProfile.archived_at) {
      fail(
        'AGENT_PROFILE_ARCHIVED',
        `Target Agent profile "${nextProfileId}" is archived or unavailable.`,
      );
    }
    const parsedNextProvider = swarmProviderSchema.parse(nextProfile.provider);
    const isProfileSwitch = nextProfile.id !== target.agent_profile_id;

    const effectiveCurrentModel = isProfileSwitch
      ? (nextProfile.model ?? null)
      : target.pending_model_switch !== null
        ? (target.pending_model_switch.model ?? currentProfile?.model ?? null)
        : (target.model ?? currentProfile?.model ?? null);
    const effectiveCurrentEffort = isProfileSwitch
      ? null
      : target.pending_model_switch !== null
        ? target.pending_model_switch.reasoning_effort
        : target.reasoning_effort;
    const nextModel = params.model !== undefined ? params.model : effectiveCurrentModel;
    const nextReasoningEffort =
      params.reasoning_effort !== undefined ? params.reasoning_effort : effectiveCurrentEffort;
    // DSH route this switch targets: explicit, else the queued one, else the member's current.
    const nextModelProvider =
      target.provider === 'dsh'
        ? params.model_provider !== undefined
          ? params.model_provider
          : (target.pending_model_switch?.model_provider ??
            target.model_provider ??
            nextProfile.model_provider ??
            null)
        : null;

    if (
      this.ports.listModels &&
      (params.model !== undefined ||
        (params.reasoning_effort !== undefined && params.reasoning_effort !== null))
    ) {
      let rawCatalog: unknown = null;
      try {
        rawCatalog = await this.ports.listModels(nextProfile.id);
      } catch {
        rawCatalog = null;
      }
      const catalogModels =
        rawCatalog &&
        typeof rawCatalog === 'object' &&
        Array.isArray((rawCatalog as { models?: unknown }).models)
          ? (
              rawCatalog as {
                models: Array<{
                  id?: unknown;
                  resolved_model?: unknown;
                  provider?: unknown;
                  is_default?: unknown;
                  reasoning_efforts?: Array<{ id?: unknown }>;
                }>;
              }
            ).models
          : [];
      if (catalogModels.length > 0) {
        if (params.model !== undefined && params.model !== null) {
          const matchedModel = catalogModels.find(
            (m) => m.id === params.model || m.resolved_model === params.model,
          );
          if (!matchedModel) {
            const availableIds = catalogModels
              .map((m) => (typeof m.id === 'string' ? m.id : null))
              .filter((v): v is string => v !== null);
            fail(
              'INVALID_REQUEST',
              `Model "${params.model}" is not available for provider "${parsedNextProvider}". Available models: ${availableIds.join(', ')}.`,
            );
          }
        }
        if (params.reasoning_effort !== undefined && params.reasoning_effort !== null) {
          const lookupModel =
            nextModel ??
            (typeof (rawCatalog as { current_model?: unknown }).current_model === 'string'
              ? (rawCatalog as { current_model: string }).current_model
              : null);
          const sameModel = (m: (typeof catalogModels)[number]) =>
            m.id === lookupModel || m.resolved_model === lookupModel;
          // Two DSH routes can serve the same model id with different effort sets: check the
          // target route's entry before falling back to the first same-named one.
          const matchedForEffort = lookupModel
            ? ((nextModelProvider
                ? catalogModels.find((m) => sameModel(m) && m.provider === nextModelProvider)
                : undefined) ?? catalogModels.find(sameModel))
            : catalogModels.find((m) => m.is_default === true);
          if (
            matchedForEffort &&
            Array.isArray(matchedForEffort.reasoning_efforts) &&
            matchedForEffort.reasoning_efforts.length > 0 &&
            !matchedForEffort.reasoning_efforts.some((e) => e?.id === params.reasoning_effort)
          ) {
            const validEfforts = matchedForEffort.reasoning_efforts
              .map((e) => (typeof e?.id === 'string' ? e.id : null))
              .filter((v): v is string => v !== null);
            fail(
              'INVALID_REQUEST',
              `Reasoning effort "${params.reasoning_effort}" is not supported for model "${lookupModel ?? String(matchedForEffort.id ?? 'default')}". Supported reasoning efforts: ${validEfforts.join(', ')}.`,
            );
          }
        }
      }
    }

    this.assertSwitchCurrent(target, nextProfile.id, nextProfile.revision);
    const currentTarget = target;
    if (currentTarget.member_state === 'working') {
      if (params.cancel_active_turn === true) {
        if (callerName !== null && callerName === currentTarget.name) {
          fail(
            'INVALID_REQUEST',
            `Member "${callerName}" cannot set cancel_active_turn=true when switching its own model mid-turn. Omit cancel_active_turn to schedule a deferred switch for the next turn.`,
          );
        }
      } else {
        // A later effort-only (or model-only) request must not drop an already queued route.
        const queuedModelProvider =
          params.model_provider !== undefined
            ? params.model_provider
            : currentTarget.pending_model_switch?.model_provider;
        const hostBadge = this.resolveHostProfileSummary(swarm.host_conversation_id);
        const decoupledFromHost =
          currentTarget.role === 'coordinator' &&
          Boolean(hostBadge && hostBadge.agent_profile_id !== nextProfile.id);
        const pendingSwitch: SwarmPendingModelSwitch = {
          ...(isProfileSwitch
            ? {
                agent_profile_id: nextProfile.id,
                provider: parsedNextProvider,
                node_id: nextProfile.node_id,
              }
            : {}),
          model: nextModel,
          ...(queuedModelProvider !== undefined ? { model_provider: queuedModelProvider } : {}),
          reasoning_effort: nextReasoningEffort,
          reason: params.reason,
          requested_by: callerName ?? 'owner',
          requested_at: new Date(this.nowMs()).toISOString(),
        };
        this.updateMemberStateAndEmit(
          swarm.id,
          currentTarget.name,
          {
            pending_model_switch: pendingSwitch,
          },
          swarm.project_id,
        );
        this.emit('swarm.member.model_switch_scheduled', {
          swarm_id: swarm.id,
          project_id: swarm.project_id,
          caller: callerName ?? 'owner',
          target_name: currentTarget.name,
          agent_profile_id: nextProfile.id,
          provider: parsedNextProvider,
          node_id: nextProfile.node_id,
          model: nextModel,
          reasoning_effort: nextReasoningEffort,
          pending_model_switch: pendingSwitch,
        });
        const deferredResponse = {
          target_name: currentTarget.name,
          agent_profile_id: nextProfile.id,
          provider: parsedNextProvider,
          node_id: nextProfile.node_id,
          model: nextModel,
          reasoning_effort: nextReasoningEffort,
          previous_agent_profile_id: currentTarget.agent_profile_id,
          previous_provider: currentTarget.provider,
          decoupled_from_host: decoupledFromHost,
          applied: 'deferred' as const,
          pending_model_switch: pendingSwitch,
          context_continuity: 'deferred' as const,
        };
        if (params.idempotency_key && requestHash) {
          this.store.recordIntent(
            swarm.id,
            intentActor,
            params.idempotency_key,
            'swarm_member_switch_profile_or_model',
            requestHash,
            deferredResponse,
          );
        }
        return deferredResponse;
      }
    }

    const immediateResult = await this.applyImmediateModelSwitch(swarm, currentTarget, {
      agent_profile_id: nextProfile.id,
      model: nextModel,
      ...(params.model_provider !== undefined ? { model_provider: params.model_provider } : {}),
      reasoning_effort: nextReasoningEffort,
      reason: params.reason,
      callerName,
      cancelActive: currentTarget.member_state === 'working' && params.cancel_active_turn,
      skipHostSync: params.skipHostSync,
    });
    if (params.idempotency_key && requestHash) {
      this.store.recordIntent(
        swarm.id,
        intentActor,
        params.idempotency_key,
        'swarm_member_switch_profile_or_model',
        requestHash,
        immediateResult,
      );
    }
    return immediateResult;
  }

  private async executeLandPlanInternal(swarm: SwarmRecord, memberNames: string[]) {
    return await planSwarmLanding(this.createLandingDeps(swarm.project_id), {
      swarm_id: swarm.id,
      member_names: memberNames,
    });
  }

  private async executeLandRunInternal(
    swarm: SwarmRecord,
    params: {
      member_names: string[];
      idempotency_key: string;
      stage_only: boolean;
      allow_stale_verification: boolean;
    },
  ) {
    const memberSnapshotsBefore = new Map<
      string,
      { checkout_id: string; tree_oid: string | null }
    >();
    for (const name of params.member_names) {
      try {
        const targetMember = this.store.getMember(swarm.id, name);
        if (targetMember.workspace_mode === 'worktree') {
          const snap = await this.getWorkspaceSnapshot(
            swarm.project_id,
            targetMember.checkout_id,
          );
          memberSnapshotsBefore.set(name, {
            checkout_id: targetMember.checkout_id,
            tree_oid: snap.tree_oid,
          });
        }
      } catch {
        /* Validation runs inside executeSwarmLanding. */
      }
    }
    const executed = await executeSwarmLanding(this.createLandingDeps(swarm.project_id), {
      swarm_id: swarm.id,
      idempotency_key: params.idempotency_key,
      member_names: params.member_names,
      stage_only: params.stage_only,
      allow_stale_verification: params.allow_stale_verification,
    });
    if (executed.stage === 'landed' && !executed.replayed) {
      this.recordLandedMemberTrees(
        swarm.id,
        executed.landing.id,
        Array.from(memberSnapshotsBefore.entries()).map(([member_name, info]) => ({
          member_name,
          checkout_id: info.checkout_id,
          tree_oid: info.tree_oid,
        })),
      );
    }
    this.emit(`swarm.landing.${executed.stage}`, {
      swarm_id: swarm.id,
      project_id: swarm.project_id,
      landing_id: executed.landing.id,
      staging_checkout_id: executed.staging_checkout_id,
      stage: executed.stage,
      landed_commit_oid: executed.landed_commit_oid ?? null,
    });
    return executed;
  }

  private ephemeralDshHomePath(projectId: string, swarmId: string, memberId: string): string {
    const host = this.ports.host(projectId);
    return path.join(host.config.state_dir, 'swarm-dsh-homes', swarmId, memberId);
  }

  private async getWorkspaceSnapshot(
    projectId: string,
    checkoutId: string,
  ): Promise<SwarmWorkspaceStateSnapshot> {
    if (this.ports.readWorkspaceSnapshot) {
      return await this.ports.readWorkspaceSnapshot(projectId, checkoutId);
    }
    return await readCheckoutWorkspaceSnapshot(this.ports.host(projectId), checkoutId);
  }

  /** Lightweight, non-mutating workspace capability summary for `<control><workspace .../></control>`. */
  private async getWorkspaceControlInfo(
    projectId: string,
    checkoutId: string,
  ): Promise<SwarmWakeDeltaWorkspaceInfo | null> {
    try {
      if (this.ports.readWorkspaceSnapshot) {
        const snap = await this.ports.readWorkspaceSnapshot(projectId, checkoutId);
        return {
          checkout_id: snap.checkout_id,
          is_git: snap.is_git,
          dirty: snap.dirty_files.length > 0,
          worktree_available: snap.is_git && Boolean(snap.head_oid),
        };
      }
      const host = this.ports.host(projectId);
      let files = host.files;
      if (host.checkouts && typeof host.checkouts.resolveContext === 'function') {
        try {
          const ctx = await host.checkouts.resolveContext(undefined, checkoutId);
          files = ctx.files;
        } catch {
          if (checkoutId !== PRIMARY_CHECKOUT_ID) {
            return {
              checkout_id: checkoutId,
              is_git: false,
              dirty: false,
              worktree_available: false,
            };
          }
        }
      }
      if (!files) {
        return {
          checkout_id: checkoutId,
          is_git: false,
          dirty: false,
          worktree_available: false,
        };
      }
      const summary = await gitSummary(files);
      if (!summary.is_git_repo || summary.state === 'unavailable') {
        return {
          checkout_id: checkoutId,
          is_git: false,
          dirty: false,
          worktree_available: false,
        };
      }
      return {
        checkout_id: checkoutId,
        is_git: true,
        dirty: Boolean(summary.dirty),
        worktree_available: !summary.branch.unborn && Boolean(summary.branch.oid),
      };
    } catch {
      return null;
    }
  }

  /**
   * Programmatic & internal helper: anchors `verified_tree_oid` on a member (or active
   * staging landing) to the live `tree_oid` of its checkout.
   */
  async anchorVerifiedTree(
    swarmId: string,
    target: { member_name?: string; checkout_id?: string },
  ): Promise<{ checkout_id: string; tree_oid: string }> {
    const swarm = this.store.getSwarm(swarmId);
    const targetMember = target.member_name
      ? this.store.getMember(swarmId, target.member_name)
      : target.checkout_id
        ? (this.store
            .listMembers(swarmId)
            .find(
              (m) =>
                m.workspace_mode === 'worktree' &&
                m.checkout_id === target.checkout_id,
            ) ?? null)
        : null;
    const checkoutId = target.checkout_id ?? targetMember?.checkout_id;
    if (!checkoutId) {
      fail('INVALID_REQUEST', 'Either member_name or checkout_id is required to anchor verification.');
    }
    const ws = await this.getWorkspaceSnapshot(swarm.project_id, checkoutId);
    if (!ws.tree_oid) {
      fail('GIT_UNAVAILABLE', `Checkout "${checkoutId}" has no Git tree_oid to anchor.`);
    }
    if (targetMember) {
      this.store.setMemberVerifiedTreeOid(swarmId, targetMember.name, ws.tree_oid);
    }
    const activeStaging = this.store.findActiveStagingLanding(swarmId);
    if (activeStaging && activeStaging.staging_checkout_id === checkoutId) {
      this.store.updateLanding(swarmId, activeStaging.id, {
        verified_tree_oid: ws.tree_oid,
      });
    }
    return { checkout_id: checkoutId, tree_oid: ws.tree_oid };
  }

  private recordLandedMemberTrees(
    swarmId: string,
    landingId: string,
    entries: Array<{ member_name: string; checkout_id: string; tree_oid: string | null }>,
  ): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `INSERT INTO swarm_member_landed_trees(
         swarm_id, member_name, checkout_id, landed_tree_oid, landing_id, landed_at
       ) VALUES(?, ?, ?, ?, ?, ?)
       ON CONFLICT(swarm_id, member_name) DO UPDATE SET
         checkout_id = excluded.checkout_id,
         landed_tree_oid = excluded.landed_tree_oid,
         landing_id = excluded.landing_id,
         landed_at = excluded.landed_at`,
    );
    for (const entry of entries) {
      if (!entry.tree_oid) continue;
      stmt.run(swarmId, entry.member_name, entry.checkout_id, entry.tree_oid, landingId, now);
    }
  }

  private getLandedMemberTreeOid(swarmId: string, memberName: string): string | null {
    const row = this.db
      .prepare(
        'SELECT landed_tree_oid FROM swarm_member_landed_trees WHERE swarm_id = ? AND member_name = ?',
      )
      .get(swarmId, memberName) as { landed_tree_oid?: unknown } | undefined;
    return typeof row?.landed_tree_oid === 'string' && row.landed_tree_oid
      ? row.landed_tree_oid
      : null;
  }

  private createHostLandingGitPort(projectId: string): SwarmLandingGitPort {
    if (this.ports.landingGitPort) {
      return this.ports.landingGitPort(projectId);
    }
    const host = this.ports.host(projectId);
    const workspaces = this.ports.workspaces;
    return createGitLandingPort({
      primaryRoot: host.files.root,
      primaryIdentity: host.files.rootIdentity,
      primaryCheckoutId: PRIMARY_CHECKOUT_ID,
      resolveCheckout: async (checkoutId) => {
        if (checkoutId === PRIMARY_CHECKOUT_ID) {
          const rec = host.checkouts
            ? await host.checkouts.ensurePrimary()
            : null;
          return {
            checkout_id: PRIMARY_CHECKOUT_ID,
            code_root: rec?.code_root ?? host.files.root,
            physical_key: rec?.physical_key ?? null,
            generation: rec?.generation ?? 1,
            branch: rec?.managed_branch_ref ?? null,
          };
        }
        const rec = host.checkouts?.getOptional(checkoutId) ?? null;
        if (!rec || (rec.status !== 'ready' && rec.status !== 'ready_degraded')) {
          fail('CHECKOUT_UNAVAILABLE', `Checkout "${checkoutId}" is not available.`);
        }
        return {
          checkout_id: rec.checkout_id,
          code_root: rec.code_root,
          physical_key: rec.physical_key,
          generation: rec.generation,
          branch: rec.managed_branch_ref,
        };
      },
      createWorktree: async ({ checkout_id, base_oid, branch }) => {
        if (!workspaces) {
          fail('INVALID_CONFIG', 'Workspaces manager is not configured on SwarmService.');
        }
        const primaryRec = host.checkouts ? await host.checkouts.ensurePrimary() : null;
        const checkoutMode = primaryRec?.subproject_prefix ? 'sparse_subproject' : 'full';
        const created = await workspaces.create(host, {
          id: checkout_id,
          ref: base_oid,
          branch,
          checkout_mode: checkoutMode,
        });
        const hostRec = host.checkouts.get(created.id);
        return {
          checkout_id: created.id,
          physical_key: hostRec.physical_key,
          code_root: created.code_root,
          generation: hostRec.generation,
        };
      },
      removeWorktree: async (checkoutId, options) => {
        if (!workspaces) return;
        await workspaces.remove(host, checkoutId, options);
      },
      integrateWorktree: workspaces
        ? async ({
            staging_checkout_id,
            changed_paths,
            overwrite_conflicts,
            idempotency_key,
          }) => {
            if (changed_paths.length === 0) {
              return { landed_commit_oid: null };
            }
            const compared = await workspaces.compare(host, staging_checkout_id, changed_paths);
            await workspaces.integrate(
              host,
              staging_checkout_id,
              changed_paths,
              compared.inspection_hash,
              idempotency_key,
              { overwrite_conflicts: overwrite_conflicts === true },
            );
            return { landed_commit_oid: null };
          }
        : undefined,
      computeTreeOid: async ({ checkout_id }) => {
        const ws = await this.getWorkspaceSnapshot(projectId, checkout_id);
        return ws.tree_oid;
      },
    });
  }

  private createHostLandingLeasePort(projectId: string): SwarmLandingLeasePort | undefined {
    if (this.ports.landingLeasePort) {
      return this.ports.landingLeasePort(projectId);
    }
    const checkoutLeases = this.ports.checkoutLeases;
    if (!checkoutLeases) return undefined;
    const host = this.ports.host(projectId);
    return {
      acquireMultiple: async (targets, ownerId) => {
        const leaseInputs = targets.map((t) => ({
          physical_checkout_key: t.physical_checkout_key,
          project_id: projectId,
          checkout_id: t.checkout_id,
          checkout_generation: t.checkout_generation,
          owner_kind: 'swarm_landing' as const,
          owner_id: ownerId,
        }));
        const res = checkoutLeases.tryAcquireMultiple(leaseInputs);
        if (!res.ok) {
          return {
            ok: false as const,
            reason: res.reason,
            holder_id: res.holder.owner_id,
          };
        }
        for (const lease of res.leases) {
          host.checkouts?.recordLeaseEpoch(lease.physical_checkout_key, lease.lease_epoch);
        }
        return {
          ok: true as const,
          release: async () => {
            for (const lease of res.leases) {
              checkoutLeases.completeRelease(lease.physical_checkout_key, ownerId, {
                grant_revoked: true,
                host_quiescent: true,
                worker_stopped_or_reconciled: true,
              });
            }
          },
        };
      },
    };
  }

  private createLandingDeps(projectId: string): SwarmLandingPipelineDeps {
    const leasePort = this.createHostLandingLeasePort(projectId);
    return {
      store: this.store,
      gitPort: this.createHostLandingGitPort(projectId),
      ...(leasePort ? { leasePort } : {}),
    };
  }

  private async computeHasUnlandedChanges(
    swarm: SwarmRecord,
    member: SwarmMemberRecord,
  ): Promise<boolean> {
    if (member.workspace_mode !== 'worktree' || member.checkout_id === PRIMARY_CHECKOUT_ID) {
      return false;
    }
    if (this.ports.hasUnlandedChanges) {
      return await this.ports.hasUnlandedChanges(swarm.project_id, member.checkout_id);
    }
    const host = this.ports.host(swarm.project_id);
    const rec = host.checkouts?.getOptional(member.checkout_id) ?? null;
    if (!rec || rec.status === 'removed' || rec.status === 'missing') {
      return false;
    }
    try {
      const gitPort = this.createHostLandingGitPort(swarm.project_id);
      const primary = await gitPort.inspectCheckout(PRIMARY_CHECKOUT_ID, swarm.base_oid);
      const inspected = await gitPort.inspectCheckout(member.checkout_id, primary.head_oid);
      if (!inspected.is_git) return false;
      if (inspected.dirty_files.length === 0 && inspected.ahead_commits === 0) {
        return false;
      }
      const landedTreeOid = this.getLandedMemberTreeOid(swarm.id, member.name);
      if (landedTreeOid && inspected.tree_oid && landedTreeOid === inspected.tree_oid) {
        return false;
      }
      return true;
    } catch {
      return true;
    }
  }

  private async cleanupMemberWorktree(
    projectId: string,
    checkoutId: string,
    action: SwarmWorktreeAction,
  ): Promise<{ removed: boolean; preserved: boolean; warning: string | null }> {
    if (!this.ports.workspaces || checkoutId === PRIMARY_CHECKOUT_ID) {
      return { removed: false, preserved: false, warning: null };
    }
    const host = this.ports.host(projectId);
    const rec = host.checkouts?.getOptional(checkoutId) ?? null;
    if (!rec || rec.status === 'removed') {
      return { removed: false, preserved: false, warning: null };
    }
    if (action === 'keep_branch') {
      try {
        await this.ports.workspaces.remove(host, checkoutId, {
          force: false,
          delete_branch: false,
        });
        return { removed: true, preserved: true, warning: null };
      } catch (err) {
        return {
          removed: false,
          preserved: true,
          warning:
            err instanceof Error
              ? err.message
              : 'Worktree has uncommitted changes; directory and branch preserved.',
        };
      }
    }
    try {
      await this.ports.workspaces.remove(host, checkoutId, {
        force: true,
        delete_branch: true,
      });
      return { removed: true, preserved: false, warning: null };
    } catch (err) {
      return {
        removed: false,
        preserved: false,
        warning: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private formatSwarmBranchName(swarmId: string, memberName: string): string {
    const shortSwarm =
      swarmId
        .replace(/^swarm_/, '')
        .replace(/[^a-zA-Z0-9._-]/g, '')
        .slice(0, 12) || 'swarm';
    const slug =
      memberName
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 32) || 'worker';
    return `swarm/${shortSwarm}/${slug}`;
  }

  private createEvidencePort(projectId: string): SwarmEvidenceHostPort {
    const host = this.ports.host(projectId);
    const toSnapshot = (opId: string): HostOperationSnapshot | null => {
      try {
        const op = host.store.localGet(opId);
        return {
          id: op.id,
          grant_id: op.grant_id,
          tool: op.tool,
          status: op.status,
          created_at: op.created_at,
          updated_at: op.updated_at,
          result: op.result,
          reconciled: host.store.reconciliation(op.id) !== null,
        };
      } catch {
        return null;
      }
    };
    return {
      recentReads: grants => host.swarmReads?.(grants) ?? [],
      getOperation: toSnapshot,
      listOperationsByGrant: (grantId: string, limit: number): HostOperationSnapshot[] => {
        try {
          const rows = host.store.db
            .prepare(
              'SELECT id FROM operations WHERE grant_id = ? ORDER BY created_at DESC, id DESC LIMIT ?',
            )
            .all(grantId, limit) as Array<{ id?: unknown }>;
          const out: HostOperationSnapshot[] = [];
          for (const row of rows) {
            if (typeof row.id === 'string') {
              const snap = toSnapshot(row.id);
              if (snap) out.push(snap);
            }
          }
          return out;
        } catch {
          return [];
        }
      },
      readCommandOutput: (opId: string): HostCommandOutputSnapshot | null => {
        const running = host.commands?.running?.get(opId)?.output?.();
        if (running) {
          return {
            stdout: running.stdout ?? '',
            stderr: running.stderr ?? '',
            truncated: Boolean(running.truncated),
          };
        }
        const snap = toSnapshot(opId);
        const res = snap?.result as {
          stdout?: unknown;
          stderr?: unknown;
          truncated?: unknown;
        } | null;
        if (!res || (typeof res.stdout !== 'string' && typeof res.stderr !== 'string')) {
          return null;
        }
        return {
          stdout: typeof res.stdout === 'string' ? res.stdout : '',
          stderr: typeof res.stderr === 'string' ? res.stderr : '',
          truncated: res.truncated === true,
        };
      },
      getCheckoutTree: async (checkoutId: string): Promise<CheckoutTreeSnapshot | null> => {
        const ws = await this.getWorkspaceSnapshot(projectId, checkoutId);
        return {
          checkout_id: ws.checkout_id,
          head_oid: ws.head_oid,
          tree_oid: ws.tree_oid,
          changed_paths: ws.dirty_files.map((d) => d.path),
          is_git: ws.is_git,
        };
      },
    };
  }

  private getLastSettledMemberSession(
    swarmId: string,
    memberName: string,
  ): { session_id: string; board_seq: number; status: string } | null {
    const row = this.db
      .prepare(
        `SELECT session_id, board_seq_at_settle, status
         FROM swarm_member_sessions
         WHERE swarm_id = ? AND member_name = ? AND status IN ('succeeded', 'failed', 'cancelled')
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(swarmId, memberName) as
      | { session_id?: unknown; board_seq_at_settle?: unknown; status?: unknown }
      | undefined;
    if (!row || typeof row.session_id !== 'string') return null;
    return {
      session_id: row.session_id,
      board_seq: typeof row.board_seq_at_settle === 'number' ? row.board_seq_at_settle : 0,
      status: typeof row.status === 'string' ? row.status : 'succeeded',
    };
  }

  private lookupHostConversation(
    projectId: string,
    conversationId: string,
  ): {
    agent_profile_id: string;
    checkout_id: string;
    model?: string | null;
    model_provider?: string | null;
    reasoning_effort?: string | null;
  } {
    if (this.ports.resolveHostConversation) {
      return this.ports.resolveHostConversation(conversationId);
    }
    const row = this.db
      .prepare(
        `SELECT agent_profile_id, runtime_options_json, checkout_id
         FROM conversations
         WHERE id = ? AND project_id = ? AND deleted_at IS NULL AND archived_at IS NULL`,
      )
      .get(conversationId, projectId) as
      | {
          agent_profile_id?: unknown;
          runtime_options_json?: unknown;
          checkout_id?: unknown;
        }
      | undefined;
    if (!row || typeof row.agent_profile_id !== 'string') {
      fail('NOT_FOUND', `Host conversation "${conversationId}" was not found.`);
    }
    let model: string | null = null;
    let modelProvider: string | null = null;
    let reasoningEffort: string | null = null;
    if (typeof row.runtime_options_json === 'string' && row.runtime_options_json) {
      try {
        const parsed = JSON.parse(row.runtime_options_json) as {
          model?: unknown;
          model_provider?: unknown;
          reasoning_effort?: unknown;
        };
        if (typeof parsed.model === 'string') model = parsed.model;
        if (typeof parsed.model_provider === 'string') modelProvider = parsed.model_provider;
        if (typeof parsed.reasoning_effort === 'string') reasoningEffort = parsed.reasoning_effort;
      } catch {
        /* Ignore malformed historical options JSON. */
      }
    }
    return {
      agent_profile_id: row.agent_profile_id,
      checkout_id:
        typeof row.checkout_id === 'string' && row.checkout_id ? row.checkout_id : 'primary',
      model,
      model_provider: modelProvider,
      reasoning_effort: reasoningEffort,
    };
  }

  /** Looks up a Swarm bootstrapped in-place from an ordinary conversation turn grant. */
  findBootstrappedSwarmForGrant(grantId: string): SwarmRecord | null {
    try {
      return this.store.findSwarmByBootstrapGrantId(grantId);
    } catch {
      return null;
    }
  }

  private lookupOrdinaryConversationForGrant(grant: Grant): {
    conversationId: string;
    isSidecar: boolean;
  } | null {
    try {
      const hasTurns = this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_turns'")
        .get();
      if (!hasTurns) return null;
      const turnRow = this.db
        .prepare(
          'SELECT conversation_id FROM conversation_turns WHERE grant_id = ? ORDER BY sequence DESC LIMIT 1',
        )
        .get(grant.id) as { conversation_id?: string } | undefined;
      if (!turnRow?.conversation_id) return null;
      const conversationId = String(turnRow.conversation_id);
      const convRow = this.db
        .prepare('SELECT project_id, sidecar_of FROM conversations WHERE id = ?')
        .get(conversationId) as { project_id?: string; sidecar_of?: string | null } | undefined;
      if (!convRow || convRow.project_id !== grant.workspace_id) return null;
      return { conversationId, isSidecar: Boolean(convRow.sidecar_of) };
    } catch {
      return null;
    }
  }

  private watchBootstrapTurnCompletion(
    swarmId: string,
    sessionId: string,
    grantId: string,
  ): void {
    const donePromise = this.ports.sessions.live?.get(sessionId)?.done;
    if (!donePromise) return;
    void donePromise.then(() => {
      if (this.closed) return;
      try {
        const current = this.store.getSwarm(swarmId);
        if (current.bootstrap_grant_id === grantId) {
          this.store.setBootstrapGrantId(swarmId, null);
        }
        const coord = this.store.getMember(swarmId, SWARM_COORDINATOR_NAME);
        if (coord.active_grant_id === grantId || coord.active_session_id === sessionId) {
          let nativeSessionId = coord.native_session_id;
          try {
            const sRow = this.db
              .prepare('SELECT native_session_id FROM agent_sessions WHERE id = ?')
              .get(sessionId) as { native_session_id?: string | null } | undefined;
            if (typeof sRow?.native_session_id === 'string' && sRow.native_session_id) {
              nativeSessionId = sRow.native_session_id;
            }
          } catch {
            /* Ignore in minimal test DBs. */
          }
          this.updateMemberStateAndEmit(
            swarmId,
            SWARM_COORDINATOR_NAME,
            {
              member_state: 'waiting',
              runtime_state: 'warm',
              active_session_id: null,
              active_grant_id: null,
              native_session_id: nativeSessionId,
            },
            current.project_id,
          );
        }
        // Now dispatch any workers spawned during the bootstrap turn.
        for (const m of this.store.listMembers(swarmId)) {
          if (
            m.role === 'worker' &&
            (m.member_state === 'queued' || m.member_state === 'waiting') &&
            m.pending_wake_seq > m.delivered_seq
          ) {
            this.scheduleWake(swarmId, m.name, SWARM_COORDINATOR_NAME, 0);
          }
        }
      } catch {
        /* Swarm may have been shut down before bootstrap turn finished. */
      }
    });
  }

  private async bootstrapSwarmFromOrdinaryGrant(
    grant: Grant,
    initialBrief: string,
  ): Promise<{ swarm: SwarmRecord; member: SwarmMemberRecord; bootstrapped: boolean }> {
    const mode = this.ports.getSwarmAutoBootstrapMode?.() ?? 'on_user_request';
    if (mode === 'manual_only') {
      fail(
        'SWARM_NOT_ACTIVE',
        'Automatic Swarm bootstrap is disabled in preferences (manual_only). Start a Swarm explicitly from the UI.',
      );
    }
    const ordinary = this.lookupOrdinaryConversationForGrant(grant);
    if (!ordinary) {
      fail('SCOPE_DENIED', 'This session grant is not bound to a conversation eligible for Swarm bootstrap.');
    }
    if (ordinary.isSidecar) {
      fail('SCOPE_DENIED', 'Call sidecar sessions cannot bootstrap a Swarm.');
    }
    const existingActive = this.store.findActiveSwarmForConversation(ordinary.conversationId);
    if (existingActive) {
      this.store.setBootstrapGrantId(existingActive.id, grant.id);
      const coord = this.store.getMember(existingActive.id, SWARM_COORDINATOR_NAME);
      return { swarm: this.store.getSwarm(existingActive.id), member: coord, bootstrapped: false };
    }
    const hostConv = this.lookupHostConversation(ordinary.conversationId, grant.workspace_id);
    const profile = this.ports.profiles.get(hostConv.agent_profile_id);
    const provider = swarmProviderSchema.parse(profile.provider);
    const swarmId = 'swarm_' + randomUUID().replaceAll('-', '').slice(0, 16);
    const coordinatorMemberId = 'sm_' + randomUUID().replaceAll('-', '').slice(0, 16);
    // Strict anti-privilege-escalation: only full_access grants may establish a writable Swarm ceiling.
    const permissionCeiling =
      grant.permission_mode === 'full_access' ? ('workspace_full' as const) : ('read_only' as const);
    const writeCeilingConfirmed = permissionCeiling === 'workspace_full';
    const ephemeralDshHome =
      provider === 'dsh'
        ? this.ephemeralDshHomePath(grant.workspace_id, swarmId, coordinatorMemberId)
        : null;
    const created = this.store.createSwarm({
      swarm_id: swarmId,
      project_id: grant.workspace_id,
      host_conversation_id: ordinary.conversationId,
      title: initialBrief.slice(0, 120) || 'Auto-started Swarm',
      goal: initialBrief.slice(0, 4000) || 'Multi-model collaboration',
      initial_prompt: initialBrief.slice(0, 4000) || 'Lazy Swarm bootstrapped from conversation.',
      attachments: [],
      permission_ceiling: permissionCeiling,
      write_ceiling_confirmed: writeCeilingConfirmed,
      base_mode: 'head',
      wake_limit_mode: 'adaptive',
      max_active_workers: SWARM_DEFAULT_MAX_ACTIVE_WORKERS,
      idempotency_key: 'swarm_bootstrap_' + grant.id,
      coordinator: {
        member_id: coordinatorMemberId,
        agent_profile_id: profile.id,
        provider,
        node_id: profile.node_id,
        model: hostConv.model ?? profile.model ?? null,
        reasoning_effort: hostConv.reasoning_effort ?? profile.reasoning_effort ?? null,
        checkout_id: hostConv.checkout_id,
        ephemeral_dsh_home: ephemeralDshHome,
      },
      authorized_slots: [],
    });
    this.store.setBootstrapGrantId(created.swarm.id, grant.id);
    const isLiveTurn = Boolean(this.ports.sessions.live?.get(grant.session_id)?.done);
    this.store.updateMemberState(created.swarm.id, SWARM_COORDINATOR_NAME, {
      member_state: isLiveTurn ? 'working' : 'waiting',
      runtime_state: isLiveTurn ? 'active' : 'warm',
      active_session_id: isLiveTurn ? grant.session_id : null,
      active_grant_id: grant.id,
      delivered_seq: created.initial_message.seq,
      acked_seq: created.initial_message.seq,
    });
    this.hostParentSessionBySwarm.set(created.swarm.id, grant.session_id);
    if (!created.swarm.base_oid) {
      const baseSnap = await this.getWorkspaceSnapshot(grant.workspace_id, hostConv.checkout_id).catch(
        () => null,
      );
      if (baseSnap?.is_git && baseSnap.head_oid) {
        this.store.updateSwarmBaseOid(created.swarm.id, baseSnap.head_oid);
      }
    }
    this.emit('swarm.started', {
      swarm_id: created.swarm.id,
      project_id: created.swarm.project_id,
      host_conversation_id: created.swarm.host_conversation_id,
      bootstrapped: true,
    });
    if (isLiveTurn) {
      this.watchBootstrapTurnCompletion(created.swarm.id, grant.session_id, grant.id);
    }
    return {
      swarm: this.store.getSwarm(created.swarm.id),
      member: this.store.getMember(created.swarm.id, SWARM_COORDINATOR_NAME),
      bootstrapped: true,
    };
  }

  private authenticateCaller(grant: Grant): { swarm: SwarmRecord; member: SwarmMemberRecord } {
    if (!grant.swarm) {
      const bootstrapped = this.findBootstrappedSwarmForGrant(grant.id);
      if (!bootstrapped) {
        fail('SCOPE_DENIED', 'This session grant is not bound to an active Swarm member.');
      }
      if (bootstrapped.project_id !== grant.workspace_id) {
        fail('SCOPE_DENIED', 'Swarm belongs to another project.');
      }
      const ordinary = this.lookupOrdinaryConversationForGrant(grant);
      if (!ordinary || ordinary.conversationId !== bootstrapped.host_conversation_id) {
        fail('SCOPE_DENIED', 'Bootstrapped Swarm grant does not match host conversation.');
      }
      const member = this.store.getMember(bootstrapped.id, SWARM_COORDINATOR_NAME);
      if (member.member_state === 'killed') {
        fail('SCOPE_DENIED', 'Killed Swarm member cannot invoke Swarm tools.');
      }
      return { swarm: bootstrapped, member };
    }
    const swarm = this.store.getSwarm(grant.swarm.swarm_id);
    if (swarm.project_id !== grant.workspace_id) {
      fail('SCOPE_DENIED', 'Swarm belongs to another project.');
    }
    const member = this.store.getMemberById(grant.swarm.member_id);
    if (
      member.swarm_id !== swarm.id ||
      member.name !== grant.swarm.member_name ||
      member.role !== grant.swarm.role ||
      member.depth !== grant.swarm.depth
    ) {
      fail('SCOPE_DENIED', 'Swarm grant identity mismatch.');
    }
    if (member.active_grant_id !== grant.id) {
      fail('SCOPE_DENIED', 'Swarm grant is not the active turn grant for this member.');
    }
    if (member.member_state === 'killed') {
      fail('SCOPE_DENIED', 'Killed Swarm member cannot invoke Swarm tools.');
    }
    return { swarm, member };
  }

  private assertToolDepth(member: SwarmMemberRecord, tool: string): void {
    if (COORDINATOR_ONLY_TOOLS.has(tool) && member.depth !== 0) {
      fail('SCOPE_DENIED', `Tool "${tool}" is restricted to the Swarm coordinator.`);
    }
    if (DEPTH_0_OR_1_TOOLS.has(tool) && member.depth > 1) {
      fail(
        'SCOPE_DENIED',
        `Tool "${tool}" is unavailable at Swarm depth ${member.depth} (maximum spawn depth is 2).`,
      );
    }
  }

  /**
   * Executes Phase 2 Track 2 (`priority='urgent'`) delivery against any currently `working` target.
   * - Claude/Codex/AGY with supported capability: single coalesced native `interject()`.
   *   - `accepted` -> advances `delivered_seq`, returns `mid_turn_steer`.
   *   - `rejected` -> lossless fallback to `queued_next_turn` (never `unknown`).
   *   - `unknown` -> immediately fences target member to `unknown` (never resends new key).
   * - DSH / unsteerable: returns honest `queued_next_turn (provider_no_native_steer)`, OR
   *   cancels active turn and immediately re-queues if `interruptIfUnsteerable === true`.
   */
  private async deliverUrgentToWorkingTargets(
    swarm: SwarmRecord,
    urgentSeq: number,
    targetNames: readonly string[],
    interruptIfUnsteerable: boolean,
  ): Promise<SwarmUrgentDeliveryReceipt[]> {
    const receipts: SwarmUrgentDeliveryReceipt[] = [];
    for (const targetName of targetNames) {
      const target = this.store.getMember(swarm.id, targetName);
      if (target.member_state !== 'working' || !target.active_session_id) continue;

      const sessionId = target.active_session_id;
      const capability =
        this.ports.interjectionCapability?.(sessionId) ??
        this.ports.sessions.conversationRuntimes?.interjectionCapabilityForSession(sessionId) ?? {
          supported: false,
          reason:
            target.provider === 'dsh'
              ? 'provider_no_native_steer'
              : 'NATIVE_STEERING_UNSUPPORTED',
        };

      if (!capability.supported) {
        if (interruptIfUnsteerable) {
          this.clearWakeTimer(swarm.id, target.name);
          this.cancelActiveSessionQuietly(swarm.project_id, target);
          this.updateMemberStateAndEmit(
            swarm.id,
            target.name,
            {
              member_state: 'queued',
              runtime_state: 'cold',
              active_session_id: null,
              active_grant_id: null,
            },
            swarm.project_id,
          );
          this.scheduleWake(swarm.id, target.name, SWARM_COORDINATOR_NAME, 0);
          receipts.push({
            target_name: target.name,
            delivery: 'cancelled_and_requeued',
            status: 'cancelled_requeued',
            native_steer: 'unsupported_by_provider',
            reason: capability.reason ?? 'provider_no_native_steer',
          });
        } else {
          receipts.push({
            target_name: target.name,
            delivery: 'queued_next_turn',
            status: 'rejected',
            native_steer: 'unsupported_by_provider',
            reason: capability.reason ?? 'provider_no_native_steer',
          });
        }
        continue;
      }

      const delta = this.router.buildWakeDeltaEnvelope(swarm.id, target.name, {
        to_seq: urgentSeq,
      });
      let steerText = delta.xml;
      if (target.depth === 0) {
        const slotsXml = formatAuthorizedSlotsXml(
          this.store.listAuthorizedSlots(swarm.id),
          swarm.epoch,
        );
        if (slotsXml) {
          steerText = `${slotsXml}\n\n${delta.xml}`;
        }
      }
      const steerId =
        'swarm-urgent-' +
        hash(canonical([swarm.id, target.name, sessionId, urgentSeq])).slice(7, 47);

      let result: NativeInterjectionResult;
      try {
        const interjectFn =
          this.ports.interjectSession ??
          (this.ports.sessions.conversationRuntimes
            ? (sid: string, input: { id: string; text: string }) =>
                this.ports.sessions.conversationRuntimes!.interjectForSession(sid, input)
            : null);
        if (!interjectFn) {
          result = {
            status: 'rejected',
            delivery: 'current_turn',
            reason: 'NATIVE_STEERING_UNSUPPORTED',
          };
        } else {
          result = await interjectFn(sessionId, { id: steerId, text: steerText });
        }
      } catch (error) {
        result = {
          status: 'unknown',
          delivery: 'current_turn',
          reason: error instanceof Error ? error.message : 'NATIVE_RECEIPT_UNAVAILABLE',
        };
      }

      if (result.status === 'accepted') {
        this.store.advanceDeliveredSeq(swarm.id, target.name, urgentSeq);
        receipts.push({
          target_name: target.name,
          delivery: 'mid_turn_steer',
          status: 'accepted',
          native_steer: 'supported',
          ...(result.native_message_id ? { native_message_id: result.native_message_id } : {}),
        });
      } else if (result.status === 'rejected') {
        receipts.push({
          target_name: target.name,
          delivery: 'queued_next_turn',
          status: 'rejected',
          native_steer: 'supported',
          reason: result.reason ?? 'STEER_REJECTED',
        });
      } else {
        // Honest uncertainty fence: never resend with a new key!
        this.clearWakeTimer(swarm.id, target.name);
        this.updateMemberStateAndEmit(
          swarm.id,
          target.name,
          {
            member_state: 'unknown',
            runtime_state: 'cold',
            last_error: {
              code: 'URGENT_STEER_UNCONFIRMED',
              message:
                result.reason ??
                'Native urgent steer receipt was unconfirmed; member is fenced in unknown state.',
            },
          },
          swarm.project_id,
        );
        receipts.push({
          target_name: target.name,
          delivery: 'unknown_fenced',
          status: 'unknown',
          native_steer: 'supported',
          reason: result.reason ?? 'URGENT_STEER_UNCONFIRMED',
        });
      }
    }
    return receipts;
  }

  private assertSwarmArtifactIdsAuthorized(
    swarmId: string,
    grant: Grant,
    artifactIds: readonly string[],
  ): string[] {
    if (artifactIds.length === 0) return [];
    const allowed = new Set<string>([
      ...(grant.artifact_ids ?? []),
      ...this.store.listSwarmArtifactIds(swarmId),
    ]);
    let host: Host | null = null;
    try {
      host = this.ports.host(grant.workspace_id);
    } catch {
      host = null;
    }
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const artifactId of artifactIds) {
      if (!allowed.has(artifactId) && !host?.grantHasArtifact?.(grant, artifactId)) {
        fail(
          'SCOPE_DENIED',
          `Artifact "${artifactId}" is not authorized for Swarm "${swarmId}".`,
        );
      }
      if (!seen.has(artifactId)) {
        seen.add(artifactId);
        unique.push(artifactId);
      }
    }
    return unique;
  }

  private readMemberPlanSummary(
    swarmId: string,
    member: SwarmMemberRecord,
  ): { total: number; completed: number; current_step: string | null } | null {
    let sessionId: string | null = member.active_session_id ?? null;
    let status = member.member_state === 'working' ? 'running' : 'succeeded';
    if (!sessionId) {
      try {
        const latest = this.db
          .prepare(
            `SELECT session_id, status
             FROM swarm_member_sessions
             WHERE swarm_id = ? AND member_name = ?
             ORDER BY created_at DESC, rowid DESC
             LIMIT 1`,
          )
          .get(swarmId, member.name) as { session_id?: unknown; status?: unknown } | undefined;
        if (typeof latest?.session_id === 'string' && latest.session_id) {
          sessionId = latest.session_id;
          if (typeof latest.status === 'string' && latest.status) {
            status = latest.status;
          }
        }
      } catch {
        sessionId = null;
      }
    }
    if (!sessionId) return null;
    try {
      const projected = this.readSessionAssistantOutput(sessionId, status);
      const plan = projected?.output?.plan;
      if (!plan || !Array.isArray(plan.items) || plan.items.length === 0) return null;
      const total = plan.items.length;
      const completed = plan.items.filter((item) => item.status === 'completed').length;
      const current =
        plan.items.find((item) => item.status === 'in_progress') ??
        plan.items.find((item) => item.status === 'pending') ??
        null;
      return {
        total,
        completed,
        current_step: current ? current.text : null,
      };
    } catch {
      return null;
    }
  }

  /**
   * Read-only busy-worker Swarm board hint attached to non-`swarm_*` Host tool responses.
   * Never mutates `delivered_seq` or `acked_seq`.
   */
  scopedSwarmHint(
    grant: Grant,
  ): { unread_count: number; has_urgent: boolean; hint: string } | null {
    if (this.closed || !grant.swarm || grant.swarm.role !== 'worker') return null;
    try {
      const swarm = this.store.getSwarm(grant.swarm.swarm_id);
      if (swarm.project_id !== grant.workspace_id) return null;
      const member = this.store.getMember(swarm.id, grant.swarm.member_name);
      if (
        member.member_id !== grant.swarm.member_id ||
        member.active_grant_id !== grant.id ||
        member.member_state !== 'working' ||
        swarm.board_head_seq <= member.delivered_seq
      ) {
        return null;
      }
      const page = this.store.readBoardMessages(swarm.id, {
        from_seq: member.delivered_seq + 1,
        to_seq: swarm.board_head_seq,
        limit: 200,
      });
      const unreadExternal = page.messages.filter((msg) => msg.sender_name !== member.name);
      if (unreadExternal.length === 0) return null;
      return {
        unread_count: unreadExternal.length,
        has_urgent: unreadExternal.some((msg) => msg.priority === 'urgent'),
        hint: 'New Swarm board messages pending; call swarm_read_board when safe.',
      };
    } catch {
      return null;
    }
  }

  /**
   * Authoritative MCP tool dispatch entry wired from `Host.scopedSwarmTool`.
   * Caller identity is derived solely from the authenticated `grant`, never from tool arguments.
   */
  async invoke(
    grant: Grant,
    tool: string,
    rawArgs: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    let bootstrappedInThisCall = false;
    let swarm: SwarmRecord;
    let member: SwarmMemberRecord;

    if (!grant.swarm && !this.findBootstrappedSwarmForGrant(grant.id)) {
      if (tool === 'swarm_models') {
        const args = swarmToolSchemas.swarm_models.parse(rawArgs);
        if (args.target_name && args.target_name !== SWARM_COORDINATOR_NAME) {
          fail(
            'SWARM_NOT_ACTIVE',
            'No active Swarm exists yet; omit target_name to inspect your own profile models.',
          );
        }
        const ordinary = this.lookupOrdinaryConversationForGrant(grant);
        if (!ordinary || ordinary.isSidecar) {
          fail('SCOPE_DENIED', 'This session is not eligible to inspect Swarm profile models.');
        }
        const hostConv = this.lookupHostConversation(ordinary.conversationId, grant.workspace_id);
        const profile = this.ports.profiles.get(hostConv.agent_profile_id);
        const catalog = this.ports.listModels
          ? await this.ports.listModels(hostConv.agent_profile_id)
          : null;
        return {
          swarm_active: false,
          target_name: SWARM_COORDINATOR_NAME,
          agent_profile_id: profile.id,
          provider: profile.provider,
          node_id: profile.node_id,
          current_model: hostConv.model ?? profile.model ?? null,
          current_reasoning_effort: hostConv.reasoning_effort ?? profile.reasoning_effort ?? null,
          pending_model_switch: null,
          catalog,
          scope_note:
            'No Swarm is active yet. Call swarm_spawn (omitting authorized_slot_id) when the user explicitly requests multi-model collaboration to bootstrap a Swarm in-place with any model from this profile.',
        };
      }
      if (tool === 'swarm_spawn') {
        const parsedSpawn = swarmToolSchemas.swarm_spawn.parse(rawArgs);
        if (parsedSpawn.authorized_slot_id !== undefined) {
          fail(
            'SCOPE_DENIED',
            'Cross-vendor authorized_slot_id cannot be used during automatic Swarm bootstrap; omit authorized_slot_id to spawn models from your own agent profile.',
          );
        }
        const boot = await this.bootstrapSwarmFromOrdinaryGrant(grant, parsedSpawn.brief);
        swarm = boot.swarm;
        member = boot.member;
        bootstrappedInThisCall = boot.bootstrapped;
      } else {
        fail(
          'SWARM_NOT_ACTIVE',
          `No active Swarm exists in this conversation yet for "${tool}". Call swarm_models to inspect available models or swarm_spawn when the user requests multi-model collaboration.`,
        );
      }
    } else {
      const auth = this.authenticateCaller(grant);
      swarm = auth.swarm;
      member = auth.member;
    }

    this.assertToolDepth(member, tool);
    this.memberActivityMs.set(this.memberKey(swarm.id, member.name), this.nowMs());

    let data: Record<string, unknown>;
    switch (tool) {
      case 'swarm_status': {
        const args = swarmToolSchemas.swarm_status.parse(rawArgs);
        const snap = this.snapshotWithBadges(swarm.id);
        const killed = snap.members.filter((m) => m.member_state === 'killed');
        const order = ['working', 'spawning', 'queued', 'waiting', 'waiting_for_user', 'paused', 'stopped', 'failed', 'unknown', 'killing', 'killed'];
        const rank = (m: SwarmMemberRecord) => { if (m.role === 'coordinator') return -1; const i = order.indexOf(m.member_state); return i < 0 ? order.length : i; };
        const members = snap.members
          .filter((m) => args.include_killed || m.member_state !== 'killed' || m.role === 'coordinator' || m.name === member.name)
          .sort((a, b) => rank(a) - rank(b));
        data = {
          swarm: {
            id: snap.swarm.id,
            title: snap.swarm.title,
            goal: snap.swarm.goal,
            status: snap.swarm.status,
            attention_reason: snap.swarm.attention_reason,
            permission_ceiling: snap.swarm.permission_ceiling,
            epoch: snap.swarm.epoch,
            board_head_seq: snap.swarm.board_head_seq,
            max_active_workers: snap.swarm.max_active_workers,
          },
          overview: snap.swarm.overview,
          budget: snap.budget,
          your_identity: {
            name: member.name,
            role: member.role,
            depth: member.depth,
            permission: member.permission,
            checkout_id: member.checkout_id,
          },
          killed_members_count: killed.length,
          ...(!args.include_killed && killed.length > 0
            ? { killed_member_names: killed.slice(-10).map((m) => m.name) }
            : {}),
          members: this.memberProbes(snap.swarm, members).map(({ member: m, ...probe }) => ({
            last_activity_age_ms: Math.max(0, this.nowMs() - probe.last_activity_ms),
            activity_phase: probe.activity_phase,
            activity_source: probe.activity_source,
            waiting_for: probe.scheduler?.state === 'queued' ? 'queue' : probe.waiting_for,
            running_commands_count: probe.running_commands_count,
            local_process_alive: probe.local_process_alive,
            name: m.name,
            provider: m.provider,
            node_id: m.node_id,
            role: m.role,
            depth: m.depth,
            spawned_by: m.spawned_by,
            origin: m.origin,
            model: m.model,
            reasoning_effort: m.reasoning_effort,
            pending_model_switch: m.pending_model_switch,
            permission: m.permission,
            workspace_mode: m.workspace_mode,
            checkout_id: m.checkout_id,
            member_state: m.member_state,
            runtime_state: m.runtime_state,
            delivered_seq: m.delivered_seq,
            acked_seq: m.acked_seq,
            unread_seq_lag: Math.max(0, snap.swarm.board_head_seq - m.delivered_seq),
            pending_wake_seq: m.pending_wake_seq,
            plan_summary: this.readMemberPlanSummary(swarm.id, m),
            verified_tree_oid: m.verified_tree_oid,
            last_error: sanitizeSwarmMemberError(m.last_error),
          })),
          paused_loop_edges: snap.active_loop_edges.filter((edge) => edge.paused),
          schedules: snap.schedules,
          authorized_slots:
            member.depth === 0
              ? snap.authorized_slots
                  .filter((slot) => slot.max_instances > 0)
                  .map((slot) => ({
                    slot_id: slot.slot_id,
                    provider: slot.provider,
                    node_id: slot.node_id,
                    model: slot.model,
                    ...(slot.model_provider ? { model_provider: slot.model_provider } : {}),
                    reasoning_effort: slot.reasoning_effort,
                    spawned_count: slot.spawned_count,
                    display_label: slot.display_label,
                  }))
              : [],
        };
        break;
      }

      case 'swarm_post': {
        const args = swarmToolSchemas.swarm_post.parse(rawArgs);
        const validatedArtifactIds = this.assertSwarmArtifactIdsAuthorized(
          swarm.id,
          grant,
          args.artifact_ids,
        );
        const turnKey = this.memberKey(swarm.id, member.name);
        this.memberActivityMs.set(turnKey, this.nowMs());
        this.turnPostCount.set(turnKey, (this.turnPostCount.get(turnKey) ?? 0) + 1);

        // Batch B: Automatically collect & verify Host-attested evidence (anti-forgery).
        const evidencePort = this.createEvidencePort(swarm.project_id);
        const memberGrants = this.collectMemberGrantIds(swarm.id, member);
        const collected = await collectPostAttestedEvidence({
          host: evidencePort,
          member,
          memberGrantIds: memberGrants,
          activeGrantId: grant.id,
          kind: args.kind,
          explicitOpIds: args.evidence_op_ids,
        });
        const turnSignals = extractTurnEvidenceSignals(evidencePort, grant.id);

        const routed = this.router.routePost(
          swarm.id,
          member.name,
          {
            idempotency_key: args.idempotency_key,
            kind: args.kind,
            priority: args.priority,
            body: args.body,
            mentions: args.mentions,
            reply_to_seq: args.reply_to_seq,
            artifact_ids: validatedArtifactIds,
            evidence_op_ids: args.evidence_op_ids,
            attested_evidence: collected.evidence,
          },
          { had_external_evidence: turnSignals.had_external_evidence },
        );

        // Batch C: Automatic verified_tree_oid anchoring when a Verifier on target_checkout
        // posts a passing, non-stale verdict backed by Host-attested evidence.
        let anchoredVerification: {
          checkout_id: string;
          verified_tree_oid: string;
          target_member?: string;
          landing_id?: string;
        } | null = null;
        if (
          args.kind === 'result' &&
          !routed.replayed &&
          member.workspace_mode === 'target_checkout' &&
          collected.evidence &&
          collected.evidence.stale_against_current_tree !== true &&
          collected.evidence.operations.length > 0 &&
          collected.evidence.operations.every(
            (op) =>
              op.status === 'succeeded' &&
              (op.exit_code === null || op.exit_code === undefined || op.exit_code === 0) &&
              op.timed_out !== true &&
              op.cancelled !== true,
          )
        ) {
          const verifiedWs = await this.getWorkspaceSnapshot(swarm.project_id, member.checkout_id);
          if (verifiedWs.tree_oid) {
            const ownerMember = this.store
              .listMembers(swarm.id)
              .find(
                (m) =>
                  m.workspace_mode === 'worktree' && m.checkout_id === member.checkout_id,
              );
            if (ownerMember) {
              this.store.setMemberVerifiedTreeOid(swarm.id, ownerMember.name, verifiedWs.tree_oid);
              anchoredVerification = {
                checkout_id: member.checkout_id,
                verified_tree_oid: verifiedWs.tree_oid,
                target_member: ownerMember.name,
              };
            }
            const activeStaging = this.store.findActiveStagingLanding(swarm.id);
            if (activeStaging && activeStaging.staging_checkout_id === member.checkout_id) {
              this.store.updateLanding(swarm.id, activeStaging.id, {
                verified_tree_oid: verifiedWs.tree_oid,
              });
              anchoredVerification = {
                checkout_id: member.checkout_id,
                verified_tree_oid: verifiedWs.tree_oid,
                ...(anchoredVerification?.target_member
                  ? { target_member: anchoredVerification.target_member }
                  : {}),
                landing_id: activeStaging.id,
              };
            }
          }
        }

        // Track 2: urgent delivery against currently working targets (native steer / DSH fallback).
        let urgentDeliveries: SwarmUrgentDeliveryReceipt[] = [];
        if (args.priority === 'urgent' && !routed.replayed && validatedArtifactIds.length === 0) {
          const workingTargets = routed.receipts
            .filter((r) => r.status === 'deferred_working')
            .map((r) => r.target_name);
          if (workingTargets.length > 0) {
            urgentDeliveries = await this.deliverUrgentToWorkingTargets(
              swarm,
              routed.message.seq,
              workingTargets,
              args.interrupt_if_unsteerable,
            );
          }
        }

        if (!routed.replayed) {
          for (const receipt of routed.receipts) {
            if (receipt.status === 'deferred_working') {
              this.deferredUncountedWakes.add(this.memberKey(swarm.id, receipt.target_name));
            }
          }
        }
        for (const planned of routed.wakes) {
          this.scheduleWake(
            swarm.id,
            planned.member_name,
            member.name,
            computeWakeDebounceMs(args.kind, false, planned.priority),
          );
        }
        for (const breaker of routed.circuit_breakers) {
          if (breaker.escalated_to) {
            this.scheduleWake(swarm.id, breaker.escalated_to, null, 0);
          }
        }
        this.emit('swarm.board.posted', {
          swarm_id: swarm.id,
          project_id: swarm.project_id,
          seq: routed.message.seq,
          sender: member.name,
          kind: args.kind,
          priority: args.priority,
        });
        const freshBoardHead = this.store.getSwarm(swarm.id).board_head_seq;
        const targetDeliveryStates = routed.receipts.map((receipt) => {
          const targetMember = this.store.getMember(swarm.id, receipt.target_name);
          return {
            target_name: targetMember.name,
            delivery_status: receipt.status,
            member_state: targetMember.member_state,
            runtime_state: targetMember.runtime_state,
            delivered_seq: targetMember.delivered_seq,
            acked_seq: targetMember.acked_seq,
            pending_wake_seq: targetMember.pending_wake_seq,
            unread_seq_lag: Math.max(0, freshBoardHead - targetMember.delivered_seq),
          };
        });
        data = {
          seq: routed.message.seq,
          id: routed.message.id,
          replayed: routed.replayed,
          delivery_receipts: routed.receipts,
          target_delivery_states: targetDeliveryStates,
          ...(urgentDeliveries.length > 0 ? { urgent_deliveries: urgentDeliveries } : {}),
          ...(collected.evidence ? { attested_evidence: collected.evidence } : {}),
          ...(collected.unverified_refs.length > 0
            ? { unverified_evidence_refs: collected.unverified_refs }
            : {}),
          ...(anchoredVerification ? { verification_anchored: anchoredVerification } : {}),
          woken_members: routed.wakes.map((w) => w.member_name),
          soft_warnings: routed.soft_warnings,
          circuit_breakers: routed.circuit_breakers,
          budget: routed.budget,
        };
        break;
      }

      case 'swarm_read_board': {
        const args = swarmToolSchemas.swarm_read_board.parse(rawArgs);
        const page = this.store.readBoardMessages(swarm.id, {
          from_seq: args.from_seq,
          to_seq: args.to_seq,
          limit: args.limit,
          sender: args.sender,
          mentions_me: args.mentions_me,
          viewer_name: args.mentions_me ? member.name : undefined,
        });
        const firstSeq = page.messages[0]?.seq;
        const isContiguousUnfiltered =
          !args.sender &&
          !args.mentions_me &&
          (firstSeq === undefined || firstSeq <= member.delivered_seq + 1);
        const maxSeq = page.messages.reduce(
          (acc, item) => Math.max(acc, item.seq),
          member.delivered_seq,
        );
        const nextDeliveredSeq =
          isContiguousUnfiltered && maxSeq > member.delivered_seq ? maxSeq : member.delivered_seq;
        if (nextDeliveredSeq > member.delivered_seq) {
          this.store.advanceDeliveredSeq(swarm.id, member.name, nextDeliveredSeq);
        }
        return {
          board_head_seq: page.board_head_seq,
          delivered_seq: nextDeliveredSeq,
          has_more: page.has_more,
          messages: page.messages,
        };
      }

      case 'swarm_inspect_evidence': {
        const args = swarmToolSchemas.swarm_inspect_evidence.parse(rawArgs);
        const target = this.store.getMember(swarm.id, args.member_name);
        const targetGrants = this.collectMemberGrantIds(swarm.id, target);
        const inspected = await inspectSwarmMemberEvidence({
          host: this.createEvidencePort(swarm.project_id),
          target,
          targetGrantIds: targetGrants,
          op_id: args.op_id,
          include_output: args.include_output,
          stdout_offset: args.stdout_offset,
          stderr_offset: args.stderr_offset,
          limit: args.limit,
        });
        data = inspected as unknown as Record<string, unknown>;
        break;
      }

      case 'swarm_models': {
        const args = swarmToolSchemas.swarm_models.parse(rawArgs);
        const target = args.target_name
          ? this.store.getMember(swarm.id, args.target_name)
          : member;
        if (target.name !== member.name && !this.store.canManage(member.name, target)) {
          fail(
            'SCOPE_DENIED',
            `Member "${member.name}" is not authorized to inspect models for "${target.name}".`,
          );
        }
        const profile = this.ports.profiles.get(target.agent_profile_id);
        const catalog = this.ports.listModels
          ? await this.ports.listModels(target.agent_profile_id)
          : null;
        data = {
          target_name: target.name,
          agent_profile_id: target.agent_profile_id,
          provider: target.provider,
          node_id: target.node_id,
          current_model: target.model ?? profile.model ?? null,
          current_reasoning_effort: target.reasoning_effort ?? profile.reasoning_effort ?? null,
          pending_model_switch: target.pending_model_switch,
          catalog,
          scope_note:
            'Coordinator can inspect and switch models/efforts for itself and any managed member (including cross-vendor workers) via target_name; autonomous spawning without authorized_slot_id remains bounded to your own provider and agent profile.',
        };
        break;
      }

      case 'swarm_spawn': {
        const args = swarmToolSchemas.swarm_spawn.parse(rawArgs);
        // A read-only scout never writes, so an isolated worktree buys nothing; models ask for
        // one often. Share the checkout read-only instead of failing the whole spawn.
        const readOnlyWorktreeCoerced = args.permission === 'read_only' && args.workspace === 'worktree';
        if (readOnlyWorktreeCoerced) args.workspace = 'inherit';
        const validatedArtifactIds = this.assertSwarmArtifactIdsAuthorized(
          swarm.id,
          grant,
          args.artifact_ids,
        );
        // Validate against SwarmStore's authoritative spawn schema BEFORE creating any Git worktrees.
        swarmSpawnInputSchema.parse({
          idempotency_key: args.idempotency_key,
          name: args.name,
          brief: args.brief,
          permission: args.permission,
          workspace: args.workspace,
          target_checkout_id: args.target_checkout_id,
          authorized_slot_id: args.authorized_slot_id,
          model: args.model,
          reasoning_effort: args.reasoning_effort,
          context_mode: args.context_mode,
          fork_from: args.fork_from,
          n: args.n,
          tasks: args.tasks,
          artifact_ids: validatedArtifactIds,
        });
        const host = this.ports.host(swarm.project_id);
        const plannedNames: string[] =
          args.tasks && args.tasks.length > 0
            ? args.tasks.map((_, i) => `${args.name}-${i + 1}`)
            : args.n && args.n > 1
              ? Array.from({ length: args.n }, (_, i) => `${args.name}-${i + 1}`)
              : [args.name];

        // Pre-check idempotency so replays never create duplicate Git worktrees.
        const existingIntent = this.db
          .prepare(
            'SELECT 1 FROM swarm_intents WHERE swarm_id = ? AND caller_name = ? AND idempotency_key = ?',
          )
          .get(swarm.id, member.name, args.idempotency_key);

        const createdWorktrees = new Map<
          string,
          { checkout_id: string; physical_checkout_key: string }
        >();
        const createdWorktreeIds: string[] = [];

        if (!existingIntent && args.workspace === 'worktree') {
          if (args.permission === 'read_only') {
            fail('INVALID_REQUEST', 'read_only members cannot allocate an isolated worktree.');
          }
          if (this.ports.workspaces || this.ports.readWorkspaceSnapshot) {
            const primaryWs = await this.getWorkspaceSnapshot(
              swarm.project_id,
              PRIMARY_CHECKOUT_ID,
            );
            if (!primaryWs.is_git) {
              fail(
                'NON_GIT_WORKTREE_UNAVAILABLE',
                'Isolated worktree mode requires a Git repository; use workspace="inherit" for non-Git projects.',
              );
            }
            if (this.ports.workspaces) {
              const primaryRec = host.checkouts ? await host.checkouts.ensurePrimary() : null;
              const checkoutMode = primaryRec?.subproject_prefix ? 'sparse_subproject' : 'full';
              const baseRef = swarm.base_oid ?? primaryWs.head_oid ?? 'HEAD';
              try {
                for (const targetName of plannedNames) {
                  const wtId = 'wt_' + randomUUID().replaceAll('-', '').slice(0, 12);
                  const branch = this.formatSwarmBranchName(swarm.id, targetName);
                  const created = await this.ports.workspaces.create(host, {
                    id: wtId,
                    ref: baseRef,
                    branch,
                    checkout_mode: checkoutMode,
                  });
                  createdWorktreeIds.push(created.id);
                  const hostRec = host.checkouts.get(created.id);
                  createdWorktrees.set(targetName, {
                    checkout_id: created.id,
                    physical_checkout_key: hostRec.physical_key,
                  });
                }
              } catch (err) {
                for (const wtId of createdWorktreeIds) {
                  await this.ports.workspaces.rollbackCreated(host, wtId).catch(() => {});
                }
                const code = (err as { code?: string })?.code;
                if (code === 'GIT_UNAVAILABLE') {
                  fail(
                    'NON_GIT_WORKTREE_UNAVAILABLE',
                    'Isolated worktree mode requires a Git repository with at least one commit.',
                  );
                }
                throw err;
              }
            }
          }
        }

        const resolvePhysicalKey = (checkoutId: string | undefined): string | null => {
          if (!checkoutId) return null;
          return host.checkouts?.getOptional(checkoutId)?.physical_key ?? null;
        };

        const beforeSpawnWakeCount = this.store.getSwarm(swarm.id).epoch_wake_count;
        let spawned: ReturnType<SwarmStore['spawnMembers']>;
        try {
          spawned = this.store.spawnMembers(
            swarm.id,
            member.name,
            {
              idempotency_key: args.idempotency_key,
              name: args.name,
              brief: args.brief,
              permission: args.permission,
              workspace: args.workspace,
              target_checkout_id: args.target_checkout_id,
              authorized_slot_id: args.authorized_slot_id,
              model: args.model,
              reasoning_effort: args.reasoning_effort,
              context_mode: args.context_mode,
              fork_from: args.fork_from,
              n: args.n,
              tasks: args.tasks,
              artifact_ids: validatedArtifactIds,
            },
            {
              resolveMember: (spec) => {
                const memberId = 'sm_' + randomUUID().replaceAll('-', '').slice(0, 16);
                const allocated = createdWorktrees.get(spec.name);
                const physicalKey =
                  allocated?.physical_checkout_key ??
                  (spec.workspace === 'target_checkout'
                    ? resolvePhysicalKey(args.target_checkout_id)
                    : spec.workspace === 'inherit'
                      ? (member.physical_checkout_key ?? resolvePhysicalKey(member.checkout_id))
                      : null);
                return {
                  member_id: memberId,
                  ...(allocated ? { checkout_id: allocated.checkout_id } : {}),
                  ...(physicalKey ? { physical_checkout_key: physicalKey } : {}),
                  ephemeral_dsh_home:
                    spec.provider === 'dsh'
                      ? this.ephemeralDshHomePath(swarm.project_id, swarm.id, memberId)
                      : null,
                };
              },
            },
          );
        } catch (err) {
          if (this.ports.workspaces) {
            for (const wtId of createdWorktreeIds) {
              await this.ports.workspaces.rollbackCreated(host, wtId).catch(() => {});
            }
          }
          throw err;
        }
        if (spawned.replayed && createdWorktreeIds.length > 0 && this.ports.workspaces) {
          for (const wtId of createdWorktreeIds) {
            await this.ports.workspaces.rollbackCreated(host, wtId).catch(() => {});
          }
        }

        // Batch B: Resolve Two-Tier context transfer (native_fork vs deterministic Structured Handoff Pack).
        let contextTransfer: 'fresh' | 'native_fork' | 'structured_handoff' = 'fresh';
        let degradeReason: string | null = null;
        let forkAnchorSessionId: string | null = null;

        if (!spawned.replayed && spawned.members.length > 0) {
          const sampleTarget = spawned.members[0]!;
          const requestedMode =
            args.context_mode === 'fork' || args.fork_from ? 'fork' : 'fresh';
          if (requestedMode === 'fork') {
            const sourceName = args.fork_from ?? member.name;
            let sourceMember: SwarmMemberRecord | null = null;
            try {
              sourceMember = this.store.getMember(swarm.id, sourceName);
            } catch {
              sourceMember = null;
            }
            const lastSettled = sourceMember
              ? this.getLastSettledMemberSession(swarm.id, sourceMember.name)
              : null;
            const settledSessionId = lastSettled?.session_id ?? null;
            let forkIneligibleReason: string | null = null;
            if (settledSessionId && this.ports.sessions.forkEligibility) {
              try {
                const check = this.ports.sessions.forkEligibility(
                  settledSessionId,
                  'after',
                );
                if (!check.allowed) {
                  forkIneligibleReason = check.reason ?? 'CONVERSATION_FORK_UNAVAILABLE';
                }
              } catch (err) {
                forkIneligibleReason = publicError(err).code;
              }
            }
            const targetCapabilities = providerCapabilities(sampleTarget.provider);
            const resolution = resolveContextTransfer({
              requested_mode: 'fork',
              source_member: sourceMember,
              source_settled_session_id: settledSessionId,
              source_settled_board_seq: lastSettled?.board_seq ?? 0,
              source_is_mid_turn: sourceMember?.member_state === 'working',
              target_provider: sampleTarget.provider,
              target_node_id: sampleTarget.node_id,
              target_profile_id: sampleTarget.agent_profile_id,
              provider_supports_native_fork: targetCapabilities.native_fork,
              provider_head_only_fork: targetCapabilities.native_fork_scope === 'head_only',
              source_fork_ineligible_reason: forkIneligibleReason,
            });
            contextTransfer = resolution.context_transfer;
            degradeReason = resolution.degrade_reason;
            forkAnchorSessionId = resolution.native_fork_from?.session_id ?? null;

            const currentSwarm = this.store.getSwarm(swarm.id);
            const recentBoard = this.store.readBoardMessages(swarm.id, { limit: 100 }).messages;

            if (resolution.context_transfer === 'native_fork' && resolution.native_fork_from) {
              for (const created of spawned.members) {
                if (resolution.inherited_delivered_seq > 0) {
                  this.store.advanceDeliveredSeq(
                    swarm.id,
                    created.name,
                    resolution.inherited_delivered_seq,
                  );
                }
                const boundaryDelta =
                  resolution.needs_fork_boundary_delta && sourceMember
                    ? buildForkBoundaryDelta({
                        source_member_name: sourceMember.name,
                        forked_after_session_id: resolution.native_fork_from.session_id,
                        forked_after_seq: resolution.inherited_delivered_seq,
                        caller_name: member.name,
                        target_name: created.name,
                        target_permission: created.permission,
                        target_workspace: created.workspace_mode,
                        brief: args.brief,
                        board_messages: recentBoard,
                        current_board_seq: currentSwarm.board_head_seq,
                      })
                    : undefined;
                this.pendingTransfer.set(this.memberKey(swarm.id, created.name), {
                  kind: 'native_fork',
                  source_session_id: resolution.native_fork_from.session_id,
                  boundary: 'after',
                  ...(boundaryDelta ? { prefix_xml: boundaryDelta } : {}),
                });
              }
            } else if (resolution.context_transfer === 'structured_handoff') {
              const wsSnapshot = await this.getWorkspaceSnapshot(
                swarm.project_id,
                sampleTarget.checkout_id,
              );
              for (const created of spawned.members) {
                const pack = buildStructuredHandoffPack({
                  swarm_id: swarm.id,
                  title: currentSwarm.title,
                  goal: currentSwarm.goal,
                  overview: currentSwarm.overview,
                  caller_name: member.name,
                  caller_role: member.role,
                  target_name: created.name,
                  target_role: created.role,
                  target_permission: created.permission,
                  target_workspace: created.workspace_mode,
                  brief: args.brief,
                  workspace_state: wsSnapshot,
                  board_messages: recentBoard,
                  spawn_board_seq: currentSwarm.board_head_seq,
                  source_member_name: sourceMember?.name ?? args.fork_from ?? member.name,
                  degrade_reason: resolution.degrade_reason,
                  current_epoch: currentSwarm.epoch,
                });
                this.pendingTransfer.set(this.memberKey(swarm.id, created.name), {
                  kind: 'structured_handoff',
                  prefix_xml: pack.text,
                  covered_board_seq: currentSwarm.board_head_seq,
                });
              }
            }
          } else if (sampleTarget.origin === 'user_specified') {
            // Cross-vendor user-specified worker onboarding: attach structured handoff context cleanly.
            const currentSwarm = this.store.getSwarm(swarm.id);
            const recentBoard = this.store.readBoardMessages(swarm.id, { limit: 100 }).messages;
            const wsSnapshot = await this.getWorkspaceSnapshot(
              swarm.project_id,
              sampleTarget.checkout_id,
            );
            contextTransfer = 'structured_handoff';
            degradeReason =
              sampleTarget.provider !== member.provider ? 'cross_vendor' : 'cross_profile';
            for (const created of spawned.members) {
              const pack = buildStructuredHandoffPack({
                swarm_id: swarm.id,
                title: currentSwarm.title,
                goal: currentSwarm.goal,
                overview: currentSwarm.overview,
                caller_name: member.name,
                caller_role: member.role,
                target_name: created.name,
                target_role: created.role,
                target_permission: created.permission,
                target_workspace: created.workspace_mode,
                brief: args.brief,
                workspace_state: wsSnapshot,
                board_messages: recentBoard,
                spawn_board_seq: currentSwarm.board_head_seq,
                source_member_name: member.name,
                degrade_reason:
                  sampleTarget.provider !== member.provider ? 'cross_vendor' : 'cross_profile',
                current_epoch: currentSwarm.epoch,
              });
              this.pendingTransfer.set(this.memberKey(swarm.id, created.name), {
                kind: 'structured_handoff',
                prefix_xml: pack.text,
                covered_board_seq: currentSwarm.board_head_seq,
              });
            }
          }

          if (
            spawned.members.length > 0 &&
            this.store.getSwarm(swarm.id).epoch_wake_count === beforeSpawnWakeCount
          ) {
            this.store.incrementEpochWakeCount(swarm.id, spawned.members.length);
          }
          const deferWakeForBootstrapTurn =
            !grant.swarm &&
            swarm.bootstrap_grant_id === grant.id &&
            Boolean(this.ports.sessions.live?.get(grant.session_id)?.done);
          if (!deferWakeForBootstrapTurn) {
            for (const created of spawned.members) {
              this.scheduleWake(swarm.id, created.name, member.name, 0);
            }
          }
          this.emit('swarm.members.spawned', {
            swarm_id: swarm.id,
            project_id: swarm.project_id,
            caller: member.name,
            members: spawned.members.map((m) => m.name),
            context_transfer: contextTransfer,
            ...(bootstrappedInThisCall ? { swarm_bootstrapped: true } : {}),
          });
        }
        const enrolledWorkers = this.store.countEnrolledWorkers(swarm.id);
        data = {
          replayed: spawned.replayed,
          ...(enrolledWorkers > SWARM_SOFT_ROSTER_WORKER_LIMIT
            ? { soft_warning: `Swarm has ${enrolledWorkers} enrolled workers (soft limit: ${SWARM_SOFT_ROSTER_WORKER_LIMIT}). Consider removing idle workers you no longer need.` }
            : {}),
          context_transfer: contextTransfer,
          ...(degradeReason ? { degrade_reason: degradeReason } : {}),
          ...(forkAnchorSessionId ? { fork_anchor_session_id: forkAnchorSessionId } : {}),
          members: spawned.members.map((m) => ({
            name: m.name,
            member_id: m.member_id,
            provider: m.provider,
            depth: m.depth,
            permission: m.permission,
            workspace_mode: m.workspace_mode,
            checkout_id: m.checkout_id,
            model: m.model,
            reasoning_effort: m.reasoning_effort,
            pending_model_switch: m.pending_model_switch,
            member_state: m.member_state,
          })),
          brief_seqs: spawned.brief_messages.map((msg) => msg.seq),
          ...(readOnlyWorktreeCoerced
            ? {
                notice:
                  'read_only members never write, so workspace="worktree" was replaced by workspace="inherit" (read-only access to the shared checkout).',
              }
            : {}),
        };
        break;
      }

      case 'swarm_kill': {
        const args = swarmToolSchemas.swarm_kill.parse(rawArgs);
        const result = await this.executeMemberKill(swarm, member.name, {
          target_name: args.target_name,
          idempotency_key: args.idempotency_key,
          worktree_action: args.worktree_action,
        });
        data = {
          replayed: result.replayed,
          member: {
            name: result.killed.member.name,
            member_state: result.killed.member.member_state,
          },
          orphaned_children: result.killed.orphaned_children,
          ...(result.worktree_cleanup ? { worktree_cleanup: result.worktree_cleanup } : {}),
        };
        break;
      }

      case 'swarm_cancel_turn': {
        const args = swarmToolSchemas.swarm_cancel_turn.parse(rawArgs);
        data = this.executeMemberCancel(swarm, member.name, {
          target_name: args.target_name,
          reason: args.reason,
        });
        break;
      }

      case 'swarm_overview_update': {
        const args = swarmToolSchemas.swarm_overview_update.parse(
          normalizeOverviewWorkstreamTitles(rawArgs),
        );
        const updatedSwarm = this.store.updateOverview(swarm.id, member.name, {
          idempotency_key: args.idempotency_key,
          title: args.title,
          goal: args.goal,
          workstreams: args.workstreams,
          decisions: args.decisions,
        });
        if (args.workstreams) {
          const allMembers = this.store.listMembers(swarm.id);
          const activeStaging = this.store.findActiveStagingLanding(swarm.id);
          for (const ws of args.workstreams) {
            if (!ws.verified_tree_oid) continue;
            const ownerMember =
              (ws.owner ? allMembers.find((m) => m.name === ws.owner) : undefined) ??
              (ws.checkout_id
                ? allMembers.find(
                    (m) => m.workspace_mode === 'worktree' && m.checkout_id === ws.checkout_id,
                  )
                : undefined);
            if (ownerMember) {
              this.store.setMemberVerifiedTreeOid(swarm.id, ownerMember.name, ws.verified_tree_oid);
            }
            if (activeStaging && ws.checkout_id && activeStaging.staging_checkout_id === ws.checkout_id) {
              this.store.updateLanding(swarm.id, activeStaging.id, {
                verified_tree_oid: ws.verified_tree_oid,
              });
            }
          }
        }
        this.emit('swarm.overview_updated', {
          swarm_id: swarm.id,
          project_id: swarm.project_id,
          caller: member.name,
          title: updatedSwarm.title,
          goal: updatedSwarm.goal,
        });
        data = {
          title: updatedSwarm.title,
          goal: updatedSwarm.goal,
          overview: updatedSwarm.overview,
        };
        break;
      }

      case 'swarm_switch_model': {
        const args = swarmToolSchemas.swarm_switch_model.parse(rawArgs);
        data = await this.executeMemberSwitchModel(swarm, member.name, {
          target_name: args.target_name,
          model: args.model,
          reasoning_effort: args.reasoning_effort,
          cancel_active_turn: args.cancel_active_turn,
          reason: args.reason,
        });
        break;
      }

      case 'swarm_land_plan': {
        const args = swarmToolSchemas.swarm_land_plan.parse(rawArgs);
        const plan = await this.executeLandPlanInternal(swarm, args.member_names);
        data = { ...plan };
        break;
      }

      case 'swarm_land_execute': {
        const args = swarmToolSchemas.swarm_land_execute.parse(rawArgs);
        const executed = await this.executeLandRunInternal(swarm, {
          member_names: args.member_names,
          idempotency_key: args.idempotency_key,
          stage_only: args.stage_only,
          allow_stale_verification: args.allow_stale_verification,
        });
        data = { ...executed };
        break;
      }

      case 'swarm_schedule': {
        const args = swarmToolSchemas.swarm_schedule.parse(rawArgs);
        if (args.action === 'list') {
          data = {
            action: 'list',
            schedules: this.store.schedules.list(swarm.id, {
              include_inactive: args.include_inactive === true,
            }),
          };
          break;
        }
        if (args.action === 'create') {
          if (
            swarm.status === 'completed' ||
            swarm.status === 'cancelled' ||
            swarm.status === 'shutdown'
          ) {
            fail('SWARM_CLOSED', `Swarm "${swarm.id}" is ${swarm.status} and cannot accept schedules.`);
          }
          const targetName = args.target_name ?? SWARM_COORDINATOR_NAME;
          if (
            member.depth !== 0 &&
            targetName !== member.name &&
            targetName !== SWARM_COORDINATOR_NAME
          ) {
            fail(
              'SCOPE_DENIED',
              `Worker "${member.name}" can only schedule wake-ups for itself or "${SWARM_COORDINATOR_NAME}".`,
            );
          }
          const targetMember = this.store.getMember(swarm.id, targetName);
          if (
            targetMember.member_state === 'killed' ||
            targetMember.member_state === 'killing'
          ) {
            fail('INVALID_REQUEST', `Cannot schedule a wake-up for killed member "${targetName}".`);
          }
          if (args.cancel_on_message && !['any', 'never'].includes(args.cancel_on_message))
            this.store.getMember(swarm.id, args.cancel_on_message);
          const created = this.store.schedules.create(
            swarm.id,
            member.name,
            {
              idempotency_key: args.idempotency_key!,
              ...(args.name !== undefined ? { name: args.name } : {}),
              prompt: args.prompt!,
              target_name: targetName,
              ...(args.delay_seconds !== undefined ? { delay_seconds: args.delay_seconds } : {}),
              ...(args.interval_seconds !== undefined
                ? { interval_seconds: args.interval_seconds }
                : {}),
              ...(args.cron !== undefined ? { cron: args.cron } : {}),
              ...(args.max_runs !== undefined ? { max_runs: args.max_runs } : {}),
              ...(args.is_daemon !== undefined ? { is_daemon: args.is_daemon } : {}),
              ...(args.exact_timing !== undefined ? { exact_timing: args.exact_timing } : {}),
              ...(args.cancel_on_message !== undefined ? { cancel_on_message: args.cancel_on_message } : {}),
            },
            this.nowMs(),
          );
          if (!created.replayed) {
            this.emit('swarm.schedule.created', {
              swarm_id: swarm.id,
              project_id: swarm.project_id,
              schedule: created.schedule,
            });
            this.armNextScheduleTimer();
          }
          data = {
            action: 'create',
            replayed: created.replayed,
            schedule: created.schedule,
          };
          break;
        }
        // action === 'cancel'
        const existing = this.store.schedules.get(swarm.id, args.schedule_id!);
        if (
          member.depth !== 0 &&
          existing.created_by !== member.name &&
          existing.target_name !== member.name
        ) {
          fail(
            'SCOPE_DENIED',
            `Worker "${member.name}" can only cancel schedules it created or that target itself.`,
          );
        }
        const cancelRequestHash = hash(
          canonical({
            operation: 'swarm_schedule_cancel',
            swarm_id: swarm.id,
            caller: member.name,
            schedule_id: existing.id,
          }),
        );
        const cancelled = this.store.runInSavepoint('swarm_schedule_cancel', () => {
          const priorIntent = this.store.lookupIntent(swarm.id, member.name, args.idempotency_key!);
          if (priorIntent) {
            if (priorIntent.request_hash !== cancelRequestHash) {
              fail(
                'IDEMPOTENCY_CONFLICT',
                `Idempotency key "${args.idempotency_key}" was already used for another request.`,
              );
            }
            return {
              replayed: true as const,
              wasActive: false,
              schedule: this.store.schedules.get(swarm.id, existing.id),
            };
          }
          const wasActive = existing.status === 'active' || existing.status === 'paused';
          const updated = this.store.schedules.cancel(
            swarm.id,
            existing.id,
            member.name,
            this.nowMs(),
          );
          this.store.recordIntent(
            swarm.id,
            member.name,
            args.idempotency_key!,
            'swarm_schedule_cancel',
            cancelRequestHash,
            { schedule_id: updated.id, status: updated.status },
          );
          return { replayed: false as const, wasActive, schedule: updated };
        });
        if (!cancelled.replayed && cancelled.wasActive) {
          this.emit('swarm.schedule.cancelled', {
            swarm_id: swarm.id,
            project_id: swarm.project_id,
            schedule: cancelled.schedule,
            cancelled_by: member.name,
          });
          this.armNextScheduleTimer();
        }
        data = {
          action: 'cancel',
          replayed: cancelled.replayed,
          schedule: cancelled.schedule,
        };
        break;
      }

      default:
        fail('INVALID_REQUEST', `Unsupported Swarm tool "${tool}".`);
    }

    const piggyback = this.router.consumePiggybackDelta(swarm.id, member.name);
    if (piggyback) {
      const { messages: _omitted, ...compactPiggyback } = piggyback;
      void _omitted;
      data.piggyback_delta = compactPiggyback;
    }
    return data;
  }

  /** Owner-facing Coordinator RPC entry (`swarm.*`), never exposed to agents. */
  async ownerInvoke(method: string, params: unknown): Promise<unknown> {
    try {
      switch (method) {
        case 'swarm.start': {
          let displayPrompt: string | undefined;
          let strictStartParams: unknown = params;
          if (params && typeof params === 'object' && !Array.isArray(params)) {
            const raw = params as Record<string, unknown>;
            if (typeof raw.display_prompt === 'string') {
              displayPrompt = raw.display_prompt;
              const { display_prompt: _ignored, ...rest } = raw;
              strictStartParams = rest;
            }
          }
          const input = swarmOwnerProcedures['swarm.start'].parse(strictStartParams);
          this.ports.host(input.project_id);
          const hostConv = this.lookupHostConversation(
            input.project_id,
            input.host_conversation_id,
          );
          const profile = this.ports.profiles.get(hostConv.agent_profile_id);
          const provider = normalizeProvider(profile.provider);
          const attachments = input.attachments ?? [];
          if (attachments.length > 0) {
            this.ports.validateAttachments?.(input.project_id, profile.provider, attachments);
          }
          const swarmId = 'swarm_' + randomUUID().replaceAll('-', '').slice(0, 16);
          const coordinatorMemberId = 'sm_' + randomUUID().replaceAll('-', '').slice(0, 16);
          const ephemeralDshHome =
            provider === 'dsh'
              ? this.ephemeralDshHomePath(input.project_id, swarmId, coordinatorMemberId)
              : null;
          const created = this.store.createSwarm({
            swarm_id: swarmId,
            project_id: input.project_id,
            host_conversation_id: input.host_conversation_id,
            title: input.title,
            goal: input.goal,
            initial_prompt: input.prompt,
            attachments,
            permission_ceiling: input.permission_ceiling,
            write_ceiling_confirmed: input.write_ceiling_confirmed,
            base_mode: input.base_mode,
            wake_limit_mode: input.wake_limit_mode,
            ...(input.epoch_wake_limit !== undefined
              ? { epoch_wake_limit: input.epoch_wake_limit }
              : {}),
            max_active_workers: input.max_active_workers,
            idempotency_key: input.idempotency_key ?? 'swarm_start_' + swarmId,
            coordinator: {
              member_id: coordinatorMemberId,
              agent_profile_id: profile.id,
              provider,
              node_id: profile.node_id,
              model: hostConv.model ?? profile.model ?? null,
              model_provider:
                provider === 'dsh'
                  ? (hostConv.model_provider ?? profile.model_provider ?? null)
                  : null,
              reasoning_effort: hostConv.reasoning_effort ?? profile.reasoning_effort ?? null,
              checkout_id: hostConv.checkout_id,
              ephemeral_dsh_home: ephemeralDshHome,
            },
            authorized_slots: input.authorized_slots,
          });
          if (created.replayed) {
            return this.snapshotWithBadges(created.swarm.id);
          }
          const initialUserText =
            displayPrompt && displayPrompt.trim().length > 0
              ? displayPrompt.trim()
              : input.prompt
                ? '/swarm ' + input.prompt
                : '/swarm';
          this.pendingMainTurnText.set(created.swarm.id, initialUserText);
          this.pendingMainTurnTitleHint.set(
            created.swarm.id,
            input.title ?? (input.prompt || 'Attached files'),
          );
          if (attachments.length > 0) {
            this.pendingMainTurnAttachments.set(
              created.swarm.id,
              attachments.map((a) => ({ artifact_id: a.artifact_id })),
            );
          }
          const createdSlots = this.store.listAuthorizedSlots(created.swarm.id);
          if (createdSlots.length > 0) {
            this.pendingMainTurnSlots.set(
              created.swarm.id,
              createdSlots.map((slot) => toConversationTurnSwarmSlot(slot)),
            );
          }
          const hostCtx = this.ports.resolveHostConversationContext?.(input.host_conversation_id);
          if (hostCtx?.last_session_id) {
            this.hostParentSessionBySwarm.set(created.swarm.id, hostCtx.last_session_id);
          }
          if (!created.swarm.base_oid) {
            const baseSnap = await this.getWorkspaceSnapshot(
              input.project_id,
              hostConv.checkout_id,
            ).catch(() => null);
            if (baseSnap?.is_git && baseSnap.head_oid) {
              this.store.updateSwarmBaseOid(created.swarm.id, baseSnap.head_oid);
            }
          }
          this.scheduleWake(created.swarm.id, SWARM_COORDINATOR_NAME, null, 0);
          this.emit('swarm.started', {
            swarm_id: created.swarm.id,
            project_id: created.swarm.project_id,
          });
          return this.snapshotWithBadges(created.swarm.id);
        }

        case 'swarm.send': {
          let fromMainChat = false;
          let preferredSessionId: string | undefined;
          let awaitDispatch = false;
          let strictSendParams: unknown = params;
          if (params && typeof params === 'object' && !Array.isArray(params)) {
            const raw = params as Record<string, unknown>;
            if (
              'from_main_chat' in raw ||
              'preferred_session_id' in raw ||
              'await_dispatch' in raw
            ) {
              fromMainChat = raw.from_main_chat === true;
              if (typeof raw.preferred_session_id === 'string' && raw.preferred_session_id.trim()) {
                preferredSessionId = raw.preferred_session_id.trim();
              }
              awaitDispatch = raw.await_dispatch === true;
              const {
                from_main_chat: _fmc,
                preferred_session_id: _psi,
                await_dispatch: _ad,
                ...rest
              } = raw;
              strictSendParams = rest;
            }
          }
          const input = swarmOwnerProcedures['swarm.send'].parse(strictSendParams);
          const swarm = this.store.getSwarm(input.swarm_id);
          this.ports.host(swarm.project_id);
          const attachments = input.attachments ?? [];
          if (attachments.length > 0) {
            const coordMember = this.store.getMember(swarm.id, SWARM_COORDINATOR_NAME);
            const coordProfile = this.ports.profiles.get(coordMember.agent_profile_id);
            this.ports.validateAttachments?.(swarm.project_id, coordProfile.provider, attachments);
          }
          const attachmentIds = attachments.map((a) => a.artifact_id);
          const sendRequestHash = hash(
            canonical({
              operation: 'owner_send',
              swarm_id: input.swarm_id,
              text: input.text,
              attachment_ids: attachmentIds,
              priority: input.priority,
              interrupt_if_unsteerable: input.interrupt_if_unsteerable,
              authorized_slots: input.authorized_slots,
            }),
          );
          const sendResult = this.store.runInSavepoint('owner_send', () => {
            const existing = this.store.lookupIntent(
              swarm.id,
              '__owner__',
              input.idempotency_key,
            );
            if (existing) {
              if (existing.request_hash !== sendRequestHash) {
                fail(
                  'IDEMPOTENCY_CONFLICT',
                  `Idempotency key "${input.idempotency_key}" was already used for a different swarm.send request.`,
                );
              }
              return { replayed: true as const };
            }
            const updated = this.store.openNewEpoch(swarm.id);
            if (updated.status === 'needs_attention') {
              const coordCheck = this.store.getMember(swarm.id, SWARM_COORDINATOR_NAME);
              if (coordCheck.member_state !== 'unknown') {
                this.store.resumeSwarm(swarm.id);
              }
            }
            const addedSlots =
              input.authorized_slots.length > 0
                ? this.store.addAuthorizedSlots(swarm.id, updated.epoch, input.authorized_slots)
                : [];
            const routed = this.router.routePost(
              swarm.id,
              null,
              {
                idempotency_key: input.idempotency_key,
                kind: 'directive',
                priority: input.priority,
                body: input.text || 'Please inspect the attached files.',
                mentions: [SWARM_COORDINATOR_NAME],
                artifact_ids: attachmentIds,
                evidence_op_ids: [],
              },
              { is_user_origin: true },
            );
            this.store.recordIntent(
              swarm.id,
              '__owner__',
              input.idempotency_key,
              'owner_send',
              sendRequestHash,
              {
                epoch: updated.epoch,
                message_seq: routed.message.seq,
                message_id: routed.message.id,
              },
            );
            return {
              replayed: false as const,
              epoch: updated.epoch,
              routed,
              addedSlots,
            };
          });
          if (sendResult.replayed) {
            return this.snapshotWithBadges(swarm.id);
          }
          let steeredCoordMidTurn = false;
          if (input.priority === 'urgent' && attachments.length === 0) {
            const urgentReceipts = await this.deliverUrgentToWorkingTargets(
              this.store.getSwarm(swarm.id),
              sendResult.routed.message.seq,
              [SWARM_COORDINATOR_NAME],
              input.interrupt_if_unsteerable,
            );
            steeredCoordMidTurn = urgentReceipts.some(
              (r) => r.target_name === SWARM_COORDINATOR_NAME && r.status === 'accepted',
            );
          } else if (
            input.priority === 'urgent' &&
            attachments.length > 0 &&
            input.interrupt_if_unsteerable
          ) {
            const workingCoord = this.store.getMember(swarm.id, SWARM_COORDINATOR_NAME);
            if (workingCoord.member_state === 'working' && workingCoord.active_session_id) {
              this.clearWakeTimer(swarm.id, SWARM_COORDINATOR_NAME);
              this.cancelActiveSessionQuietly(swarm.project_id, workingCoord);
              this.updateMemberStateAndEmit(
                swarm.id,
                SWARM_COORDINATOR_NAME,
                {
                  member_state: 'queued',
                  runtime_state: 'cold',
                  active_session_id: null,
                  active_grant_id: null,
                },
                swarm.project_id,
              );
            }
          }
          if (!steeredCoordMidTurn) {
            const displayText = fromMainChat
              ? input.text
              : input.text
                ? '/swarm ' + input.text
                : '';
            const prevPending = this.pendingMainTurnText.get(swarm.id);
            this.pendingMainTurnText.set(
              swarm.id,
              prevPending && displayText
                ? `${prevPending}\n\n${displayText}`
                : prevPending || displayText,
            );
            if (attachments.length > 0) {
              const existingAttachments = this.pendingMainTurnAttachments.get(swarm.id) ?? [];
              const seen = new Set(existingAttachments.map((a) => a.artifact_id));
              const merged = [...existingAttachments];
              for (const a of attachments) {
                if (!seen.has(a.artifact_id)) {
                  seen.add(a.artifact_id);
                  merged.push({ artifact_id: a.artifact_id });
                }
              }
              this.pendingMainTurnAttachments.set(swarm.id, merged);
            }
            if (sendResult.addedSlots.length > 0) {
              const existingSlots = this.pendingMainTurnSlots.get(swarm.id) ?? [];
              const incomingSlots = sendResult.addedSlots.map((slot) =>
                toConversationTurnSwarmSlot(slot),
              );
              this.pendingMainTurnSlots.set(
                swarm.id,
                mergePendingMainTurnSlots(existingSlots, incomingSlots),
              );
            }
            if (preferredSessionId) {
              this.pendingMainTurnSessionId.set(swarm.id, preferredSessionId);
            }
          }
          const coordNow = this.store.getMember(swarm.id, SWARM_COORDINATOR_NAME);
          if (coordNow.member_state === 'waiting_for_user') {
            this.updateMemberStateAndEmit(
              swarm.id,
              SWARM_COORDINATOR_NAME,
              { member_state: 'queued' },
              swarm.project_id,
            );
          }
          this.emit('swarm.board.posted', {
            swarm_id: swarm.id,
            project_id: swarm.project_id,
            seq: sendResult.routed.message.seq,
            sender: null,
            kind: 'directive',
            priority: input.priority,
            epoch: sendResult.epoch,
          });
          if (awaitDispatch) {
            this.clearWakeTimer(swarm.id, SWARM_COORDINATOR_NAME);
            await this.dispatchMemberTurn(swarm.id, SWARM_COORDINATOR_NAME);
          } else {
            this.scheduleWake(swarm.id, SWARM_COORDINATOR_NAME, null, 0);
          }
          this.armNextScheduleTimer();
          return this.snapshotWithBadges(swarm.id);
        }

        case 'swarm.snapshot': {
          const input = swarmOwnerProcedures['swarm.snapshot'].parse(params);
          return this.snapshotWithBadges(input.swarm_id, {
            recent_messages_limit: input.recent_messages_limit,
          });
        }

        case 'swarm.list': {
          const input = swarmOwnerProcedures['swarm.list'].parse(params);
          return {
            swarms: this.store.listSwarms(input.project_id, {
              include_closed: input.include_closed,
              host_conversation_id: input.host_conversation_id,
            }),
          };
        }

        case 'swarm.pause': {
          const input = swarmOwnerProcedures['swarm.pause'].parse(params);
          const swarm = this.store.pauseSwarm(input.swarm_id, input.reason);
          for (const member of this.store.listMembers(swarm.id)) {
            this.clearWakeTimer(swarm.id, member.name);
            this.targetedRetryAllowed.delete(this.memberKey(swarm.id, member.name));
          }
          this.emit('swarm.paused', {
            swarm_id: swarm.id,
            project_id: swarm.project_id,
            reason: input.reason ?? null,
          });
          this.armNextScheduleTimer();
          return this.snapshotWithBadges(swarm.id);
        }

        case 'swarm.resume': {
          const input = swarmOwnerProcedures['swarm.resume'].parse(params);
          const swarm = this.store.resumeSwarm(input.swarm_id, {
            open_new_epoch: input.open_new_epoch,
            extra_budget: input.extra_budget,
          });
          for (const member of this.store.listMembers(swarm.id)) {
            if (
              member.member_state === 'failed' &&
              member.pending_wake_seq > member.acked_seq &&
              member.delivered_seq >= member.pending_wake_seq
            ) {
              this.store.updateMemberState(swarm.id, member.name, {
                delivered_seq: Math.max(0, member.acked_seq),
              });
              this.scheduleWake(swarm.id, member.name, null, 0);
              continue;
            }
            if (member.member_state === 'waiting_for_user') {
              if (member.pending_wake_seq > member.delivered_seq) {
                this.updateMemberStateAndEmit(
                  swarm.id,
                  member.name,
                  { member_state: 'queued' },
                  swarm.project_id,
                );
                this.scheduleWake(swarm.id, member.name, null, 0);
              } else {
                this.updateMemberStateAndEmit(
                  swarm.id,
                  member.name,
                  { member_state: 'waiting' },
                  swarm.project_id,
                );
              }
              continue;
            }
            if (
              (member.member_state === 'waiting' ||
                member.member_state === 'stopped' ||
                member.member_state === 'failed') &&
              member.pending_wake_seq > member.delivered_seq
            ) {
              this.scheduleWake(swarm.id, member.name, null, 0);
            }
          }
          this.emit('swarm.resumed', {
            swarm_id: swarm.id,
            project_id: swarm.project_id,
            epoch: swarm.epoch,
          });
          this.armNextScheduleTimer();
          return this.snapshotWithBadges(swarm.id);
        }

        case 'swarm.refill_budget': {
          const input = swarmOwnerProcedures['swarm.refill_budget'].parse(params);
          let updatedSwarm = input.open_new_epoch
            ? this.store.openNewEpoch(input.swarm_id, input.extra_wakes)
            : this.store.refillBudget(input.swarm_id, input.extra_wakes ?? 20);
          if (input.wake_limit_mode !== undefined) {
            updatedSwarm = this.store.setBudgetMode(
              input.swarm_id,
              input.wake_limit_mode,
              input.fixed_limit,
            );
          }
          this.emit('swarm.budget_updated', {
            swarm_id: updatedSwarm.id,
            project_id: updatedSwarm.project_id,
            epoch: updatedSwarm.epoch,
            wake_limit: updatedSwarm.epoch_wake_limit,
            wake_limit_mode: updatedSwarm.wake_limit_mode,
          });
          return this.snapshotWithBadges(input.swarm_id);
        }

        case 'swarm.set_budget_mode': {
          const input = swarmOwnerProcedures['swarm.set_budget_mode'].parse(params);
          const updatedSwarm = this.store.setBudgetMode(
            input.swarm_id,
            input.wake_limit_mode,
            input.fixed_limit,
          );
          if (updatedSwarm.status === 'active') {
            for (const member of this.store.listMembers(updatedSwarm.id)) {
              if (
                (member.member_state === 'waiting' || member.member_state === 'queued') &&
                member.pending_wake_seq > member.delivered_seq
              ) {
                this.scheduleWake(updatedSwarm.id, member.name, null, 0);
              }
            }
          }
          this.emit('swarm.budget_updated', {
            swarm_id: updatedSwarm.id,
            project_id: updatedSwarm.project_id,
            epoch: updatedSwarm.epoch,
            wake_limit: updatedSwarm.epoch_wake_limit,
            wake_limit_mode: updatedSwarm.wake_limit_mode,
          });
          return this.snapshotWithBadges(input.swarm_id);
        }

        case 'swarm.reconcile_unknown': {
          const input = swarmOwnerProcedures['swarm.reconcile_unknown'].parse(params);
          const swarm = this.store.getSwarm(input.swarm_id);
          const resolution = input.resolution === 'kill' ? 'killed' : input.resolution;
          const names = input.member_name !== undefined
            ? [input.member_name]
            : input.member_names !== undefined
              ? [...new Set(input.member_names)]
              : this.store
                  .listMembers(swarm.id)
                  .filter((member) => member.member_state === 'unknown')
                  .map((member) => member.name);
          if (names.length === 0) return this.snapshotWithBadges(input.swarm_id);
          // Validate every target before touching any of them, so a batch is all-or-nothing.
          const targets = names.map((name) => this.store.getMember(swarm.id, name));
          for (const target of targets) {
            if (target.member_state !== 'unknown') {
              fail(
                'CONFLICT',
                `Member "${target.name}" is in state "${target.member_state}", not "unknown".`,
              );
            }
            if (resolution === 'killed' && target.role === 'coordinator') {
              fail('SCOPE_DENIED', 'The Coordinator cannot be killed during unknown reconciliation.');
            }
            if (
              resolution === 'killed' &&
              target.workspace_mode === 'worktree' &&
              input.worktree_action === 'require_landed' &&
              (await this.computeHasUnlandedChanges(swarm, target))
            ) {
              fail(
                'UNLANDED_WORKTREE_CHANGES',
                `Member "${target.name}" has unlanded worktree changes; use keep_branch or force_discard to kill during reconciliation.`,
              );
            }
          }
          for (const target of targets) {
            const prevMemberState = target.member_state;
            const prevRuntimeState = target.runtime_state;
            this.store.reconcileUnknownMember(input.swarm_id, target.name, resolution, input.note);
            const reconciledMember = this.store.getMember(swarm.id, target.name);
            if (
              prevMemberState !== reconciledMember.member_state ||
              prevRuntimeState !== reconciledMember.runtime_state
            ) {
              this.emit('swarm.member.state_changed', {
                swarm_id: swarm.id,
                project_id: swarm.project_id,
                member_name: target.name,
                previous_member_state: prevMemberState,
                member_state: reconciledMember.member_state,
                previous_runtime_state: prevRuntimeState,
                runtime_state: reconciledMember.runtime_state,
                active_session_id: reconciledMember.active_session_id,
              });
            }
            if (resolution === 'killed') {
              this.clearWakeTimer(swarm.id, target.name);
              this.pendingTransfer.delete(this.memberKey(swarm.id, target.name));
              if (target.ephemeral_dsh_home) {
                await cleanupEphemeralDshHome(target.ephemeral_dsh_home).catch(() => {});
              }
              if (target.workspace_mode === 'worktree') {
                await this.cleanupMemberWorktree(
                  swarm.project_id,
                  target.checkout_id,
                  input.worktree_action,
                ).catch(() => {});
              }
            }
            if (this.ports.checkoutLeases && target.checkout_id !== PRIMARY_CHECKOUT_ID) {
              try {
                this.ports.checkoutLeases.forceReleaseByOwnerReconcile(
                  swarm.project_id,
                  target.checkout_id,
                  input.note ?? `Owner reconciled unknown Swarm member "${target.name}" as ${resolution}.`,
                );
                this.ports.scheduler?.wake();
              } catch {
                /* No active lease may remain on this checkout. */
              }
            }
            this.emit('swarm.member.reconciled', {
              swarm_id: swarm.id,
              project_id: swarm.project_id,
              member_name: target.name,
              resolution,
            });
          }
          const reconciledNames = targets.map((target) => target.name);
          const coordinatorReconciled = reconciledNames.includes(SWARM_COORDINATOR_NAME);
          const stillUnknown = this.store
            .listMembers(swarm.id)
            .filter((member) => member.member_state === 'unknown')
            .map((member) => member.name);
          if (this.store.getSwarm(swarm.id).status === 'active') {
            // One notice per request. It only wakes the Coordinator once nobody is left in
            // quarantine, and never a Coordinator that was itself just parked on standby.
            const wakeCoordinator =
              stillUnknown.length === 0 &&
              (!coordinatorReconciled || (resolution === 'stopped' && input.resume_pending));
            const meaning =
              resolution === 'stopped'
                ? 'released from quarantine -> standby (stopped: can be woken again; NOT removed)'
                : resolution === 'failed'
                  ? 'released from quarantine -> failed (its last turn is treated as failed; NOT removed)'
                  : 'removed from the Swarm (killed)';
            const body = [
              `Owner reconciled ${reconciledNames.map((name) => '@' + name).join(', ')}: ${meaning}.`,
              resolution === 'stopped'
                ? input.resume_pending
                  ? 'Unread mentions are re-dispatched now.'
                  : 'Unread mentions stay queued until the member is mentioned or woken again.'
                : '',
              stillUnknown.length > 0
                ? `Still quarantined: ${stillUnknown.map((name) => '@' + name).join(', ')}.`
                : '',
              input.note ? `Note: ${input.note}` : '',
            ]
              .filter(Boolean)
              .join(' ');
            const routed = this.router.routePost(
              swarm.id,
              null,
              {
                idempotency_key: `reconcile_unknown_${input.idempotency_key}`,
                kind: wakeCoordinator ? 'directive' : 'status_update',
                priority: 'normal',
                body,
                mentions: wakeCoordinator ? [SWARM_COORDINATOR_NAME] : [],
                artifact_ids: [],
                evidence_op_ids: [],
              },
              { is_user_origin: true },
            );
            if (!routed.replayed) {
              for (const wake of routed.wakes) {
                // Coalesce with any other reconciliation arriving right after this one.
                this.scheduleWake(swarm.id, wake.member_name, null, Math.max(wake.debounce_ms, 1500));
              }
            }
          }
          if (resolution === 'stopped' && input.resume_pending) {
            for (const name of reconciledNames) {
              const member = this.store.getMember(swarm.id, name);
              if (member.pending_wake_seq > member.delivered_seq) {
                this.scheduleWake(swarm.id, name, null, 0);
              }
            }
          }
          return this.snapshotWithBadges(input.swarm_id);
        }

        case 'swarm.landing_confirm': {
          const input = swarmOwnerProcedures['swarm.landing_confirm'].parse(params);
          const swarm = this.store.getSwarm(input.swarm_id);
          const landing = this.store.getLanding(swarm.id, input.landing_id);
          const memberTrees: Array<{
            member_name: string;
            checkout_id: string;
            tree_oid: string | null;
          }> = [];
          if (landing) {
            for (const name of landing.member_names) {
              try {
                const m = this.store.getMember(swarm.id, name);
                if (m.workspace_mode === 'worktree') {
                  const snap = await this.getWorkspaceSnapshot(swarm.project_id, m.checkout_id);
                  memberTrees.push({
                    member_name: name,
                    checkout_id: m.checkout_id,
                    tree_oid: snap.tree_oid,
                  });
                }
              } catch {
                /* Member may already be killed. */
              }
            }
          }
          const confirmed = await confirmHeldLanding(this.createLandingDeps(swarm.project_id), {
            swarm_id: swarm.id,
            landing_id: input.landing_id,
            idempotency_key: input.idempotency_key,
            overwrite_primary_conflicts: input.overwrite_primary_conflicts,
          });
          this.recordLandedMemberTrees(swarm.id, confirmed.landing.id, memberTrees);
          this.emit('swarm.landing.landed', {
            swarm_id: swarm.id,
            project_id: swarm.project_id,
            landing_id: confirmed.landing.id,
            landed_commit_oid: confirmed.landed_commit_oid,
            confirmed_by_owner: true,
          });
          return {
            ...confirmed,
            snapshot: this.snapshotWithBadges(swarm.id),
          };
        }

        case 'swarm.landing_abort': {
          const input = swarmOwnerProcedures['swarm.landing_abort'].parse(params);
          const swarm = this.store.getSwarm(input.swarm_id);
          const aborted = await abortSwarmLanding(this.createLandingDeps(swarm.project_id), {
            swarm_id: swarm.id,
            landing_id: input.landing_id,
          });
          this.emit('swarm.landing.aborted', {
            swarm_id: swarm.id,
            project_id: swarm.project_id,
            landing_id: aborted.landing.id,
          });
          return {
            ...aborted,
            snapshot: this.snapshotWithBadges(swarm.id),
          };
        }

        case 'swarm.shutdown': {
          const input = swarmOwnerProcedures['swarm.shutdown'].parse(params);
          this.shuttingDownSwarms.add(input.swarm_id);
          try {
          const swarm = this.store.getSwarm(input.swarm_id);
          const members = this.store.listMembers(swarm.id);
          if (!input.force) {
            const unknownMembers = members
              .filter((m) => m.member_state === 'unknown')
              .map((m) => m.name);
            if (unknownMembers.length > 0) {
              fail(
                'UNKNOWN_MEMBER_FENCED',
                `Cannot shutdown Swarm with unreconciled unknown members: ${unknownMembers.join(', ')}.`,
              );
            }
            const unlandedMembers: string[] = [];
            for (const m of members) {
              if (m.member_state === 'killed') continue;
              const action = input.worktree_actions?.[m.name] ?? 'require_landed';
              if (m.workspace_mode === 'worktree' && action === 'require_landed') {
                if (await this.computeHasUnlandedChanges(swarm, m)) {
                  unlandedMembers.push(m.name);
                }
              }
            }
            if (unlandedMembers.length > 0) {
              fail(
                'UNLANDED_WORKTREE_CHANGES',
                `Cannot shutdown Swarm with unlanded worktrees: ${unlandedMembers.join(', ')}.`,
              );
            }
          }
          const updated = this.store.shutdownSwarm(swarm.id, {
            reason: input.reason,
            status: 'shutdown',
          });
          this.pendingMainTurnText.delete(swarm.id);
          this.pendingMainTurnAttachments.delete(swarm.id);
          this.pendingMainTurnSlots.delete(swarm.id);
          this.pendingMainTurnTitleHint.delete(swarm.id);
          this.pendingMainTurnSessionId.delete(swarm.id);
          this.hostParentSessionBySwarm.delete(swarm.id);
          for (const m of members) {
            this.clearWakeTimer(swarm.id, m.name);
            this.pendingTransfer.delete(this.memberKey(swarm.id, m.name));
            this.pendingWatchdogNudge.delete(this.memberKey(swarm.id, m.name));
            this.deferredUncountedWakes.delete(this.memberKey(swarm.id, m.name));
            if (m.active_session_id) {
              this.activeSessionToMember.delete(m.active_session_id);
              this.cancelActiveSessionQuietly(swarm.project_id, m);
            }
            if (m.ephemeral_dsh_home) {
              await cleanupEphemeralDshHome(m.ephemeral_dsh_home).catch(() => {});
            }
            if (m.workspace_mode === 'worktree' && m.member_state !== 'killed') {
              const action: SwarmWorktreeAction =
                input.worktree_actions?.[m.name] ??
                (input.force ? 'force_discard' : 'require_landed');
              await this.cleanupMemberWorktree(swarm.project_id, m.checkout_id, action).catch(
                () => {},
              );
            }
            const afterMember = this.store.getMember(swarm.id, m.name);
            if (
              m.member_state !== afterMember.member_state ||
              m.runtime_state !== afterMember.runtime_state
            ) {
              this.emit('swarm.member.state_changed', {
                swarm_id: swarm.id,
                project_id: swarm.project_id,
                member_name: m.name,
                previous_member_state: m.member_state,
                member_state: afterMember.member_state,
                previous_runtime_state: m.runtime_state,
                runtime_state: afterMember.runtime_state,
                active_session_id: afterMember.active_session_id,
              });
            }
          }
          for (const landing of this.store.listLandings(swarm.id)) {
            if (
              landing.staging_checkout_id &&
              (landing.status === 'staging' ||
                landing.status === 'conflict' ||
                landing.status === 'verifying' ||
                (landing.status === 'held_for_user' && input.force))
            ) {
              await abortSwarmLanding(this.createLandingDeps(swarm.project_id), {
                swarm_id: swarm.id,
                landing_id: landing.id,
                reason: 'Swarm shutdown',
              }).catch(() => {});
            }
          }
          this.emit('swarm.shutdown', {
            swarm_id: updated.id,
            project_id: updated.project_id,
            status: updated.status,
            reason: input.reason ?? null,
          });
          this.armNextScheduleTimer();
          return this.snapshotWithBadges(updated.id);
          } finally {
            this.shuttingDownSwarms.delete(input.swarm_id);
          }
        }

        case 'swarm.member_cancel': {
          const input = swarmOwnerProcedures['swarm.member_cancel'].parse(params);
          const swarm = this.store.getSwarm(input.swarm_id);
          const result = this.executeMemberCancel(swarm, null, {
            target_name: input.target_name,
            reason: input.reason,
          });
          return {
            ...result,
            snapshot: this.snapshotWithBadges(swarm.id),
          };
        }

        case 'swarm.member_retry': {
          const input = swarmOwnerProcedures['swarm.member_retry'].parse(params);
          const swarm = this.store.getSwarm(input.swarm_id);
          const member = this.store.getMember(swarm.id, input.target_name);
          if (
            swarm.status === 'completed' ||
            swarm.status === 'cancelled' ||
            swarm.status === 'shutdown'
          ) {
            fail('SWARM_CLOSED', `Swarm "${swarm.id}" is already ${swarm.status}.`);
          }
          if (swarm.status === 'paused') {
            return {
              target_name: member.name,
              queued: false,
              reason: 'swarm_paused',
              snapshot: this.store.snapshot(swarm.id),
            };
          }
          const key = this.memberKey(swarm.id, member.name);
          const trackedActive = [...this.activeSessionToMember.values()].some(
            (entry) => entry.swarmId === swarm.id && entry.memberName === member.name,
          );
          if (
            member.member_state === 'working' ||
            member.member_state === 'spawning' ||
            member.member_state === 'queued' ||
            member.runtime_state === 'reconnecting' ||
            member.active_session_id !== null ||
            this.inFlightTurns.has(key) ||
            trackedActive
          ) {
            return {
              target_name: member.name,
              queued: false,
              reason: 'already_active',
              snapshot: this.store.snapshot(swarm.id),
            };
          }
          if (member.member_state !== 'failed') {
            return {
              target_name: member.name,
              queued: false,
              reason: 'member_not_failed',
              snapshot: this.store.snapshot(swarm.id),
            };
          }
          if (member.pending_wake_seq <= member.acked_seq) {
            return {
              target_name: member.name,
              queued: false,
              reason: 'no_pending_task',
              snapshot: this.store.snapshot(swarm.id),
            };
          }
          const currentSnapshot = this.store.snapshot(swarm.id);
          if (currentSnapshot.budget.exhausted) {
            return {
              target_name: member.name,
              queued: false,
              reason: 'budget_exhausted',
              snapshot: currentSnapshot,
            };
          }
          this.updateMemberStateAndEmit(
            swarm.id,
            member.name,
            {
              ...(member.delivered_seq > member.acked_seq
                ? { delivered_seq: Math.max(0, member.acked_seq) }
                : {}),
              member_state: 'queued',
            },
            swarm.project_id,
          );
          if (swarm.status === 'needs_attention') {
            this.targetedRetryAllowed.add(key);
          }
          this.scheduleWake(swarm.id, member.name, null, 0);
          return {
            target_name: member.name,
            queued: true,
            reason: null,
            snapshot: this.store.snapshot(swarm.id),
          };
        }

        case 'swarm.member_kill': {
          const input = swarmOwnerProcedures['swarm.member_kill'].parse(params);
          const swarm = this.store.getSwarm(input.swarm_id);
          const result = await this.executeMemberKill(swarm, null, {
            target_name: input.target_name,
            worktree_action: input.worktree_action,
            idempotency_key: input.idempotency_key,
          });
          return {
            replayed: result.replayed,
            target_name: result.killed.member.name,
            orphaned_children: result.killed.orphaned_children,
            worktree_cleanup: result.worktree_cleanup,
            snapshot: this.snapshotWithBadges(swarm.id),
          };
        }

        case 'swarm.member_switch_model': {
          const input = swarmOwnerProcedures['swarm.member_switch_model'].parse(params);
          const swarm = this.store.getSwarm(input.swarm_id);
          const result = await this.executeMemberSwitchModel(swarm, null, {
            target_name: input.target_name,
            ...(input.agent_profile_id !== undefined
              ? { agent_profile_id: input.agent_profile_id }
              : {}),
            model: input.model,
            reasoning_effort: input.reasoning_effort,
            cancel_active_turn: input.cancel_active_turn,
            reason: input.reason,
            idempotency_key: input.idempotency_key,
          });
          return {
            ...result,
            snapshot: this.snapshotWithBadges(swarm.id),
          };
        }

        case 'swarm.member_switch_profile': {
          const input = swarmOwnerProcedures['swarm.member_switch_profile'].parse(params);
          const swarm = this.store.getSwarm(input.swarm_id);
          const result = await this.executeMemberSwitchModel(swarm, null, {
            target_name: input.target_name,
            agent_profile_id: input.agent_profile_id,
            model: input.model,
            reasoning_effort: input.reasoning_effort,
            cancel_active_turn: input.cancel_active_turn,
            reason: input.reason,
            idempotency_key: input.idempotency_key,
          });
          return {
            ...result,
            snapshot: this.snapshotWithBadges(swarm.id),
          };
        }

        case 'swarm.land_plan': {
          const input = swarmOwnerProcedures['swarm.land_plan'].parse(params);
          const swarm = this.store.getSwarm(input.swarm_id);
          return await this.executeLandPlanInternal(swarm, input.member_names);
        }

        case 'swarm.land_execute': {
          const input = swarmOwnerProcedures['swarm.land_execute'].parse(params);
          const swarm = this.store.getSwarm(input.swarm_id);
          const executed = await this.executeLandRunInternal(swarm, {
            member_names: input.member_names,
            idempotency_key: input.idempotency_key,
            stage_only: input.stage_only,
            allow_stale_verification: input.allow_stale_verification,
          });
          return {
            ...executed,
            snapshot: this.snapshotWithBadges(swarm.id),
          };
        }

        case 'swarm.board_read': {
          const input = swarmOwnerProcedures['swarm.board_read'].parse(params);
          const swarm = this.store.getSwarm(input.swarm_id);
          return this.store.readBoardMessages(swarm.id, {
            from_seq: input.from_seq,
            after_seq: input.after_seq,
            to_seq: input.to_seq,
            limit: input.limit,
            sender: input.sender,
            mentions_me: input.mentions_me,
            viewer_name: input.mentions_me ? SWARM_COORDINATOR_NAME : undefined,
          });
        }

        case 'swarm.inspect_evidence': {
          const input = swarmOwnerProcedures['swarm.inspect_evidence'].parse(params);
          const swarm = this.store.getSwarm(input.swarm_id);
          const target = this.store.getMember(swarm.id, input.member_name);
          const targetGrants = this.collectMemberGrantIds(swarm.id, target);
          return await inspectSwarmMemberEvidence({
            host: this.createEvidencePort(swarm.project_id),
            target,
            targetGrantIds: targetGrants,
            op_id: input.op_id,
            include_output: input.include_output,
            stdout_offset: input.stdout_offset,
            stderr_offset: input.stderr_offset,
            limit: input.limit,
          });
        }

        case 'swarm.member_sessions':
          return this.memberSessions(params);

        case 'swarm.member_message':
          return await this.memberMessage(params);
        case 'swarm.schedule.create': {
          const { swarm_id, ...input } = swarmOwnerProcedures[method].parse(params);
          const swarm = this.store.getSwarm(swarm_id);
          if (swarm.status !== 'active') fail('INVALID_REQUEST', 'Schedules require an active Swarm.');
          const target = this.store.getMember(swarm_id, input.target_name ?? SWARM_COORDINATOR_NAME);
          if (['killed', 'killing'].includes(target.member_state))
            fail('INVALID_REQUEST', 'Cannot schedule a killed member.');
          if (input.cancel_on_message && !['any', 'never'].includes(input.cancel_on_message))
            this.store.getMember(swarm_id, input.cancel_on_message);
          const { schedule, replayed } = this.store.schedules.create(swarm_id, '__owner__',
            { ...input, target_name: target.name }, this.nowMs());
          if (!replayed) {
            this.emit('swarm.schedule.created', { swarm_id, project_id: swarm.project_id, schedule });
            this.armNextScheduleTimer();
          }
          return { schedule, snapshot: this.snapshotWithBadges(swarm_id) };
        }
        case 'swarm.schedule.pause':
        case 'swarm.schedule.resume':
        case 'swarm.schedule.cancel': {
          const input = swarmOwnerProcedures[method].parse(params);
          const operation = method.replace('swarm.schedule.', 'owner_schedule_');
          const swarm = this.store.getSwarm(input.swarm_id);
          const existing = this.store.schedules.get(swarm.id, input.schedule_id);
          const requestHash = hash(
            canonical({
              operation,
              swarm_id: swarm.id,
              schedule_id: existing.id,
            }),
          );
          const result = this.store.runInSavepoint(operation, () => {
            const priorIntent = this.store.lookupIntent(
              swarm.id,
              '__owner__',
              input.idempotency_key,
            );
            if (priorIntent) {
              if (priorIntent.request_hash !== requestHash) {
                fail(
                  'IDEMPOTENCY_CONFLICT',
                  `Idempotency key "${input.idempotency_key}" was already used for another schedule request.`,
                );
              }
              return {
                replayed: true as const,
                wasActive: false,
                schedule: this.store.schedules.get(swarm.id, existing.id),
              };
            }
            const wasActive = existing.status === 'active' || existing.status === 'paused';
            if (method === 'swarm.schedule.resume' && swarm.status !== 'active')
              fail('INVALID_REQUEST', 'Resume the Swarm first.');
            const updated = method === 'swarm.schedule.cancel'
              ? this.store.schedules.cancel(swarm.id, existing.id, 'owner', this.nowMs())
              : this.store.schedules.setOwnerPaused(swarm.id, existing.id, method === 'swarm.schedule.pause', this.nowMs());
            this.store.recordIntent(
              swarm.id,
              '__owner__',
              input.idempotency_key,
              operation,
              requestHash,
              { schedule_id: updated.id, status: updated.status },
            );
            return { replayed: false as const, wasActive, schedule: updated };
          });
          if (!result.replayed && result.wasActive) {
            this.emit(method === 'swarm.schedule.cancel' ? 'swarm.schedule.cancelled' :
              method === 'swarm.schedule.pause' ? 'swarm.schedule.paused' : 'swarm.schedule.resumed', {
              swarm_id: swarm.id,
              project_id: swarm.project_id,
              schedule: result.schedule,
              ...(method === 'swarm.schedule.cancel' ? { cancelled_by: 'owner' } : {}),
            });
            this.armNextScheduleTimer();
          }
          return {
            schedule: result.schedule,
            snapshot: this.snapshotWithBadges(swarm.id),
          };
        }

        default:
          fail('INVALID_REQUEST', `Unknown Swarm procedure "${method}".`);
      }
    } catch (error) {
      markRequestRejected(error);
      throw error;
    }
  }

  /**
   * Lists the latest recorded turns (`swarm_member_sessions`) and assignment brief
   * for a single Swarm member, ordered chronologically (oldest -> newest) within `limit`.
   */
  memberSessions(params: unknown): SwarmMemberSessionsResult {
    try {
      const input = swarmOwnerProcedures['swarm.member_sessions'].parse(params);
      const swarm = this.store.getSwarm(input.swarm_id);
      const member = this.store.getMember(swarm.id, input.member_name);

      const sessionRows = this.db
        .prepare(
          `SELECT session_id, swarm_id, member_id, member_name, conversation_id, grant_id,
                  status, board_seq_at_settle, created_at, updated_at
           FROM (
             SELECT session_id, swarm_id, member_id, member_name, conversation_id, grant_id,
                    status, board_seq_at_settle, created_at, updated_at, rowid AS _rid
             FROM swarm_member_sessions
             WHERE swarm_id = ? AND member_name = ?
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?
           )
           ORDER BY created_at ASC, _rid ASC`,
        )
        .all(swarm.id, member.name, input.limit) as Array<Record<string, unknown>>;

      const sessions: SwarmMemberSessionEntry[] = sessionRows.map((row) => {
        const sessionId = String(row.session_id);
        const status = String(row.status);
        const projected = this.readSessionAssistantOutput(sessionId, status);
        const assistantText = projected ? this.formatMemberSessionText(projected.output) : '';
        return {
          session_id: sessionId,
          swarm_id: String(row.swarm_id),
          member_id: String(row.member_id),
          member_name: String(row.member_name),
          conversation_id: String(row.conversation_id),
          grant_id: String(row.grant_id),
          status,
          board_seq_at_settle:
            typeof row.board_seq_at_settle === 'number' ? row.board_seq_at_settle : null,
          created_at: String(row.created_at),
          updated_at: String(row.updated_at),
          ...(projected
            ? {
                assistant_output: projected.output,
                assistant_output_seq: projected.seq,
                assistant_text: assistantText,
              }
            : {}),
        };
      });

      const briefRows = this.db
        .prepare(
          `SELECT seq, kind, mentions_json, body
           FROM swarm_board_messages
           WHERE swarm_id = ? AND kind IN ('brief', 'directive')
           ORDER BY seq ASC`,
        )
        .all(swarm.id) as Array<{
        seq?: unknown;
        kind?: unknown;
        mentions_json?: unknown;
        body?: unknown;
      }>;

      let fullBrief: string | null = null;
      let briefSeq: number | null = null;
      let fallbackDirective: { seq: number; body: string } | null = null;
      for (const row of briefRows) {
        if (typeof row.seq !== 'number' || typeof row.body !== 'string') continue;
        let mentions: string[] = [];
        if (typeof row.mentions_json === 'string') {
          try {
            const parsed = JSON.parse(row.mentions_json);
            if (Array.isArray(parsed)) {
              mentions = parsed.filter((item): item is string => typeof item === 'string');
            }
          } catch {
            mentions = [];
          }
        }
        if (!mentions.includes(member.name)) continue;
        if (row.kind === 'brief') {
          fullBrief = row.body;
          briefSeq = row.seq;
          break;
        }
        if (row.kind === 'directive' && fallbackDirective === null) {
          fallbackDirective = { seq: row.seq, body: row.body };
        }
      }
      if (fullBrief === null && fallbackDirective !== null) {
        fullBrief = fallbackDirective.body;
        briefSeq = fallbackDirective.seq;
      }
      if (fullBrief === null && member.role === 'coordinator' && swarm.goal) {
        fullBrief = swarm.goal;
        briefSeq = null;
      }

      return {
        swarm_id: swarm.id,
        member,
        full_brief: fullBrief,
        brief_seq: briefSeq,
        sessions,
      };
    } catch (error) {
      markRequestRejected(error);
      throw error;
    }
  }

  /**
   * Sends an owner-originated direct directive to a specific Swarm member with optional
   * attachments across all 7 providers. Strictly requires the Swarm to be `active`.
   */
  async memberMessage(params: unknown): Promise<SwarmMemberMessageResult> {
    try {
      const input = swarmOwnerProcedures['swarm.member_message'].parse(params);
      const text = input.text.trim();
      const attachments = input.attachments ?? [];
      if (text.length === 0 && attachments.length === 0) {
        fail('INVALID_INPUT', 'Write a message or attach at least one file.');
      }

      const swarm = this.store.getSwarm(input.swarm_id);
      if (this.shuttingDownSwarms.has(swarm.id) || swarm.status !== 'active') {
        fail(
          'INVALID_STATE',
          `Cannot send direct message to Swarm member while Swarm "${swarm.id}" is "${swarm.status}". Swarm must be active.`,
        );
      }
      this.ports.host(swarm.project_id);

      const target = this.store.getMember(swarm.id, input.member_name);
      if (target.member_state === 'killed' || target.member_state === 'killing') {
        fail(
          'INVALID_STATE',
          `Cannot send direct message to member "@${target.name}" because it is ${target.member_state}.`,
        );
      }
      if (target.member_state === 'unknown') {
        fail(
          'UNKNOWN_MEMBER_FENCED',
          `Cannot send direct message to member "@${target.name}" while fenced in unknown state; reconcile or retry first.`,
        );
      }

      if (attachments.length > 0) {
        const targetProfile = this.ports.profiles.get(target.agent_profile_id);
        normalizeProvider(targetProfile.provider);
        this.ports.validateAttachments?.(swarm.project_id, targetProfile.provider, attachments);
      }
      const attachmentIds = attachments.map((a) => a.artifact_id);

      const routed = this.router.routePost(
        swarm.id,
        null,
        {
          idempotency_key: input.idempotency_key,
          kind: 'directive',
          priority: input.priority,
          body: text || 'Please inspect the attached files.',
          mentions: [target.name],
          artifact_ids: attachmentIds,
          evidence_op_ids: [],
        },
        { is_user_origin: true },
      );

      if (routed.replayed) {
        return {
          replayed: true,
          post: routed.message,
          delivery_receipts: [],
          urgent_receipts: [],
          snapshot: this.store.snapshot(swarm.id),
        };
      }

      this.emit('swarm.board.posted', {
        swarm_id: swarm.id,
        project_id: swarm.project_id,
        seq: routed.message.seq,
        sender: null,
        kind: 'directive',
        priority: input.priority,
        epoch: routed.message.epoch,
      });

      let urgentReceipts: SwarmUrgentDeliveryReceipt[] = [];
      const currentTarget = this.store.getMember(swarm.id, target.name);
      if (input.priority === 'urgent' && currentTarget.member_state === 'working') {
        if (attachments.length === 0) {
          urgentReceipts = await this.deliverUrgentToWorkingTargets(
            this.store.getSwarm(swarm.id),
            routed.message.seq,
            [target.name],
            input.interrupt_if_unsteerable,
          );
        } else if (input.interrupt_if_unsteerable && currentTarget.active_session_id) {
          this.clearWakeTimer(swarm.id, target.name);
          this.cancelActiveSessionQuietly(swarm.project_id, currentTarget);
          this.updateMemberStateAndEmit(
            swarm.id,
            target.name,
            {
              member_state: 'queued',
              runtime_state: 'cold',
              active_session_id: null,
              active_grant_id: null,
            },
            swarm.project_id,
          );
          this.scheduleWake(swarm.id, target.name, null, 0);
          urgentReceipts = [
            {
              target_name: target.name,
              delivery: 'cancelled_and_requeued',
              status: 'cancelled_requeued',
              reason: 'attachments_require_fresh_turn',
            },
          ];
        } else {
          urgentReceipts = [
            {
              target_name: target.name,
              delivery: 'queued_next_turn',
              status: 'rejected',
              reason: 'attachments_require_fresh_turn',
            },
          ];
        }
      } else {
        const shouldWake = routed.receipts.some(
          (receipt) => receipt.target_name === target.name && receipt.status === 'queued',
        );
        if (shouldWake) {
          this.scheduleWake(swarm.id, target.name, null, 0);
        }
      }

      return {
        replayed: false,
        post: routed.message,
        delivery_receipts: routed.receipts,
        urgent_receipts: urgentReceipts,
        snapshot: this.store.snapshot(swarm.id),
      };
    } catch (error) {
      markRequestRejected(error);
      throw error;
    }
  }

  /**
   * Resolves a Swarm member's active or most recent session target for project-scoped telemetry.
   * Returns `null` when the swarm or member does not exist or belongs to another project.
   */
  resolveMemberTelemetryTarget(
    projectId: string,
    swarmId: string,
    memberName: string,
  ): SwarmMemberTelemetryTarget | null {
    if (!projectId || !swarmId || !memberName) return null;
    let swarm: SwarmRecord;
    let member: SwarmMemberRecord;
    try {
      swarm = this.store.getSwarm(swarmId);
      if (swarm.project_id !== projectId) return null;
      member = this.store.getMember(swarm.id, memberName);
    } catch {
      return null;
    }

    let sessionId: string | null = member.active_session_id ?? null;
    if (!sessionId) {
      try {
        const latest = this.db
          .prepare(
            `SELECT session_id
             FROM swarm_member_sessions
             WHERE swarm_id = ? AND member_name = ?
             ORDER BY created_at DESC, rowid DESC
             LIMIT 1`,
          )
          .get(swarm.id, member.name) as { session_id?: unknown } | undefined;
        if (typeof latest?.session_id === 'string' && latest.session_id) {
          sessionId = latest.session_id;
        }
      } catch {
        sessionId = null;
      }
    }

    return {
      projectId: swarm.project_id,
      swarmId: swarm.id,
      memberName: member.name,
      sessionId,
      agentProfileId: member.agent_profile_id,
      provider: member.provider,
      model: member.model,
      reasoningEffort: member.reasoning_effort,
      conversationId: swarm.host_conversation_id,
    };
  }

  /**
   * Schedule a coalesced turn wake for a Swarm member.
   * Respects `paused` / `shutdown` / `unknown` / `killed` fences.
   */
  scheduleWake(
    swarmId: string,
    memberName: string,
    originMember: string | null,
    debounceMs: number,
  ): void {
    if (this.closed) return;
    const key = this.memberKey(swarmId, memberName);
    if (originMember !== null || !this.wakeOrigin.has(key)) {
      this.wakeOrigin.set(key, originMember);
    }
    const existing = this.wakeTimers.get(key);
    if (existing) {
      if (debounceMs === 0) {
        clearTimeout(existing);
        this.wakeTimers.delete(key);
      } else {
        return;
      }
    }
    const timer = setTimeout(() => {
      this.wakeTimers.delete(key);
      void this.dispatchMemberTurn(swarmId, memberName).catch((error) => {
        let projectId: string | undefined;
        try {
          projectId = this.store.getSwarm(swarmId).project_id;
        } catch {
          projectId = undefined;
        }
        this.emit('swarm.dispatch.error', {
          swarm_id: swarmId,
          ...(projectId ? { project_id: projectId } : {}),
          member_name: memberName,
          error: publicError(error),
        });
      });
    }, Math.max(0, debounceMs));
    this.wakeTimers.set(key, timer);
  }

  /** Dispatch a single coalesced turn for `memberName` with an independent `session_id` + `grant_id`. */
  async dispatchMemberTurn(swarmId: string, memberName: string): Promise<void> {
    if (this.closed) return;
    const key = this.memberKey(swarmId, memberName);
    if (this.inFlightTurns.has(key)) return;

    const swarm = this.store.getSwarm(swarmId);
    const allowNeedsAttention =
      swarm.status === 'needs_attention' && this.targetedRetryAllowed.has(key);
    if (swarm.status !== 'active' && !allowNeedsAttention) return;
    let member = this.store.getMember(swarmId, memberName);
    if (
      member.member_state === 'killed' ||
      member.member_state === 'killing' ||
      member.member_state === 'unknown' ||
      member.member_state === 'working' ||
      member.member_state === 'waiting_for_user' ||
      member.runtime_state === 'reconnecting'
    ) {
      return;
    }
    if (member.pending_model_switch) {
      await this.applyPendingModelSwitchIfAny(swarmId, memberName);
      if (this.closed || this.inFlightTurns.has(key)) return;
      member = this.store.getMember(swarmId, memberName);
      if (
        member.member_state === 'killed' ||
        member.member_state === 'killing' ||
        member.member_state === 'unknown' ||
        member.member_state === 'working' ||
        member.member_state === 'waiting_for_user' ||
        member.runtime_state === 'reconnecting'
      ) {
        return;
      }
    }
    const hasPendingNudge = this.pendingWatchdogNudge.has(key);
    if (member.pending_wake_seq <= member.delivered_seq && !hasPendingNudge) return;

    // Batch D: Per-(provider, account_identity) 429 / Quota Exhausted isolation.
    const quotaBucket = this.quotaBucketForMember(member);
    const remainingCooldown = this.quotaTracker.remainingCooldownMs(quotaBucket);
    if (remainingCooldown > 0) {
      if (member.member_state !== 'queued') {
        this.updateMemberStateAndEmit(
          swarmId,
          memberName,
          {
            member_state: 'queued',
          },
          swarm.project_id,
        );
      }
      this.emit('swarm.quota.deferred', {
        swarm_id: swarmId,
        project_id: swarm.project_id,
        member_name: memberName,
        bucket_key: quotaBucket,
        retry_after_ms: remainingCooldown,
      });
      this.scheduleWake(swarmId, memberName, this.wakeOrigin.get(key) ?? null, remainingCooldown);
      return;
    }

    this.store.setWorkerRefund(member, false);
    this.inFlightTurns.add(key);
    const wakeOrigin = this.wakeOrigin.get(key) ?? null;
    this.wakeOrigin.delete(key);
    const watchdogNudge = this.pendingWatchdogNudge.get(key) ?? null;
    if (watchdogNudge !== null) this.pendingWatchdogNudge.delete(key);
    if (this.deferredUncountedWakes.delete(key)) {
      this.store.incrementEpochWakeCount(swarmId, 1);
    }

    let sessionId = 'sws_' + randomUUID().replaceAll('-', '').slice(0, 20);
    if (member.role === 'coordinator') {
      const preferred = this.pendingMainTurnSessionId.get(swarmId);
      if (preferred) {
        this.pendingMainTurnSessionId.delete(swarmId);
        if (this.isSessionIdUnused(preferred)) {
          sessionId = preferred;
        }
      }
    }
    const schedulingPriority = member.role !== 'coordinator' && this.store.schedules.hasPendingRun(
      swarmId, member.name, member.delivered_seq,
    ) ? 'P1' : this.computeSchedulingPriority(member);
    const permissionMode = member.permission === 'workspace_full' ? 'full_access' : 'read_only';
    const modes: Array<'read' | 'edit' | 'execute'> =
      member.permission === 'workspace_full' ? ['read', 'edit', 'execute'] : ['read'];
    const grantMeta = buildGrantMetadata(member);
    const swarmControls = buildSwarmRuntimeControls(member);
    // A read-only Swarm member grant is a Crossnode execution boundary, not a Claude-native
    // interactive plan mode (which triggers ExitPlanMode and blocks swarm_post). Match team-service.ts.
    const nativeControls =
      member.provider === 'claude' && permissionMode === 'read_only'
        ? undefined
        : clampSwarmNativeControls(
            member.provider,
            defaultNativeControls(member.provider, permissionMode),
            swarmControls,
            member.permission,
          );
    const claudeNativePerm: Grant['native_permissions'] =
      member.provider === 'claude' &&
      permissionMode === 'full_access' &&
      nativeControls?.permission_mode
        ? nativePermissionAuthoritySchema.parse({
            provider: 'claude',
            mode: nativeControls.permission_mode,
          })
        : undefined;

    const transfer = this.pendingTransfer.get(key);
    const lastSettled = this.getLastSettledMemberSession(swarmId, memberName);
    let forkFrom: { session_id: string; boundary: 'after' } | undefined;
    let resumeFrom: string | undefined;
    let resumedFromHostParent = false;
    let resumedFromFailedMember = false;
    let hostContextReset = false;
    const handoff =
      member.role === 'coordinator'
        ? this.ports.pendingHandoff?.(swarm.host_conversation_id)
        : null;
    if (handoff) {
      this.hostParentSessionBySwarm.delete(swarmId);
      this.store.updateMemberState(swarmId, memberName, { native_session_id: null });
      hostContextReset = true;
    } else if (transfer?.kind === 'native_fork') {
      forkFrom = { session_id: transfer.source_session_id, boundary: transfer.boundary };
      this.authorizedForks.set(sessionId, transfer.source_session_id);
    } else if (transfer?.kind !== 'self_handoff' && lastSettled && member.native_session_id) {
      resumeFrom = lastSettled.session_id;
      resumedFromFailedMember =
        lastSettled.status === 'failed' || lastSettled.status === 'cancelled';
    } else if (member.role === 'coordinator' && transfer?.kind !== 'self_handoff' && !lastSettled) {
      const hostParentId = this.hostParentSessionBySwarm.get(swarmId);
      if (hostParentId) {
        this.hostParentSessionBySwarm.delete(swarmId);
        if (this.isHostSessionResumable(hostParentId, swarm, member)) {
          resumeFrom = hostParentId;
          resumedFromHostParent = true;
        }
      }
    }

    let grantId: string | null = null;
    let attachedMainTurn = false;
    let attachedSwarmMeta: ConversationTurnSwarmMeta | null = null;
    try {
      const host = this.ports.host(swarm.project_id);
      const workspaceControl =
        member.depth === 0
          ? await this.getWorkspaceControlInfo(swarm.project_id, member.checkout_id)
          : null;
      const handoffCoveredSeq =
        transfer?.kind === 'structured_handoff' && typeof transfer.covered_board_seq === 'number'
          ? transfer.covered_board_seq
          : 0;
      const envelopeFromSeq =
        handoffCoveredSeq > member.delivered_seq ? handoffCoveredSeq + 1 : undefined;
      const envelope = this.router.buildWakeDeltaEnvelope(swarmId, memberName, {
        ...(workspaceControl ? { workspace: workspaceControl } : {}),
        ...(envelopeFromSeq !== undefined ? { from_seq: envelopeFromSeq } : {}),
      });
      const pendingAttachments =
        member.role === 'coordinator' ? this.pendingMainTurnAttachments.get(swarmId) : undefined;
      const turnArtifactIdSet = new Set<string>();
      const attachmentMessages =
        envelopeFromSeq !== undefined
          ? this.store.readBoardMessages(swarmId, {
              from_seq: member.delivered_seq + 1,
              limit: 200,
            }).messages
          : envelope.messages;
      for (const msg of attachmentMessages) {
        if (!msg.mentions.includes(memberName) && !msg.mentions.includes('all')) continue;
        for (const artifactId of msg.artifact_ids) {
          if (artifactId) turnArtifactIdSet.add(artifactId);
        }
      }
      if (pendingAttachments) {
        for (const item of pendingAttachments) {
          if (item.artifact_id) turnArtifactIdSet.add(item.artifact_id);
        }
      }
      const turnArtifactIds = [...turnArtifactIdSet];
      const hostConvCtx =
        this.ports.resolveHostConversationContext?.(swarm.host_conversation_id) ?? null;
      await this.ports.sessions.extensions?.probeForTurn({
        project_id: swarm.project_id, session_id: sessionId, provider: member.provider,
        agent_profile_id: member.agent_profile_id, extension_ids: hostConvCtx?.extension_ids,
        disabled_extension_ids: hostConvCtx?.disabled_extension_ids,
      });
      const grantArtifactIds = [
        ...new Set<string>([
          ...this.store.listSwarmArtifactIds(swarmId),
          ...turnArtifactIds,
          ...(this.ports.listHostContextArtifactIds
            ? this.ports.listHostContextArtifactIds(swarm.host_conversation_id)
            : []),
        ]),
      ];

      const issued = await this.ports.issueGrant({
        project_id: swarm.project_id,
        session_id: sessionId,
        permission_mode: permissionMode,
        modes,
        command_profiles: [],
        browser_ids: [...(hostConvCtx?.browser_ids ?? [])],
        visual_origins: [...(hostConvCtx?.visual_origins ?? [])],
        artifact_ids: grantArtifactIds,
        approval_tools: [],
        ttl_seconds: 3600,
        full_access_confirmed: member.permission === 'workspace_full',
        checkout_id: member.checkout_id,
        workspace_jailed: member.role === 'worker',
        swarm: grantMeta,
        ...(claudeNativePerm ? { native_permissions: claudeNativePerm } : {}),
      });
      grantId = issued.id;

      // Re-check member & swarm state after async grant/workspace awaits so a cancellation,
      // kill, or pause arriving mid-dispatch aborts cleanly before launching the runtime.
      const freshSwarm = this.store.getSwarm(swarmId);
      const freshMember = this.store.getMember(swarmId, memberName);
      const freshAllowNeedsAttention =
        freshSwarm.status === 'needs_attention' && this.targetedRetryAllowed.has(key);
      if (
        this.closed ||
        (freshSwarm.status !== 'active' && !freshAllowNeedsAttention) ||
        freshMember.member_state === 'killed' ||
        freshMember.member_state === 'killing' ||
        freshMember.member_state === 'unknown' ||
        freshMember.member_state === 'working' ||
        freshMember.member_state === 'waiting_for_user' ||
        freshMember.runtime_state === 'reconnecting' ||
        (freshMember.pending_wake_seq <= freshMember.delivered_seq && watchdogNudge === null)
      ) {
        this.authorizedForks.delete(sessionId);
        this.targetedRetryAllowed.delete(key);
        try {
          this.ports.host(swarm.project_id).store.revoke(grantId);
        } catch {}
        return;
      }
      this.targetedRetryAllowed.delete(key);

      const protocolBlock =
        member.depth === 0
          ? [
              `<swarm_protocol role="coordinator" name="${member.name}" depth="0" swarm_id="${swarm.id}">`,
              'You are @coordinator of this Crossnode Swarm. Coordinate formal Swarm work strictly through Crossnode Swarm MCP tools (`swarm_spawn`, `swarm_post`, `swarm_read_board`, `swarm_overview_update`, `swarm_status`, `swarm_inspect_evidence`, `swarm_schedule`, `swarm_land_plan`, `swarm_land_execute`, `swarm_kill`, `swarm_cancel_turn`); do NOT invoke native workflow, schedule, worktree, or built-in swarm tools.',
              'Task triage & execution balance (choose lightweight direct/subagent vs formal Swarm — avoid both extremes):',
              '- User-explicit instructions always take precedence (e.g., if the user explicitly asks to use Swarm, names cross-vendor collaborators, or asks to handle directly).',
              '- Lightweight / non-Swarm follow-ups (quick Q&A, read-only codebase or external-path research, or small single-file/tightly coupled edits that do not warrant a multi-worker Swarm round): handle directly in @coordinator and, when >=2 independent read-only lookups help (and your provider/subagent policy allows it), use lightweight native subagents (e.g., Antigravity `invoke_subagent` with `TypeName="self"` / Claude `Agent` / Codex native read-only subagent) instead of spawning Swarm workers or rewriting the Swarm Overview panel.',
              '- Formal Swarm work (multi-module implementation, parallel edits across disjoint file slices or Git worktrees, cross-vendor collaboration via `<swarm_authorized_slots>`, or structured multi-track design/verification): update the Overview task panel via `swarm_overview_update` (`title`, `goal`, and current-round `workstreams`; prior rounds remain on the Swarm Board), and act as a hands-on lead — combine orchestration with direct implementation (handle shared contracts/core wiring, integration, code review, final builds/verification, and optionally one core track yourself) while delegating >=2 independent tracks via `swarm_spawn` (omit `authorized_slot_id` to spawn same-provider helper workers — concurrent turns follow `max_concurrent_workers` in `<capacity>` with automatic queueing and `soft_roster_limit` is a soft reminder; pass `authorized_slot_id` only for `<swarm_authorized_slots>`).',
              '- Workspace selection for `swarm_spawn` (check `<workspace>` in `<control>`): use `workspace="worktree"` only when `worktree_available="true"` and isolated Git branches from HEAD are desirable (worktrees exclude uncommitted primary edits). When `worktree_available="false"` (e.g., non-Git repo) or when workers must build on current uncommitted primary edits, use `workspace="inherit"` with strictly non-overlapping file ownership (or `permission="read_only"` for scouts/reviewers) rather than avoiding delegation.',
              '- Autonomous scheduled wake-ups: use `swarm_schedule` (`action: "create" | "list" | "cancel"`) with `delay_seconds` (5..86400), `interval_seconds` (15..86400), or 5-field `cron` to autonomously wake `@coordinator` (default) or a named worker later for periodic checks, follow-ups, or spawning/waking workers.',
              'Dual-channel communication:',
              '- Direct assistant reply (User channel): Displayed directly to the user in the main conversation. On launch, concisely summarize your plan (what you handle directly and any team/tasks you dispatched); on completion, present the final deliverables, verified file paths/evidence, and acceptance results directly to the user.',
              '- Swarm Board (`swarm_post` / `swarm_spawn`, Team channel): Strictly for agent-to-agent coordination (task briefs, review feedback, blockers, and `[done]` team closure). Do not duplicate long user summaries onto the Board.',
              'When delegating to a user-authorized cross-vendor agent listed in <swarm_authorized_slots>, call `swarm_spawn` with its exact `authorized_slot_id` (and a clear `brief` + unique `idempotency_key`; do not override locked model/reasoning_effort).',
              'When user messages include attachments (artifact_ids on board posts), you can materialize them into the workspace with `artifacts_save` or inspect bytes via `artifacts_read`, and forward relevant artifact_ids to workers via swarm_spawn(artifact_ids=[...]) or swarm_post(artifact_ids=[...]) so they can also inspect or save the images or files.',
              'Use `swarm_overview_update` to track workstreams. If the user cancels or skips a worker task (or a worker hits quota/rate limits and is no longer needed), immediately call `swarm_cancel_turn` (or `swarm_kill`) on that worker to stop its active/queued turn and clear any failure alert, and mark its workstream `cancelled` via `swarm_overview_update`. Once all workstreams are `verified`, `landed`, or `cancelled` and you have delivered your final report to the user, the Swarm automatically enters quiet standby awaiting the user.',
              '</swarm_protocol>',
            ].join('\n')
          : (() => {
              const spawner = member.spawned_by ?? SWARM_COORDINATOR_NAME;
              return [
                `<swarm_protocol role="worker" name="${member.name}" depth="${member.depth}" spawned_by="${spawner}" workspace="${member.workspace_mode}" swarm_id="${swarm.id}">`,
                `You are @${member.name} in this Crossnode Swarm. Use Crossnode MCP tools for project work; do NOT invoke native subagent/workflow/swarm tools.`,
                `When you complete your task or hit a blocker, call \`swarm_post\` (kind="result" or "blocker", mentions=["${spawner}"]) with concise evidence so @${spawner} is woken to inspect and accept your work.`,
                ...(member.depth === 1
                  ? [
                      `For autonomous delayed/periodic wake-ups or reminders, use \`swarm_schedule\` (\`action: "create" | "list" | "cancel"\`, targeting yourself or @${SWARM_COORDINATOR_NAME}).`,
                    ]
                  : []),
                `A sender="host_system" post that mentions you but not @${SWARM_COORDINATOR_NAME} is the owner talking to you directly. Answer it on the board with \`swarm_post\` (reply_to_seq=<that seq>, mentions=[]; kind="status_update" for discussion, "result" for delivered work) so @${SWARM_COORDINATOR_NAME} is not woken just to relay. Mention @${spawner} only for a blocker, a finished deliverable of an assigned task, or when the owner's request changes your assigned files or scope.`,
                '</swarm_protocol>',
              ].join('\n');
            })();
      const promptParts: string[] = [];
      if (!resumeFrom || resumedFromHostParent) {
        promptParts.push(protocolBlock);
      }
      if (transfer?.prefix_xml) {
        promptParts.push(transfer.prefix_xml);
      }
      if (member.depth === 0) {
        const slotsXml = formatAuthorizedSlotsXml(
          this.store.listAuthorizedSlots(swarmId),
          swarm.epoch,
        );
        if (slotsXml) promptParts.push(slotsXml);
      }
      promptParts.push(envelope.xml);
      if (watchdogNudge !== null) {
        promptParts.push(
          `<host_watchdog_nudge trust="host_attested">\n${watchdogNudge}\n</host_watchdog_nudge>`,
        );
      }
      if (handoff) promptParts.unshift(handoff);
      const fullPrompt = promptParts.join('\n\n');

      // A failed launch must leave the one-shot handoff available to the next turn.
      const consumeTransfer = () => {
        if (transfer && this.pendingTransfer.get(key) === transfer) this.pendingTransfer.delete(key);
      };

      const now = new Date().toISOString();
      this.sessionToConversation.set(sessionId, member.conversation_id);
      this.activeSessionToMember.set(sessionId, { swarmId, memberName });
      this.db
        .prepare(
          `INSERT INTO swarm_member_sessions(
             session_id, swarm_id, member_id, member_name, conversation_id, grant_id,
             status, board_seq_at_settle, created_at, updated_at
           ) VALUES(?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?)`,
        )
        .run(
          sessionId,
          swarmId,
          member.member_id,
          member.name,
          member.conversation_id,
          grantId,
          now,
          now,
        );

      this.turnPostCount.set(key, 0);
      this.memberActivityMs.set(key, this.nowMs());
      this.store.advanceDeliveredSeq(swarmId, memberName, envelope.to_seq);
      this.updateMemberStateAndEmit(
        swarmId,
        memberName,
        {
          member_state: 'working',
          runtime_state: 'active',
          active_session_id: sessionId,
          active_grant_id: grantId,
          last_error: null,
        },
        swarm.project_id,
      );

      // Project @coordinator turns into the host main conversation BEFORE Sessions.create
      // so Conversations.observe captures every event from session.accepted onward.
      let suppressMainTurn = false;
      if (member.role === 'coordinator') {
        const pendingText = this.pendingMainTurnText.get(swarmId);
        const pendingTitleHint = this.pendingMainTurnTitleHint.get(swarmId);
        const consumedPendingAttachments = this.pendingMainTurnAttachments.get(swarmId);
        const consumedPendingSlots = this.pendingMainTurnSlots.get(swarmId);
        if (pendingText !== undefined) {
          this.pendingMainTurnText.delete(swarmId);
          this.pendingMainTurnTitleHint.delete(swarmId);
        }
        if (consumedPendingAttachments !== undefined) {
          this.pendingMainTurnAttachments.delete(swarmId);
        }
        if (consumedPendingSlots !== undefined) {
          this.pendingMainTurnSlots.delete(swarmId);
        }
        suppressMainTurn = !handoff &&
          watchdogNudge !== null &&
          pendingText === undefined &&
          !(consumedPendingAttachments && consumedPendingAttachments.length > 0) &&
          member.pending_wake_seq <= member.delivered_seq;
        if (!suppressMainTurn && this.ports.attachCoordinatorMainTurn) {
          const isUserDispatch =
            pendingText !== undefined ||
            (consumedPendingAttachments !== undefined && consumedPendingAttachments.length > 0);
          attachedSwarmMeta = isUserDispatch
            ? {
                swarm_id: swarm.id,
                role: 'coordinator',
                phase: 'dispatch',
                ...(consumedPendingSlots?.length
                  ? { authorized_slots: consumedPendingSlots }
                  : {}),
              }
            : {
                swarm_id: swarm.id,
                role: 'coordinator',
                phase: 'report',
                is_followup_report: true,
              };
          if (isUserDispatch && this.ports.recoverHostConversationIfInterrupted) {
            await this.ports.recoverHostConversationIfInterrupted(swarm.host_conversation_id);
          }
          this.ports.attachCoordinatorMainTurn({
            conversationId: swarm.host_conversation_id,
            sessionId,
            grantId,
            userText: isUserDispatch ? (pendingText ?? '') : '',
            swarm: attachedSwarmMeta,
            ...(pendingTitleHint ? { titleHint: pendingTitleHint } : {}),
            ...(consumedPendingAttachments?.length
              ? { attachments: consumedPendingAttachments }
              : {}),
            ...(resumeFrom ? { resumeFrom } : {}),
            ...(hostContextReset && !resumeFrom ? { contextReset: true } : {}),
          });
          attachedMainTurn = true;
          this.mainAttachedSessions.add(sessionId);
        }
      }

      const turnAttachments = turnArtifactIds.map((artifact_id) => ({ artifact_id }));
      const updatedMember = this.store.getMember(swarmId, memberName);
      if (updatedMember.provider === 'dsh' && this.ports.refreshDshConfiguration) {
        // Owner turns refresh data-only DSH pins before every launch; without the same step a
        // routine pin update fails every Swarm DSH turn with NATIVE_CONFIG_CHANGED. A real
        // connection-binding change still throws and fails this turn visibly.
        await this.ports.refreshDshConfiguration(updatedMember.agent_profile_id);
      }
      if (resumeFrom) {
        this.resumedSessions.add(sessionId);
      }
      const enableInterleavedCommentary =
        updatedMember.role === 'coordinator' &&
        updatedMember.permission !== 'read_only' &&
        !suppressMainTurn &&
        (this.ports.progressCommentary?.() ?? true);
      let settlement: SwarmTurnSettlement | void;
      if (this.ports.dispatchTurn) {
        settlement = await this.ports.dispatchTurn({
          swarm: this.store.getSwarm(swarmId),
          member: updatedMember,
          session_id: sessionId,
          grant_id: grantId,
          prompt: withInterleavedCommentary(fullPrompt, enableInterleavedCommentary),
          ...(turnAttachments.length > 0 ? { attachments: turnAttachments } : {}),
          swarm_controls: swarmControls,
          scheduling_priority: schedulingPriority,
          wake_origin_member: wakeOrigin,
          ...(resumeFrom ? { resume_from: resumeFrom } : {}),
          ...(forkFrom ? { fork_from: forkFrom } : {}),
        });
      } else {
        const profile = this.ports.profiles.get(updatedMember.agent_profile_id);
        const buildCreateInput = (withResume: string | undefined) => ({
          id: sessionId,
          project_id: swarm.project_id,
          grant_id: grantId!,
          agent_profile_id: profile.id,
          expected_profile_revision: profile.revision,
          prompt: withInterleavedCommentary(
            withResume || !resumedFromFailedMember
              ? fullPrompt
              : `${protocolBlock}\n\n${fullPrompt}`,
            enableInterleavedCommentary,
          ),
          ...(turnAttachments.length > 0 ? { attachments: turnAttachments } : {}),
          runtime_options: {
            ...(hostConvCtx?.auto_compact ? { auto_compact: hostConvCtx.auto_compact } : {}),
            ...(updatedMember.model ? { model: updatedMember.model } : {}),
            ...(updatedMember.provider === 'dsh' && updatedMember.model_provider
              ? { model_provider: updatedMember.model_provider }
              : {}),
            ...(updatedMember.reasoning_effort
              ? { reasoning_effort: updatedMember.reasoning_effort }
              : {}),
          },
          timeout_ms: null,
          idle_warning_ms: 900_000,
          ...(withResume ? { resume_from: withResume } : {}),
          ...(forkFrom ? { fork_from: forkFrom } : {}),
          ...(hostConvCtx?.extension_ids !== undefined
            ? { extension_ids: hostConvCtx.extension_ids }
            : {}),
          ...(hostConvCtx?.disabled_extension_ids !== undefined
            ? { disabled_extension_ids: hostConvCtx.disabled_extension_ids }
            : {}),
          ...(nativeControls ? { native_controls: nativeControls } : {}),
          swarm_controls: swarmControls,
          scheduling_priority: schedulingPriority,
          swarm_id: swarm.id,
          swarm_max_active_workers: swarm.max_active_workers,
          idempotency_key: 'swarm_turn_' + sessionId,
        });
        let effectivePrompt = buildCreateInput(resumeFrom).prompt;
        try {
          this.ports.sessions.create(buildCreateInput(resumeFrom), host);
        } catch (createErr) {
          const errCode = publicError(createErr).code;
          let sessionAlreadyRegistered = false;
          try {
            sessionAlreadyRegistered = Boolean(
              this.db.prepare('SELECT 1 FROM agent_sessions WHERE id = ?').get(sessionId),
            );
          } catch {
            sessionAlreadyRegistered = false;
          }
          const canFallbackFromResume =
            (resumedFromHostParent || resumedFromFailedMember) &&
            Boolean(resumeFrom) &&
            (NON_RESUMABLE_ERRORS.has(errCode) ||
              (resumedFromFailedMember && errCode === 'NOT_FOUND')) &&
            !sessionAlreadyRegistered;
          if (!canFallbackFromResume) throw createErr;
          resumeFrom = undefined;
          this.resumedSessions.delete(sessionId);
          if (resumedFromFailedMember) {
            this.store.updateMemberState(swarmId, memberName, { native_session_id: null });
          }
          if (attachedMainTurn && attachedSwarmMeta) {
            try {
              // The coordinator now starts fresh: the host context chain is broken at this turn.
              this.db
                .prepare(
                  `UPDATE conversation_turns
                      SET context_json = ?,
                          context_reset = CASE WHEN parent_session_id IS NULL THEN context_reset ELSE 1 END
                    WHERE id = ?`,
                )
                .run(JSON.stringify({ swarm: attachedSwarmMeta }), sessionId);
            } catch {
              /* Non-fatal metadata update. */
            }
          }
          const fallbackInput = buildCreateInput(undefined);
          effectivePrompt = fallbackInput.prompt;
          this.ports.sessions.create(fallbackInput, host);
        }
        consumeTransfer();
        this.recordSwarmTurnInputEvent({
          sessionId,
          swarmId,
          member: updatedMember,
          promptText: effectivePrompt,
          boardFromSeq: envelope.from_seq,
          boardToSeq: envelope.to_seq,
        });
        this.watchRealSessionCompletion(
          swarmId,
          memberName,
          sessionId,
          grantId,
          wakeOrigin,
          updatedMember.checkout_id,
        );
        return;
      }

      consumeTransfer();
      if (settlement) {
        await this.settleTurn(swarmId, memberName, sessionId, grantId, wakeOrigin, settlement);
      }
    } catch (error) {
      this.authorizedForks.delete(sessionId);
      this.activeSessionToMember.delete(sessionId);
      this.resumedSessions.delete(sessionId);
      const errObj = publicError(error);
      if (attachedMainTurn) {
        let sessionRegistered = false;
        try {
          sessionRegistered = Boolean(
            this.db.prepare('SELECT 1 FROM agent_sessions WHERE id = ?').get(sessionId),
          );
        } catch {
          sessionRegistered = false;
        }
        if (!sessionRegistered) {
          this.mainAttachedSessions.delete(sessionId);
          try {
            this.ports.failCoordinatorMainTurn?.(sessionId, {
              code: errObj.code,
              message: errObj.message,
            });
          } catch {
            /* Cleanup failure must not mask primary dispatch error. */
          }
        }
      }
      if (grantId) {
        try {
          this.ports.host(swarm.project_id).store.revoke(grantId);
        } catch {}
      }
      try {
        this.db
          .prepare(
            `UPDATE swarm_member_sessions
             SET status = 'failed', updated_at = ?
             WHERE session_id = ? AND status = 'active'`,
          )
          .run(new Date().toISOString(), sessionId);
      } catch {
        /* Non-fatal if session row was not inserted yet. */
      }
      try {
        const current = this.store.getMember(swarmId, memberName);
        if (current.pending_wake_seq <= current.delivered_seq && current.delivered_seq > current.acked_seq) {
          this.store.updateMemberState(swarmId, memberName, {
            delivered_seq: Math.max(0, current.acked_seq),
          });
        }
      } catch {
        /* Non-fatal if member disappeared. */
      }
      const quotaHit = isQuotaOrRateLimitError(errObj);
      const busyRetryDelayMs = this.nextTransientBusyRetryDelayMs(swarmId, key, errObj);
      if (quotaHit.matched) {
        const cd = this.quotaTracker.recordCooldown(quotaBucket, {
          retryAfterMs: quotaHit.retry_after_ms,
          reason: errObj.message,
        });
        this.updateMemberStateAndEmit(
          swarmId,
          memberName,
          {
            member_state: 'queued',
            runtime_state: 'cold',
            active_session_id: null,
            active_grant_id: null,
            last_error: errObj,
          },
          swarm.project_id,
        );
        this.emit('swarm.quota.cooldown', {
          swarm_id: swarmId,
          project_id: swarm.project_id,
          member_name: memberName,
          bucket_key: quotaBucket,
          cooldown_ms: cd.cooldown_ms,
          consecutive_hits: cd.consecutive_hits,
        });
        if (this.hasPendingModelSwitch(swarmId, memberName)) {
          await this.applyPendingModelSwitchIfAny(swarmId, memberName);
        }
        this.scheduleWake(swarmId, memberName, wakeOrigin, cd.cooldown_ms);
      } else if (busyRetryDelayMs !== null) {
        this.updateMemberStateAndEmit(
          swarmId,
          memberName,
          {
            member_state: 'queued',
            runtime_state: 'cold',
            active_session_id: null,
            active_grant_id: null,
            last_error: errObj,
          },
          swarm.project_id,
        );
        if (this.hasPendingModelSwitch(swarmId, memberName)) {
          await this.applyPendingModelSwitchIfAny(swarmId, memberName);
        }
        this.clearWakeTimer(swarmId, memberName);
        this.scheduleWake(swarmId, memberName, wakeOrigin, busyRetryDelayMs);
      } else {
        this.updateMemberStateAndEmit(
          swarmId,
          memberName,
          {
            member_state: 'failed',
            runtime_state: 'cold',
            active_session_id: null,
            active_grant_id: null,
            last_error: errObj,
          },
          swarm.project_id,
        );
        if (this.hasPendingModelSwitch(swarmId, memberName)) {
          await this.applyPendingModelSwitchIfAny(swarmId, memberName);
        }
      }
    } finally {
      this.inFlightTurns.delete(key);
    }
  }

  /** Observes a real `Sessions.live` turn until `done` resolves and settles cleanly into `settleTurn`. */
  private watchRealSessionCompletion(
    swarmId: string,
    memberName: string,
    sessionId: string,
    grantId: string,
    wakeOrigin: string | null,
    checkoutId: string,
  ): void {
    const donePromise = this.ports.sessions.live?.get(sessionId)?.done;
    if (!donePromise) return;
    void donePromise.then(async () => {
      if (this.closed) return;
      try {
        const session = this.ports.sessions.get(sessionId);
        const rawStatus = String(session.status ?? 'unknown');
        const outcome: SwarmTurnSettlement['outcome'] =
          rawStatus === 'succeeded'
            ? 'succeeded'
            : rawStatus === 'failed'
              ? 'failed'
              : rawStatus === 'cancelled'
                ? 'cancelled'
                : 'unknown';
        const finalText = this.extractSessionAssistantText(sessionId, outcome);
        const evidencePort = this.createEvidencePort(this.store.getSwarm(swarmId).project_id);
        const hostSignals = extractTurnEvidenceSignals(evidencePort, grantId);
        const nativeEvidence = this.observedNativeExternalTool(sessionId);
        const ws = await this.getWorkspaceSnapshot(
          this.store.getSwarm(swarmId).project_id,
          checkoutId,
        );
        const sessionResult = session.result as {
          error?: { code?: string; message?: string; subcode?: unknown };
          stop_reason?: unknown;
          stderr?: unknown;
        } | null;
        const sessionError = sessionResult?.error;
        let settlementError: SwarmTurnSettlement['error'] =
          sessionError && typeof sessionError.message === 'string' && sessionError.message.trim()
            ? { code: String(sessionError.code ?? 'RUNTIME_FAILED'), message: sessionError.message,
                ...(sessionError.code === 'NATIVE_PROVIDER_FAILED' ? dshFailureCause(sessionError.subcode) : {}) }
            : null;
        if (outcome === 'failed' && !settlementError) {
          const stopReason = sessionResult?.stop_reason;
          const stderr = sessionResult?.stderr;
          if (stopReason === 'timeout') {
            settlementError = {
              code: 'SESSION_TIMEOUT',
              message: 'Turn timed out before completing.',
            };
          } else if (typeof stopReason === 'string' && stopReason.trim()) {
            settlementError = {
              code: 'RUNTIME_FAILED',
              message: `Turn failed (${stopReason.trim()}).`,
            };
          } else if (typeof stderr === 'string' && stderr.trim()) {
            settlementError = {
              code: 'RUNTIME_FAILED',
              message: stderr.trim().slice(-400),
            };
          }
        }
        await this.settleTurn(swarmId, memberName, sessionId, grantId, wakeOrigin, {
          outcome,
          final_assistant_text: finalText,
          had_external_evidence: hostSignals.had_external_evidence || nativeEvidence,
          tree_hash: ws.tree_oid,
          fail_cmd_signature: hostSignals.fail_cmd_signature,
          native_session_id:
            typeof session.native_session_id === 'string' ? session.native_session_id : null,
          error: settlementError,
        });
      } catch (error) {
        await this.settleTurn(swarmId, memberName, sessionId, grantId, wakeOrigin, {
          outcome: 'unknown',
          error: publicError(error),
        });
      }
    });
  }

  private readSessionAssistantOutput(
    sessionId: string,
    status: string,
  ): { output: AssistantOutput; seq: number } | null {
    if (!this.assistantOutputs) return null;
    try {
      const normalizedStatus = status === 'active' ? 'running' : status;
      let output = this.assistantOutputs.read(sessionId, normalizedStatus, '', false);
      let guard = 0;
      while (output.rebuilding && guard < 16) {
        output = this.assistantOutputs.read(sessionId, normalizedStatus, '', false);
        guard += 1;
      }
      return { output, seq: this.assistantOutputs.cursor(sessionId) };
    } catch {
      return null;
    }
  }

  private formatMemberSessionText(output: AssistantOutput | null): string {
    if (!output) return '';
    return output.messages
      .map((m) => m.text.trim())
      .filter((t) => t.length > 0)
      .join('\n\n');
  }

  private extractSessionAssistantText(sessionId: string, status: string): string {
    const projected = this.readSessionAssistantOutput(sessionId, status);
    if (!projected) return '';
    const { output } = projected;
    if (output.final_message_id) {
      const finalMsg = output.messages.find((m) => m.id === output.final_message_id);
      if (finalMsg?.text) return finalMsg.text;
    }
    const answers = output.messages.filter((m) => m.channel === 'answer' && m.text.trim());
    if (answers.length > 0) return answers.map((m) => m.text).join('\n\n');
    return this.formatMemberSessionText(output);
  }

  private observedNativeExternalTool(sessionId: string): boolean {
    try {
      const rows = this.db
        .prepare(
          `SELECT payload_json FROM session_events
           WHERE session_id = ? AND kind IN ('native', 'native.event', 'tool.call', 'assistant.tool_use')
           LIMIT 256`,
        )
        .all(sessionId) as Array<{ payload_json?: unknown }>;
      for (const row of rows) {
        if (typeof row.payload_json !== 'string') continue;
        const text = row.payload_json;
        if (
          text.includes('"tool_use"') ||
          text.includes('"tool/call"') ||
          text.includes('"item/tool/call"') ||
          text.includes('"tool_call"')
        ) {
          if (!text.includes('mcp_crossnode_swarm_') && !text.includes('"swarm_')) {
            return true;
          }
        }
      }
    } catch {
      /* session_events table may not exist in minimal unit-test DBs. */
    }
    return false;
  }

  /** Settle a completed Swarm member turn, revoke per-turn grant, run guards & coalesce follow-up wakes. */
  async settleTurn(
    swarmId: string,
    memberName: string,
    sessionId: string,
    grantId: string,
    wakeOrigin: string | null,
    settlement: SwarmTurnSettlement,
  ): Promise<void> {
    const key = this.memberKey(swarmId, memberName);
    this.authorizedForks.delete(sessionId);
    this.activeSessionToMember.delete(sessionId);
    const wasResumed = this.resumedSessions.delete(sessionId);
    const wasAttachedToMain = this.mainAttachedSessions.delete(sessionId);
    const swarm = this.store.getSwarm(swarmId);
    const member = this.store.getMember(swarmId, memberName);
    if (member.active_grant_id !== grantId) {
      try {
        this.ports.host(swarm.project_id).store.revoke(grantId);
      } catch {}
      return;
    }

    // Decouple grant lifetime from resident process lifetime: revoke immediately on turn end.
    try {
      this.ports.host(swarm.project_id).store.revoke(grantId);
    } catch {}

    if (settlement.final_assistant_text) settlement = { ...settlement,
      final_assistant_text: extractNextStepsFromText(settlement.final_assistant_text).text };
    const postsThisTurn = this.turnPostCount.get(key) ?? 0;
    this.turnPostCount.delete(key);

    const now = new Date().toISOString();
    try {
      this.db
        .prepare(
          `UPDATE swarm_member_sessions
           SET status = ?, board_seq_at_settle = ?, updated_at = ?
           WHERE session_id = ?`,
        )
        .run(
          settlement.outcome,
          settlement.outcome === 'succeeded' ? member.delivered_seq : null,
          now,
          sessionId,
        );
    } catch {
      /* Non-fatal if session row was not recorded (direct settleTurn unit test). */
    }

    const outcome = this.router.recordTurnOutcome(swarmId, memberName, {
      had_external_evidence: settlement.had_external_evidence ?? false,
      tree_hash: settlement.tree_hash ?? null,
      fail_cmd_signature: settlement.fail_cmd_signature ?? null,
      peer_name: wakeOrigin,
    });
    if (outcome.oscillation_detected && memberName !== SWARM_COORDINATOR_NAME) {
      this.scheduleWake(swarmId, SWARM_COORDINATOR_NAME, null, 0);
    }

    if (member.member_state === 'killed') return;

    if (settlement.outcome === 'unknown') {
      this.updateMemberStateAndEmit(swarmId, memberName, {
        member_state: 'unknown',
        runtime_state: 'cold',
        active_session_id: null,
        active_grant_id: null,
        last_error: settlement.error ?? {
          code: 'STATE_UNKNOWN',
          message: 'Turn ended with unconfirmed outcome.',
        },
      });
      return;
    }
    if (settlement.outcome === 'failed') {
      this.memberActivityMs.set(key, this.nowMs());
      const errObj = settlement.error ?? { code: 'RUNTIME_FAILED', message: 'Turn failed.' };
      const preservedNativeSessionId =
        typeof settlement.native_session_id === 'string' &&
        settlement.native_session_id.trim() &&
        !NON_RESUMABLE_ERRORS.has(errObj.code)
          ? settlement.native_session_id
          : undefined;
      const quotaHit = isQuotaOrRateLimitError(errObj);
      if (quotaHit.matched) {
        const bucket = this.quotaBucketForMember(member);
        const cd = this.quotaTracker.recordCooldown(bucket, {
          retryAfterMs: quotaHit.retry_after_ms,
          reason: errObj.message,
        });
        // Preserve pending wake cursor so the member retries after cooldown without losing unread messages.
        const current = this.store.getMember(swarmId, memberName);
        if (current.pending_wake_seq <= current.delivered_seq) {
          this.store.updateMemberState(swarmId, memberName, {
            delivered_seq: Math.max(0, current.acked_seq),
          });
        }
        const projectId = this.store.getSwarm(swarmId).project_id;
        this.updateMemberStateAndEmit(
          swarmId,
          memberName,
          {
            member_state: 'queued',
            runtime_state: 'cold',
            active_session_id: null,
            active_grant_id: null,
            last_error: errObj,
            ...(preservedNativeSessionId ? { native_session_id: preservedNativeSessionId } : {}),
          },
          projectId,
        );
        this.emit('swarm.quota.cooldown', {
          swarm_id: swarmId,
          project_id: projectId,
          member_name: memberName,
          bucket_key: bucket,
          cooldown_ms: cd.cooldown_ms,
          consecutive_hits: cd.consecutive_hits,
        });
        if (this.hasPendingModelSwitch(swarmId, memberName)) {
          await this.applyPendingModelSwitchIfAny(swarmId, memberName);
        }
        this.scheduleWake(swarmId, memberName, wakeOrigin, cd.cooldown_ms);
        return;
      }

      const busyRetryDelayMs = this.nextTransientBusyRetryDelayMs(swarmId, key, errObj);
      if (busyRetryDelayMs !== null) {
        const current = this.store.getMember(swarmId, memberName);
        if (current.pending_wake_seq <= current.delivered_seq && current.delivered_seq > current.acked_seq) {
          this.store.updateMemberState(swarmId, memberName, {
            delivered_seq: Math.max(0, current.acked_seq),
          });
        }
        const projectId = this.store.getSwarm(swarmId).project_id;
        this.updateMemberStateAndEmit(
          swarmId,
          memberName,
          {
            member_state: 'queued',
            runtime_state: 'cold',
            active_session_id: null,
            active_grant_id: null,
            last_error: errObj,
            ...(preservedNativeSessionId ? { native_session_id: preservedNativeSessionId } : {}),
          },
          projectId,
        );
        if (this.hasPendingModelSwitch(swarmId, memberName)) {
          await this.applyPendingModelSwitchIfAny(swarmId, memberName);
        }
        this.clearWakeTimer(swarmId, memberName);
        this.scheduleWake(swarmId, memberName, wakeOrigin, busyRetryDelayMs);
        return;
      }
      const currentFailed = this.store.getMember(swarmId, memberName);
      const trackedOtherActive = [...this.activeSessionToMember.values()].some(
        (entry) => entry.swarmId === swarmId && entry.memberName === memberName,
      );
      const oldExecutionSettled =
        (currentFailed.active_session_id === null ||
          currentFailed.active_session_id === sessionId) &&
        !trackedOtherActive;
      const currentSwarm = this.store.getSwarm(swarmId);
      const canAttemptColdStartFallback =
        wasResumed &&
        UNRESUMABLE_NATIVE_SESSION_ERRORS.has(errObj.code) &&
        oldExecutionSettled &&
        !settlement.had_external_evidence &&
        postsThisTurn === 0 &&
        !this.coldFallbackAttempted.has(key) &&
        currentFailed.pending_wake_seq > currentFailed.acked_seq &&
        !this.closed &&
        currentSwarm.status === 'active' &&
        !this.store.snapshot(swarmId).budget.exhausted;

      if (canAttemptColdStartFallback) {
        const boardMsgs = this.store.readBoardMessages(swarmId, { limit: 100 }).messages;
        const origBrief =
          boardMsgs.find((m) => m.kind === 'brief' && m.mentions.includes(currentFailed.name))
            ?.body ??
          currentSwarm.goal ??
          'Continue assigned work.';
        const wsSnapshot = await this.getWorkspaceSnapshot(
          currentSwarm.project_id,
          currentFailed.checkout_id,
        );
        const postAwaitSwarm = this.store.getSwarm(swarmId);
        const postAwaitMember = this.store.getMember(swarmId, memberName);
        if (postAwaitMember.member_state === 'killed' || postAwaitMember.member_state === 'stopped') {
          return;
        }
        const postAwaitTrackedActive = [...this.activeSessionToMember.values()].some(
          (entry) => entry.swarmId === swarmId && entry.memberName === memberName,
        );
        const stillEligible =
          !this.closed &&
          postAwaitSwarm.status === 'active' &&
          !this.store.snapshot(swarmId).budget.exhausted &&
          postAwaitMember.member_state !== 'killing' &&
          (postAwaitMember.active_session_id === null ||
            postAwaitMember.active_session_id === sessionId) &&
          !postAwaitTrackedActive &&
          postAwaitMember.pending_wake_seq > postAwaitMember.acked_seq &&
          !this.coldFallbackAttempted.has(key);
        if (stillEligible) {
          this.coldFallbackAttempted.add(key);
          const rolledBackDeliveredSeq = Math.max(0, postAwaitMember.acked_seq);
          const selfHandoff = buildSelfHandoffPack({
            swarm_id: swarmId,
            title: postAwaitSwarm.title,
            goal: postAwaitSwarm.goal,
            overview: postAwaitSwarm.overview,
            member_name: postAwaitMember.name,
            member_role: postAwaitMember.role,
            member_permission: postAwaitMember.permission,
            member_workspace: postAwaitMember.workspace_mode,
            old_model: postAwaitMember.model,
            new_model: postAwaitMember.model,
            old_reasoning_effort: postAwaitMember.reasoning_effort,
            new_reasoning_effort: postAwaitMember.reasoning_effort,
            member_epoch: postAwaitMember.member_epoch,
            reason: `One-shot cold-start fallback after non-resumable native session error (${errObj.code}).`,
            original_brief: origBrief,
            workspace_state: wsSnapshot,
            board_messages: boardMsgs,
            delivered_seq: rolledBackDeliveredSeq,
            current_epoch: postAwaitSwarm.epoch,
          });
          this.pendingTransfer.set(key, {
            kind: 'self_handoff',
            prefix_xml: selfHandoff.text,
          });
          this.updateMemberStateAndEmit(
            swarmId,
            memberName,
            {
              ...(postAwaitMember.delivered_seq > postAwaitMember.acked_seq
                ? { delivered_seq: rolledBackDeliveredSeq }
                : {}),
              native_session_id: null,
              member_state: 'queued',
              runtime_state: 'cold',
              active_session_id: null,
              active_grant_id: null,
              last_error: errObj,
            },
            postAwaitSwarm.project_id,
          );
          if (this.hasPendingModelSwitch(swarmId, memberName)) {
            await this.applyPendingModelSwitchIfAny(swarmId, memberName);
          }
          this.scheduleWake(swarmId, memberName, wakeOrigin, 0);
          return;
        }
      }

      const latestFailed = this.store.getMember(swarmId, memberName);
      if (
        latestFailed.pending_wake_seq <= latestFailed.delivered_seq &&
        latestFailed.delivered_seq > latestFailed.acked_seq
      ) {
        this.store.updateMemberState(swarmId, memberName, {
          delivered_seq: Math.max(0, latestFailed.acked_seq),
        });
      }
      this.updateMemberStateAndEmit(swarmId, memberName, {
        member_state: 'failed',
        runtime_state: 'cold',
        active_session_id: null,
        active_grant_id: null,
        last_error: errObj,
        ...(preservedNativeSessionId ? { native_session_id: preservedNativeSessionId } : {}),
      });
      if (this.hasPendingModelSwitch(swarmId, memberName)) {
        await this.applyPendingModelSwitchIfAny(swarmId, memberName);
      }
      return;
    }
    if (settlement.outcome === 'cancelled') {
      const preservedNativeSessionId =
        typeof settlement.native_session_id === 'string' && settlement.native_session_id.trim()
          ? settlement.native_session_id
          : undefined;
      this.updateMemberStateAndEmit(swarmId, memberName, {
        member_state: 'stopped',
        runtime_state: 'cold',
        active_session_id: null,
        active_grant_id: null,
        ...(preservedNativeSessionId ? { native_session_id: preservedNativeSessionId } : {}),
      });
      if (this.hasPendingModelSwitch(swarmId, memberName)) {
        await this.applyPendingModelSwitchIfAny(swarmId, memberName);
      }
      return;
    }

    // Guard against native CLI executor errors reported as a completed turn with warning text
    // (e.g. Antigravity "⚠ agent executor error: building toolbox: ...").
    const trimmedAssistantText = (settlement.final_assistant_text ?? '').trim();
    if (
      postsThisTurn === 0 &&
      /agent executor error:/i.test(trimmedAssistantText)
    ) {
      const currentFailed = this.store.getMember(swarmId, memberName);
      if (
        currentFailed.pending_wake_seq <= currentFailed.delivered_seq &&
        currentFailed.delivered_seq > currentFailed.acked_seq
      ) {
        this.store.updateMemberState(swarmId, memberName, {
          delivered_seq: Math.max(0, currentFailed.acked_seq),
        });
      }
      this.updateMemberStateAndEmit(
        swarmId,
        memberName,
        {
          member_state: 'failed',
          runtime_state: 'cold',
          active_session_id: null,
          active_grant_id: null,
          last_error: {
            code: 'AGENT_EXECUTOR_ERROR',
            message: trimmedAssistantText.slice(0, 1000),
          },
        },
        swarm.project_id,
      );
      if (this.hasPendingModelSwitch(swarmId, memberName)) {
        await this.applyPendingModelSwitchIfAny(swarmId, memberName);
      }
      return;
    }

    // Succeeded: clear any quota backoff, busy retry counter, and one-shot cold-fallback guard.
    this.memberActivityMs.set(key, this.nowMs());
    this.coldFallbackAttempted.delete(key);
    this.busyRetryCount.delete(key);
    this.quotaTracker.clearCooldown(this.quotaBucketForMember(member));

    // Succeeded: check silent-turn fallback for woken Workers (Phase 2 Q1 Option A).
    if (member.role === 'worker' && postsThisTurn === 0) {
      const fallback = this.router.handleSilentTurnEnd(
        swarmId,
        memberName,
        settlement.final_assistant_text ?? '',
        wakeOrigin,
        'silent_fallback_' + sessionId,
      );
      if (!fallback.replayed) {
        this.emit('swarm.board.posted', {
          swarm_id: swarmId,
          project_id: swarm.project_id,
          seq: fallback.message.seq,
          sender: null,
          kind: 'system_fallback',
          priority: 'normal',
          epoch: fallback.message.epoch,
        });
        for (const receipt of fallback.receipts) {
          if (receipt.status === 'deferred_working') {
            this.deferredUncountedWakes.add(this.memberKey(swarmId, receipt.target_name));
          }
        }
      }
      for (const planned of fallback.wakes) {
        this.scheduleWake(swarmId, planned.member_name, memberName, 0);
      }
    } else if (
      member.role === 'coordinator' &&
      !wasAttachedToMain &&
      postsThisTurn === 0 &&
      trimmedAssistantText.length > 0
    ) {
      // Mirror silent Coordinator text to the Swarm board ONLY when not already projected into main chat.
      const routed = this.router.routePost(swarmId, memberName, {
        idempotency_key: 'coord_silent_' + sessionId,
        kind: 'status_update',
        priority: 'normal',
        body: trimmedAssistantText.slice(0, 16_000),
        mentions: [],
        artifact_ids: [],
        evidence_op_ids: [],
      });
      if (!routed.replayed) {
        this.emit('swarm.board.posted', {
          swarm_id: swarmId,
          project_id: swarm.project_id,
          seq: routed.message.seq,
          sender: memberName,
          kind: 'status_update',
          priority: 'normal',
        });
      }
    }

    const latest = this.store.getMember(swarmId, memberName);
    this.store.advanceAckedSeq(swarmId, memberName, latest.delivered_seq);
    const hasUnreadWake = latest.pending_wake_seq > latest.delivered_seq;
    let nextMemberState: SwarmMemberRecord['member_state'] = hasUnreadWake ? 'queued' : 'waiting';
    if (member.role === 'coordinator' && !hasUnreadWake) {
      const freshSwarm = this.store.getSwarm(swarmId);
      const liveWorkers = this.store
        .listMembers(swarmId)
        .filter((m) => m.role === 'worker' && m.member_state !== 'killed');
      const hasBusyWorker = liveWorkers.some(
        (w) =>
          w.member_state === 'spawning' ||
          w.member_state === 'queued' ||
          w.member_state === 'working' ||
          w.runtime_state === 'reconnecting',
      );
      const hasTroubledWorker = liveWorkers.some(
        (w) => w.member_state === 'failed' || w.member_state === 'unknown',
      );
      const workstreams = freshSwarm.overview.workstreams;
      const allWorkstreamsTerminal =
        workstreams.length > 0
          ? workstreams.every(
              (ws) =>
                ws.status === 'verified' ||
                ws.status === 'landed' ||
                ws.status === 'cancelled' ||
                (ws.status as string) === 'completed',
            )
          : true;
      if (
        !hasBusyWorker &&
        !hasTroubledWorker &&
        allWorkstreamsTerminal &&
        (workstreams.length > 0 || trimmedAssistantText.length > 0 || postsThisTurn > 0)
      ) {
        nextMemberState = 'waiting_for_user';
      }
    }
    this.updateMemberStateAndEmit(swarmId, memberName, {
      member_state: nextMemberState,
      runtime_state: 'warm',
      active_session_id: null,
      active_grant_id: null,
      ...(settlement.native_session_id !== undefined
        ? { native_session_id: settlement.native_session_id }
        : {}),
    });

    if (this.hasPendingModelSwitch(swarmId, memberName)) {
      await this.applyPendingModelSwitchIfAny(swarmId, memberName);
    }

    if (hasUnreadWake) {
      this.scheduleWake(swarmId, memberName, null, 0);
    }
  }

  private collectMemberGrantIds(swarmId: string, member: SwarmMemberRecord): Set<string> {
    const ids = new Set<string>();
    if (member.active_grant_id) ids.add(member.active_grant_id);
    const host = this.ports.host(this.store.getSwarm(swarmId).project_id);
    for (const grant of host.config.grants) {
      if (grant.swarm?.swarm_id === swarmId && grant.swarm?.member_id === member.member_id) {
        ids.add(grant.id);
      }
    }
    try {
      const rows = this.db
        .prepare('SELECT grant_id FROM swarm_member_sessions WHERE swarm_id = ? AND member_id = ?')
        .all(swarmId, member.member_id) as Array<{ grant_id?: unknown }>;
      for (const row of rows) {
        if (typeof row.grant_id === 'string') ids.add(row.grant_id);
      }
    } catch {
      /* Ignore if closed. */
    }
    return ids;
  }

  private cancelActiveSessionQuietly(projectId: string, member: SwarmMemberRecord): boolean {
    if (member.active_grant_id) {
      try {
        this.ports.host(projectId).store.revoke(member.active_grant_id);
      } catch {}
    }
    if (!member.active_session_id) return false;
    this.activeSessionToMember.delete(member.active_session_id);
    try {
      this.ports.sessions.cancel(member.active_session_id);
      return true;
    } catch {
      return false;
    }
  }

  private clearWakeTimer(swarmId: string, memberName: string): void {
    const key = this.memberKey(swarmId, memberName);
    const timer = this.wakeTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.wakeTimers.delete(key);
    }
  }

  private computeSchedulingPriority(member: SwarmMemberRecord): ExecutionPriority {
    if (member.role === 'coordinator') return 'P1';
    if (member.workspace_mode === 'target_checkout') return 'P2';
    return 'P3';
  }

  private quotaBucketForMember(member: SwarmMemberRecord): string {
    let accountIdentity = this.ports.resolveAccountIdentity?.(member.agent_profile_id) ?? null;
    if (!accountIdentity) {
      try {
        const profile = this.ports.profiles.get(member.agent_profile_id) as {
          id: string;
          model_provider?: string;
          dsh?: { provider?: string; profile?: string };
        };
        accountIdentity = profile.dsh?.provider ?? profile.model_provider ?? profile.id;
      } catch {
        accountIdentity = member.agent_profile_id;
      }
    }
    return formatQuotaBucketKey(member.provider, accountIdentity, member.agent_profile_id);
  }

  /**
   * Refresh watchdog liveness for an active Swarm member session whenever live streaming
   * or tool activity is observed by the Coordinator.
   */
  recordSessionActivity(sessionId: string, atMs = this.nowMs()): void {
    if (this.closed) return;
    const entry = this.activeSessionToMember.get(sessionId);
    if (!entry) return;
    const key = this.memberKey(entry.swarmId, entry.memberName);
    const prev = this.memberActivityMs.get(key) ?? 0;
    if (atMs > prev) {
      this.memberActivityMs.set(key, atMs);
    }
  }

  /**
   * Batch D: Mirror durable remote SSH disconnect/reconnect into member `runtime_state`
   * without changing logical `member_state='working'` or triggering duplicate wakes.
   */
  handleDurableConnectionChanged(sessionId: string, connected: boolean): void {
    if (this.closed) return;
    try {
      const row = this.db
        .prepare('SELECT swarm_id, member_name FROM swarm_member_sessions WHERE session_id = ?')
        .get(sessionId) as { swarm_id?: unknown; member_name?: unknown } | undefined;
      if (typeof row?.swarm_id !== 'string' || typeof row.member_name !== 'string') return;
      const member = this.store.getMember(row.swarm_id, row.member_name);
      if (member.member_state !== 'working' || member.active_session_id !== sessionId) return;
      const nextRuntime = connected ? 'active' : 'reconnecting';
      if (member.runtime_state === nextRuntime) return;
      const swarm = this.store.getSwarm(row.swarm_id);
      this.updateMemberStateAndEmit(
        row.swarm_id,
        row.member_name,
        {
          runtime_state: nextRuntime,
        },
        swarm.project_id,
      );
      this.memberActivityMs.set(this.memberKey(row.swarm_id, row.member_name), this.nowMs());
      this.emit(connected ? 'swarm.member.reconnected' : 'swarm.member.reconnecting', {
        swarm_id: row.swarm_id,
        project_id: swarm.project_id,
        member_name: row.member_name,
        session_id: sessionId,
      });
    } catch {
      /* Ignore if swarm/member was removed or closed. */
    }
  }

  /**
   * Batch D: Warm-pool LRU eviction score for `ConversationRuntimes`.
   * Higher scores are kept warmer; active Swarm members outrank idle single chats (0),
   * and Helpers (`depth=2`) are cold-stored before Workers (`depth=1`) and Coordinator (`depth=0`).
   */
  warmPoolEvictionScore(conversationId: string): number {
    try {
      const row = this.db
        .prepare(
          `SELECT m.depth, m.member_state, s.status
           FROM swarm_members m
           JOIN swarms s ON s.id = m.swarm_id
           WHERE m.conversation_id = ?
           ORDER BY CASE WHEN s.status = 'active' THEN 0 ELSE 1 END, m.created_at DESC
           LIMIT 1`,
        )
        .get(conversationId) as
        | { depth?: unknown; member_state?: unknown; status?: unknown }
        | undefined;
      if (!row) return 0;
      if (row.status !== 'active') return -10;
      if (row.member_state === 'killed' || row.member_state === 'stopped' || row.member_state === 'failed') {
        return -20;
      }
      const depth = Number(row.depth ?? 1);
      if (depth <= 0) return 300;
      if (depth === 1) return 200;
      return 100;
    } catch {
      return 0;
    }
  }

  /**
   * Batch D: Option 2.A Dual-Proof Local Restart Auto-Reconciliation + Durable Lease Restoration.
   * Scans active/paused/needs_attention Swarms for `projectId` after Coordinator/Host restart:
   * - Live durable turns stay attached in `reconnecting` with checkout write lease preserved.
   * - Previously `waiting` warm members naturally downgrade to `stopped` (`cold`).
   * - Local non-durable in-flight members auto-reconcile to `stopped` ONLY when BOTH local OS
   *   process death AND zero unreconciled Host operations/busy checkout are proven; otherwise
   *   strictly remain fenced in `unknown` without blocking healthy slices on other worktrees.
   */
  async recoverProject(projectId: string): Promise<SwarmProjectRecoverySummary> {
    const summary: SwarmProjectRecoverySummary = {
      project_id: projectId,
      durable_reconnecting: [],
      auto_reconciled: [],
      fenced_unknown: [],
      downgraded_warm: [],
    };
    if (this.closed) return summary;

    let host: Host;
    try {
      host = this.ports.host(projectId);
    } catch {
      return summary;
    }

    const hasTable = (db: DatabaseSync, name: string): boolean => {
      try {
        return Boolean(
          db
            .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
            .get(name),
        );
      } catch {
        return false;
      }
    };
    const hasDurableTurnsTable = hasTable(this.db, 'session_durable_turns');
    const hasAgentSessionsTable = hasTable(this.db, 'agent_sessions');
    const hasHostOpsTable = hasTable(host.store.db, 'operations');

    const swarms = this.store
      .listSwarms(projectId)
      .filter((s) => s.status === 'active' || s.status === 'paused' || s.status === 'needs_attention');

    for (const swarm of swarms) {
      const members = this.store.listMembers(swarm.id);
      for (const member of members) {
        if (member.member_state === 'killed') continue;

        // 1. Previously warm waiting members fall back to cold stopped across process restart.
        if (member.member_state === 'waiting' && member.runtime_state === 'warm' && !member.active_session_id) {
          this.updateMemberStateAndEmit(
            swarm.id,
            member.name,
            {
              member_state: 'stopped',
              runtime_state: 'cold',
            },
            projectId,
          );
          summary.downgraded_warm.push({ swarm_id: swarm.id, member_name: member.name });
          continue;
        }

        // 2. Orphaned in-flight turns (`working` / `killing` or non-null active_session_id).
        if (
          member.member_state !== 'working' &&
          member.member_state !== 'killing' &&
          !member.active_session_id
        ) {
          continue;
        }

        const sessionId = member.active_session_id;
        const grantId = member.active_grant_id;

        let isDurableLive = false;
        if (sessionId && hasDurableTurnsTable) {
          const durableRow = this.db
            .prepare(
              "SELECT 1 FROM session_durable_turns WHERE session_id = ? AND state IN ('pending', 'cancel_requested')",
            )
            .get(sessionId);
          isDurableLive = Boolean(durableRow);
        }

        let sessionStatus: string | null = null;
        let runtimeDirectory: string | null = null;
        if (sessionId && hasAgentSessionsTable) {
          const sessRow = this.db
            .prepare('SELECT status, runtime_directory FROM agent_sessions WHERE id = ?')
            .get(sessionId) as { status?: unknown; runtime_directory?: unknown } | undefined;
          if (typeof sessRow?.status === 'string') sessionStatus = sessRow.status;
          if (typeof sessRow?.runtime_directory === 'string') {
            runtimeDirectory = sessRow.runtime_directory;
          }
        }

        // Proof 2: Inspect Host operations & checkout busy state for active_grant_id.
        const unreconciledOpIds: string[] = [];
        if (grantId && hasHostOpsTable) {
          const opRows = host.store.db
            .prepare(
              "SELECT id FROM operations WHERE grant_id = ? AND status IN ('accepted', 'running', 'unknown', 'partial')",
            )
            .all(grantId) as Array<{ id?: unknown }>;
          for (const opRow of opRows) {
            if (typeof opRow.id !== 'string') continue;
            const reconciled = host.store.reconciliation(opRow.id);
            if (!reconciled) {
              unreconciledOpIds.push(opRow.id);
            }
          }
        }
        const checkoutBusy =
          typeof host.isCheckoutBusy === 'function' ? host.isCheckoutBusy(member.checkout_id) : false;
        const runningCommands =
          typeof host.runningCommandsForCheckout === 'function'
            ? host.runningCommandsForCheckout(member.checkout_id)
            : 0;

        if (!isDurableLive && grantId) {
          try {
            host.store.revoke(grantId, 'session_lost');
          } catch {
            /* Grant may already be revoked or absent. */
          }
        }

        // Proof 1: Local OS process termination proof (only for non-durable local nodes).
        let localProcessProof: SwarmRestartLocalProcessProof | null = null;
        if (!isDurableLive && member.node_id === 'local') {
          if (this.ports.verifyLocalStopped && sessionId) {
            localProcessProof = await this.ports.verifyLocalStopped({
              session_id: sessionId,
              member,
              runtime_directory: runtimeDirectory,
            });
          } else if (runtimeDirectory) {
            const verified = await verifyLocalRuntimeStopped({
              node_id: 'local',
              provider: member.provider,
              runtime_directory: runtimeDirectory,
              ...(member.ephemeral_dsh_home ? { dsh_home: member.ephemeral_dsh_home } : {}),
            });
            localProcessProof = {
              checked: true,
              stopped: verified.stopped,
              evidence: verified.reason,
            };
          } else {
            localProcessProof = {
              checked: false,
              stopped: false,
              evidence: 'MISSING_RUNTIME_DIRECTORY',
            };
          }
        }

        const decision = evaluateRestartMemberRecovery({
          member_name: member.name,
          node_id: member.node_id,
          is_durable_live: isDurableLive,
          session_status: sessionStatus,
          local_process_proof: localProcessProof,
          host_ops_proof: {
            unreconciled_unknown_ops_count: unreconciledOpIds.length,
            unreconciled_op_ids: unreconciledOpIds,
            checkout_busy: checkoutBusy,
            running_commands: runningCommands,
          },
        });

        const nowIso = new Date(this.nowMs()).toISOString();
        if (decision.action === 'keep_durable_reconnecting' && sessionId) {
          this.updateMemberStateAndEmit(
            swarm.id,
            member.name,
            {
              runtime_state: 'reconnecting',
            },
            projectId,
          );
          if (this.ports.checkoutLeases && member.physical_checkout_key) {
            const existingLease = this.ports.checkoutLeases.byPhysicalKey(
              member.physical_checkout_key,
            );
            if (existingLease && existingLease.owner_id === sessionId) {
              this.ports.checkoutLeases.restoreRecovered({
                physical_checkout_key: existingLease.physical_checkout_key,
                project_id: existingLease.project_id,
                checkout_id: existingLease.checkout_id,
                checkout_generation: existingLease.checkout_generation,
                owner_kind: existingLease.owner_kind,
                owner_id: existingLease.owner_id,
                lease_epoch: existingLease.lease_epoch,
              });
            }
          }
          summary.durable_reconnecting.push({
            swarm_id: swarm.id,
            member_name: member.name,
            session_id: sessionId,
          });
          this.emit('swarm.recovery.durable_reconnecting', {
            swarm_id: swarm.id,
            project_id: projectId,
            member_name: member.name,
            session_id: sessionId,
          });
        } else if (decision.action === 'auto_reconcile_stopped') {
          if (sessionId) {
            this.db
              .prepare(
                "UPDATE swarm_member_sessions SET status = 'stopped', updated_at = ? WHERE session_id = ?",
              )
              .run(nowIso, sessionId);
          }
          this.updateMemberStateAndEmit(
            swarm.id,
            member.name,
            {
              member_state: 'stopped',
              runtime_state: 'cold',
              active_session_id: null,
              active_grant_id: null,
              last_error: {
                code: decision.reason,
                message: decision.summary,
                auto_reconciled: true,
              },
            },
            projectId,
          );
          if (this.ports.checkoutLeases && member.physical_checkout_key && sessionId) {
            this.ports.checkoutLeases.completeRelease(member.physical_checkout_key, sessionId, {
              grant_revoked: true,
              host_quiescent: true,
              worker_stopped_or_reconciled: true,
            });
            this.ports.scheduler?.wake();
          }
          summary.auto_reconciled.push({
            swarm_id: swarm.id,
            member_name: member.name,
            decision,
          });
          this.emit('swarm.recovery.auto_reconciled', {
            swarm_id: swarm.id,
            project_id: projectId,
            member_name: member.name,
            reason: decision.reason,
          });
        } else {
          if (sessionId) {
            this.db
              .prepare(
                "UPDATE swarm_member_sessions SET status = 'unknown', updated_at = ? WHERE session_id = ?",
              )
              .run(nowIso, sessionId);
          }
          this.updateMemberStateAndEmit(
            swarm.id,
            member.name,
            {
              member_state: 'unknown',
              runtime_state: 'cold',
              active_session_id: null,
              active_grant_id: null,
              last_error: {
                code: 'STATE_UNKNOWN',
                reason: decision.reason,
                message: decision.summary,
                unreconciled_op_ids: decision.unreconciled_op_ids,
              },
            },
            projectId,
          );
          summary.fenced_unknown.push({
            swarm_id: swarm.id,
            member_name: member.name,
            decision,
          });
          this.emit('swarm.recovery.fenced_unknown', {
            swarm_id: swarm.id,
            project_id: projectId,
            member_name: member.name,
            reason: decision.reason,
            unreconciled_op_ids: decision.unreconciled_op_ids,
          });
        }
      }
    }

    this.armNextScheduleTimer();
    return summary;
  }

  /**
   * Batch D: Start the 0-Token deterministic Host Watchdog loop (default 15s interval).
   */
  startWatchdog(intervalMs = this.ports.watchdogIntervalMs ?? SWARM_WATCHDOG_DEFAULT_INTERVAL_MS): void {
    if (this.closed || this.watchdogTimer) return;
    const ms = Math.max(50, Math.floor(intervalMs));
    this.watchdogTimer = setInterval(() => {
      if (this.closed) return;
      void this.runWatchdogTick().catch((error) => {
        this.emit('swarm.watchdog.error', { error: publicError(error) });
      });
    }, ms);
    this.watchdogTimer.unref();
    this.armNextScheduleTimer();
  }

  stopWatchdog(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.clearScheduleTimer();
  }

  private clearScheduleTimer(): void {
    if (this.scheduleTimer) {
      clearTimeout(this.scheduleTimer);
      this.scheduleTimer = null;
    }
  }

  /** Arm a single precise one-shot timer for the earliest active `swarm_schedules.next_run_at`. */
  private armNextScheduleTimer(minDelayMs = 0): void {
    this.clearScheduleTimer();
    if (this.closed) return;
    const nextMs = this.store.schedules.nextDueAtMs();
    if (nextMs === null) return;
    const rawDelay = nextMs - this.nowMs();
    const delayMs = Math.max(minDelayMs, Math.min(Math.max(0, rawDelay), 2_147_483_647));
    this.scheduleTimer = setTimeout(() => {
      this.scheduleTimer = null;
      if (this.closed) return;
      void this.runDueSchedules().catch((error) => {
        this.emit('swarm.watchdog.error', { error: publicError(error) });
      });
    }, delayMs);
    this.scheduleTimer.unref?.();
  }

  /**
   * Fire all active Swarm schedules due at `nowMs`, serialized to prevent concurrent double-fires.
   * Posts a host directive mentioning the target member, increments run_count / next_run_at,
   * wakes the target, and re-arms the precise next-due timer.
   */
  async runDueSchedules(nowMs = this.nowMs()): Promise<SwarmScheduleRecord[]> {
    if (this.closed) return [];
    if (this.scheduleTickPromise) {
      await this.scheduleTickPromise.catch(() => {});
      if (this.closed) return [];
    }
    const run = this.executeDueSchedules(nowMs);
    this.scheduleTickPromise = run;
    try {
      return await run;
    } finally {
      if (this.scheduleTickPromise === run) {
        this.scheduleTickPromise = null;
      }
    }
  }

  private async executeDueSchedules(nowMs: number): Promise<SwarmScheduleRecord[]> {
    const triggered: SwarmScheduleRecord[] = [];
    let skippedOverdue = false;
    try {
      for (const pausedSwarmId of this.store.schedules.pausedSwarmIds()) {
        try {
          const sw = this.store.getSwarm(pausedSwarmId);
          if (sw.status === 'active') {
            this.store.schedules.resumeSwarm(pausedSwarmId, nowMs);
          } else if (
            sw.status === 'completed' ||
            sw.status === 'cancelled' ||
            sw.status === 'shutdown'
          ) {
            this.store.schedules.deactivate(pausedSwarmId, 'swarm_closed', nowMs);
          }
        } catch {
          this.store.schedules.deactivate(pausedSwarmId, 'swarm_closed', nowMs);
        }
      }

      const dueSchedules = this.store.schedules.due(nowMs);
      for (const sched of dueSchedules) {
        if (this.closed) break;
        const current = this.store.schedules.get(sched.swarm_id, sched.id);
        if (current.status !== 'active' || current.run_count !== sched.run_count) continue;
        let swarm: SwarmRecord;
        try {
          swarm = this.store.getSwarm(sched.swarm_id);
        } catch {
          this.store.schedules.deactivate(sched.swarm_id, 'swarm_closed', nowMs);
          continue;
        }
        if (
          swarm.status === 'completed' ||
          swarm.status === 'cancelled' ||
          swarm.status === 'shutdown'
        ) {
          this.store.schedules.deactivate(swarm.id, 'swarm_closed', nowMs);
          continue;
        }
        if (swarm.status !== 'active') {
          this.store.schedules.pauseSwarm(swarm.id, nowMs);
          continue;
        }
        try {
          this.ports.host(swarm.project_id);
        } catch {
          skippedOverdue = true;
          continue;
        }
        let target: SwarmMemberRecord;
        try {
          target = this.store.getMember(swarm.id, sched.target_name);
        } catch {
          this.store.schedules.deactivate(swarm.id, 'member_killed', nowMs, sched.target_name);
          continue;
        }
        if (target.member_state === 'killed' || target.member_state === 'killing') {
          this.store.schedules.deactivate(swarm.id, 'member_killed', nowMs, target.name);
          continue;
        }
        if (target.member_state === 'unknown') {
          skippedOverdue = true;
          continue;
        }
        if (
          swarm.wake_limit_mode !== 'unlimited' &&
          swarm.epoch_wake_count >= swarm.epoch_wake_limit
        ) {
          this.store.setSwarmAttention(
            swarm.id,
            `Scheduled wake-up "${sched.name ?? sched.id}" paused: Swarm wake budget (${swarm.epoch_wake_limit}) exhausted.`,
          );
          this.emit('swarm.attention_required', {
            swarm_id: swarm.id,
            project_id: swarm.project_id,
            reason: 'BUDGET_EXHAUSTED',
          });
          continue;
        }

        const nextRunNumber = sched.run_count + 1;
        const label = sched.name ? ` "${sched.name}"` : '';
        const body = `[Scheduled task${label} (${sched.id}, run ${nextRunNumber}/${sched.max_runs}, created by @${sched.created_by})]\n${sched.prompt}`;
        const prevState = target.member_state;
        const fired = this.store.runInSavepoint('swarm_schedule_fire', () => {
          if (target.member_state === 'waiting_for_user') {
            this.store.updateMemberState(swarm.id, target.name, { member_state: 'queued' });
          }
          const routed = this.router.routePost(
            swarm.id,
            null,
            {
              idempotency_key: `sched_${sched.id}_run_${nextRunNumber}`,
              kind: 'directive',
              priority: 'urgent',
              body,
              mentions: [target.name],
              artifact_ids: [],
              evidence_op_ids: [],
            },
            { is_user_origin: false },
          );
          const updated = this.store.schedules.recordRun(sched.id, nowMs, routed.message.seq);
          if (!routed.replayed && swarm.wake_limit_mode !== 'unlimited') {
            this.store.incrementEpochWakeCount(swarm.id, 1);
          }
          return { routed, updated };
        });

        if (prevState === 'waiting_for_user') {
          const afterMember = this.store.getMember(swarm.id, target.name);
          this.emit('swarm.member.state_changed', {
            swarm_id: swarm.id,
            project_id: swarm.project_id,
            member_name: target.name,
            previous_member_state: prevState,
            member_state: afterMember.member_state,
            previous_runtime_state: target.runtime_state,
            runtime_state: afterMember.runtime_state,
            active_session_id: afterMember.active_session_id,
          });
        }

        if (!fired.routed.replayed) {
          this.emit('swarm.board.posted', {
            swarm_id: swarm.id,
            project_id: swarm.project_id,
            seq: fired.routed.message.seq,
            sender: null,
            kind: 'directive',
            priority: 'urgent',
            target_name: target.name,
            epoch: swarm.epoch,
          });
          this.emit('swarm.schedule.triggered', {
            swarm_id: swarm.id,
            project_id: swarm.project_id,
            schedule: fired.updated,
            board_seq: fired.routed.message.seq,
          });
          this.scheduleWake(swarm.id, target.name, null, 0);
          triggered.push(fired.updated);
        }
      }
    } finally {
      this.armNextScheduleTimer(skippedOverdue ? 5_000 : 10);
    }
    return triggered;
  }

  private memberProbes(swarm: SwarmRecord, members: SwarmMemberRecord[]) {
    let host: Host | null = null;
    try {
      host = this.ports.host(swarm.project_id);
    } catch {
      host = null;
    }

    return members.map((m): SwarmWatchdogMemberProbe => {
      const id = m.active_session_id;
      const live = id ? this.ports.sessions.live?.get(id) : undefined;
      const key = this.memberKey(swarm.id, m.name);
      const trackedMs = this.memberActivityMs.get(key) ?? 0;
      const updatedMs = Date.parse(m.updated_at) || 0;
      let sessionLastActivityMs = 0;
      if (m.active_session_id) {
        try {
          const row = this.db
            .prepare('SELECT last_activity_at FROM agent_sessions WHERE id = ?')
            .get(m.active_session_id) as { last_activity_at?: unknown } | undefined;
          if (typeof row?.last_activity_at === 'string') {
            sessionLastActivityMs = Date.parse(row.last_activity_at) || 0;
          }
        } catch {
          /* Table or column may be absent in minimal unit-test DBs. */
        }
      }
      const commands = m.active_grant_id ? host?.runningCommandActivity?.(m.active_grant_id) : undefined;
      const runningCommandsCount = commands?.count ?? 0;
      // A queued mention can touch the roster before the worker receives it.
      const progressMs = Math.max(trackedMs, sessionLastActivityMs, commands?.lastOutputMs ?? 0,
        live?.last_activity_at ? Date.parse(live.last_activity_at) || 0 : 0);
      const lastActivityMs = id && progressMs ? progressMs : Math.max(progressMs, updatedMs);
      let schedulerInfo: SwarmWatchdogSchedulerInfo | undefined;
      if (m.active_session_id && this.ports.scheduler) {
        const sched = this.ports.scheduler.session(m.active_session_id);
        if (sched) {
          schedulerInfo =
            sched.state === 'queued'
              ? {
                  state: 'queued',
                  reason: sched.reason,
                  constraint_source: sched.constraint_source,
                  blocked_by: sched.blocked_by,
                  queued_since_ms: Date.parse(sched.since) || lastActivityMs,
                }
              : {
                  state: 'admitted',
                  reason: sched.reason,
                };
        }
      }
      return {
        member: m,
        activity_phase: live?.activity?.phase ?? null,
        activity_source: live?.activity?.source ?? null,
        waiting_for: live?.waiting_for_approval || live?.waiting_for_input ? 'user'
          : runningCommandsCount ? 'command' : live?.active_tool ? 'tool' : null,
        local_process_alive: id ? live?.localProcessAlive?.() ??
          this.ports.sessions.conversationRuntimes?.localProcessAliveForSession?.(id) ?? null : null,
        last_activity_ms: lastActivityMs,
        running_commands_count: runningCommandsCount,
        ...(schedulerInfo ? { scheduler: schedulerInfo } : {}),
      };
    });
  }

  /**
   * Batch D: Execute one deterministic 0-Token Watchdog pass across all active Swarms.
   */
  async runWatchdogTick(nowMs = this.nowMs()): Promise<SwarmWatchdogTickResult[]> {
    if (this.closed) return [];
    await this.runDueSchedules(nowMs);
    if (this.closed) return [];
    const results: SwarmWatchdogTickResult[] = [];
    const activeSwarms = this.store.listSwarms().filter((s) => s.status === 'active');

    for (const swarm of activeSwarms) {
      const members = this.store.listMembers(swarm.id);
      const watchdogState = this.store.getWatchdogState(swarm.id);
      const latestBoard = this.store.readBoardMessages(swarm.id, { limit: 1 }).messages.at(-1);
      const lastBoardActivityMs = latestBoard ? Date.parse(latestBoard.created_at) || null : null;

      const probes = this.memberProbes(swarm, members);

      const hasActiveSchedules = this.store.schedules
        .list(swarm.id)
        .some((sched) => sched.status === 'active');
      const tickResult = evaluateSwarmWatchdogTick({
        swarm,
        members: probes,
        watchdog_state: watchdogState,
        last_board_activity_ms: lastBoardActivityMs,
        now_ms: nowMs,
        has_active_schedules: hasActiveSchedules,
        thresholds: this.ports.watchdogThresholds,
      });

      if (tickResult.next_watchdog_state !== null) {
        this.store.upsertWatchdogState(swarm.id, tickResult.next_watchdog_state);
      }

      for (const action of tickResult.actions) {
        const fpKey = action.fingerprint.replace(/^sha256:/, '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
        if (action.kind === 'nudge_quiescent_stall') {
          // Deliver quiescent stall nudge silently via in-memory wake injection — NEVER post as a user directive!
          this.pendingWatchdogNudge.set(this.memberKey(swarm.id, action.target_member), action.body);
          const postNudgeFp = computeSwarmStallFingerprint(
            this.store.getSwarm(swarm.id),
            this.store.listMembers(swarm.id),
          );
          this.store.upsertWatchdogState(swarm.id, {
            last_stall_fingerprint: postNudgeFp,
            last_nudge_at: new Date(nowMs).toISOString(),
            unresolved_stall: false,
          });
          this.scheduleWake(swarm.id, action.target_member, null, 0);
          this.emit('swarm.watchdog.nudge', {
            swarm_id: swarm.id,
            project_id: swarm.project_id,
            target_member: action.target_member,
            fingerprint: action.fingerprint,
            idle_ms: action.idle_ms,
          });
        } else if (action.kind === 'mark_stall_unresolved') {
          this.store.setSwarmAttention(swarm.id, action.attention_reason);
          if (
            this.postWatchdogNoticeOnce(swarm.id, {
              idempotency_key: `watchdog_unresolved_${fpKey}`,
              body: action.body,
              mentions: [],
            })
          ) {
            this.emit('swarm.watchdog.stall_unresolved', {
              swarm_id: swarm.id,
              project_id: swarm.project_id,
              attention_reason: action.attention_reason,
              fingerprint: action.fingerprint,
              idle_ms: action.idle_ms,
            });
          }
        } else if (action.kind === 'report_silent_hang') {
          if (
            this.postWatchdogNoticeOnce(swarm.id, {
              idempotency_key: `watchdog_hang_${fpKey}`,
              body: action.body,
              mentions: [action.target_member],
            })
          ) {
            this.scheduleWake(swarm.id, action.target_member, null, 0);
            this.emit('swarm.watchdog.silent_hang', {
              swarm_id: swarm.id,
              project_id: swarm.project_id,
              member_name: action.member_name,
              severity: action.severity,
              silent_ms: action.silent_ms,
            });
          }
        } else if (action.kind === 'report_queue_starvation') {
          if (
            this.postWatchdogNoticeOnce(swarm.id, {
              idempotency_key: `watchdog_queue_${fpKey}`,
              body: action.body,
              mentions: [action.target_member],
            })
          ) {
            this.scheduleWake(swarm.id, action.target_member, null, 0);
            this.emit('swarm.watchdog.queue_starvation', {
              swarm_id: swarm.id,
              project_id: swarm.project_id,
              member_name: action.member_name,
              constraint_source: action.constraint_source,
              queued_ms: action.queued_ms,
            });
          }
        }
      }

      results.push(tickResult);
    }

    return results;
  }

  private postWatchdogNoticeOnce(
    swarmId: string,
    input: { idempotency_key: string; body: string; mentions: string[] },
  ): boolean {
    try {
      this.router.routePost(
        swarmId,
        null,
        {
          idempotency_key: input.idempotency_key,
          kind: 'system_notice',
          priority: 'normal',
          body: input.body,
          mentions: input.mentions,
          artifact_ids: [],
          evidence_op_ids: [],
        },
        { is_user_origin: false },
      );
      return true;
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        (error as { code?: unknown }).code === 'IDEMPOTENCY_CONFLICT'
      ) {
        // Same watchdog anomaly fingerprint was already posted earlier with an older elapsed-time body.
        return false;
      }
      throw error;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.stopWatchdog();
    for (const timer of this.wakeTimers.values()) clearTimeout(timer);
    this.wakeTimers.clear();
    this.wakeOrigin.clear();
    this.authorizedForks.clear();
    this.pendingTransfer.clear();
    this.memberActivityMs.clear();
    this.activeSessionToMember.clear();
    this.pendingMainTurnText.clear();
    this.pendingMainTurnAttachments.clear();
    this.pendingMainTurnSlots.clear();
    this.pendingMainTurnTitleHint.clear();
    this.pendingMainTurnSessionId.clear();
    this.hostParentSessionBySwarm.clear();
    this.pendingWatchdogNudge.clear();
    this.mainAttachedSessions.clear();
    this.shuttingDownSwarms.clear();
    this.deferredUncountedWakes.clear();
    this.resumedSessions.clear();
    this.coldFallbackAttempted.clear();
    this.targetedRetryAllowed.clear();
    this.busyRetryCount.clear();
    this.quotaTracker.clear();
  }
}

/**
 * Models often send a workstream without `title` (or call it `name`). Fall back in order:
 * `name` -> first 60 chars of `summary` -> `id`, instead of rejecting the whole overview;
 * an entry with none of these still fails with an explicit hint.
 */
export function normalizeOverviewWorkstreamTitles(rawArgs: unknown): unknown {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return rawArgs;
  const args = rawArgs as Record<string, unknown>;
  if (!Array.isArray(args.workstreams)) return rawArgs;
  const workstreams = args.workstreams.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const { name, ...rest } = item as Record<string, unknown>;
    const hasTitle = typeof rest.title === 'string' && rest.title.trim().length > 0;
    if (hasTitle) return name === undefined ? item : rest;
    const fallback =
      typeof name === 'string' && name.trim()
        ? name.trim().slice(0, 200)
        : typeof rest.summary === 'string' && rest.summary.trim()
          ? rest.summary.trim().slice(0, 60)
          : typeof rest.id === 'string' && rest.id.trim()
            ? rest.id.trim().slice(0, 200)
            : undefined;
    if (fallback === undefined) {
      fail(
        'INVALID_REQUEST',
        `swarm_overview_update: workstreams[${index}] needs a "title" (short human-readable name), e.g. {"id":"api","title":"Backend API","status":"in_progress"}.`,
      );
    }
    return { ...rest, title: fallback };
  });
  return { ...args, workstreams };
}
