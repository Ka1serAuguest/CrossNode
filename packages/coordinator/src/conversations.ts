import { extractNextStepsFromText, stripStreamingNextStepsSuffix } from '../../contracts/src/next-steps.ts';
import { randomUUID } from 'node:crypto';
import { withInterleavedCommentary } from '../../contracts/src/interleaved-commentary.ts';
import { gitStatus } from '../../p0-host/src/git.ts';
import { decodeTextBytes } from '../../p0-host/src/files.ts';
import type { DatabaseSync, SQLOutputValue, StatementSync } from 'node:sqlite';
import { z } from 'zod';
import { fail, publicError } from '../../contracts/src/index.ts';
import { hash, canonical } from '../../p0-host/src/hash.ts';
import type { Host } from '../../p0-host/src/host.ts';
import type { AgentProfileRecord, AgentProvider } from '../../agent-host/src/profile.ts';
import {
  effectiveAttachmentLimits,
  imageLimitsForProvider,
  attachmentLimitSources,
} from '../../agent-host/src/image-input.ts';
import { validateSessionAttachments } from './session-attachments.ts';
import type { InferenceOptions } from '../../agent-host/src/inference-options.ts';
import { hasCrossnodePromptContext, normalizeNativeTitle } from '../../agent-host/src/native-title.ts';
import type { NativeMetadata } from '../../agent-host/src/native-metadata.ts';
import type { AgentProfiles } from './agent-profiles.ts';
import type { Sessions } from './sessions.ts';
import { conversationProcedures, conversationSettingsSchema } from './conversation-contracts.ts';
import type {
  CompactMode,
  ConversationHandoffMode,
  ConversationSettings,
} from './conversation-contracts.ts';
import {
  buildCcCompactPrompt,
  enrichPostCompactRecoveryFiles,
  formatRealGitStatusSummary,
  POST_COMPACT_MAX_FILE_BYTES,
  buildConversationHandoffSummary,
  buildCrossnodeHandoffXml,
  buildDeterministicCcSummary,
  buildPostCompactRecovery,
  buildReplayRecentSummary,
  formatCcCompactSummary,
  microcompactTranscriptTurns,
  normalizeSafeRelativeRecoveryPath,
  recommendHandoffMode,
  resolveEffectiveCompactMode,
  type CcCompactSection,
  type CcTranscriptTurnInput,
  type ConversationHandoffSummary,
  type PostCompactRecoveryInfo,
} from './cc-compact.ts';
import { projectConversationOutput, type ConversationOutputProjection } from './conversation-output.ts';
import { markRequestRejected } from '../../contracts/src/request-outcome.ts';
import { permissionAuthorization } from '../../contracts/src/permissions.ts';
import {
  resolveNativeControls,
  nativeBridgePermission,
  defaultNativeControls,
  type NativeProvider,
} from '../../agent-host/src/native-controls.ts';
import { ConversationTimings } from './conversation-timing.ts';
import type { ConversationTiming } from './conversation-timing.ts';
import { Artifacts } from './artifacts.ts';
import { AssistantOutputStore, legacyAssistantOutput } from './assistant-output-store.ts';
import type { AssistantOutput } from '../../contracts/src/assistant-output.ts';
import { ConversationBranches } from './conversation-branches.ts';
import { ConversationForks, forkTitle, type MaterializedFork } from './conversation-forks.ts';
import type { ConversationBranch } from './conversation-branches.ts';
import { ConversationInterjections, captureInterjectionDisplayAnchor, type InterjectionDisplayAnchor } from './conversation-interjections.ts';
import { ConversationBackground } from './conversation-background.ts';
import type { BackgroundContinuationState } from './conversation-background.ts';
import {
  ConversationUsageLimitContinue,
  type CachedQuotaReading,
  type QuotaResetVerification,
} from './conversation-usage-limit.ts';
import { isUsageLimitError, type ConversationUsageLimitContinueState, type UsageLimitFailureMeta } from '../../contracts/src/usage-limit.ts';
import { ConversationChanges, type ChangeSession, type ConversationChangesSummary } from './conversation-changes.ts';
import { dshNativeControlStateSchema, type DshNativeControlState } from '../../agent-host/src/dsh-control-state.ts';
import { codexPermissionState } from './codex-permission-state.ts';
import type { CodexPermissionState } from '../../contracts/src/codex-permission-state.ts';
import { ensureSqliteMigrationsTable } from '../../platform/src/sqlite.ts';

type Row = Record<string, SQLOutputValue>;
type Session = ReturnType<Sessions['get']>;
type ForkSource = { session_id: string; boundary?: 'after' };
type ConversationAgentProfile = AgentProfileRecord & {
  attachment_limits: ReturnType<typeof effectiveAttachmentLimits>;
  attachment_capabilities: ReturnType<typeof attachmentLimitSources>;
};
type Create = z.infer<(typeof conversationProcedures)['conversations.create']>;
type Send = z.infer<(typeof conversationProcedures)['conversations.send']>;
type Update = z.infer<(typeof conversationProcedures)['conversations.update']>;
const activeStates = new Set(['preparing', 'accepted', 'running', 'cancelling']);
const LIVE_PROJECTION_FLUSH_MS = 250;
const LIVE_CONVERSATION_TOUCH_MS = 1000;
const TERMINAL_SESSION_EVENTS = new Set([
  'session.succeeded',
  'session.failed',
  'session.cancelled',
  'session.unknown',
  'session.cleaned_up',
]);
interface LiveProjectionEntry {
  conversationId: string;
  provider: AgentProvider;
  isCcCompact?: boolean;
  projection: ConversationOutputProjection | null;
  lastSavedText: string;
  lastSavedTruncated: boolean;
  lastSavedJson: string | null;
  dirty: boolean;
  lastFlushedAt: number;
  lastConversationTouchAt: number;
  flushTimer: ReturnType<typeof setTimeout> | null;
}
const resumable = new Set(['succeeded', 'failed', 'cancelled']);
const parse = <T>(value: SQLOutputValue | undefined, fallback: T): T =>
  value ? JSON.parse(String(value)) : fallback;
export interface ConversationSwarmActivity {
  swarm_id: string;
  status: 'active' | 'paused' | 'needs_attention';
  working_members: number;
  needs_attention: boolean;
}
/** Collaborator Calls (sidecar conversations) currently running for a host conversation. */
export interface ConversationCallActivity {
  working_calls: number;
}
export interface Conversation {
  id: string;
  project_id: string;
  agent_profile_id: string;
  expected_profile_revision: number;
  checkout_id: string;
  checkout_generation: number;
  agent_profile: ConversationAgentProfile | null;
  title: string;
  title_source: 'default' | 'first_message' | 'native' | 'manual' | 'generated';
  revision: number;
  runtime_options: InferenceOptions;
  settings: ConversationSettings;
  native_control_state?: DshNativeControlState;
  native_control_pending?: {mode:boolean;native_controls:boolean};
  codex_permission_state?: CodexPermissionState;
  created_at: string;
  updated_at: string;
  /** When the owner last sent a message (or created the conversation). Unlike updated_at it
   * does not move while a reply streams, so list ordering stays stable during execution. */
  last_activity_at: string;
  turn_count: number;
  active_session_id: string | null;
  last_session_id: string | null;
  status: string;
  context_recovery?: { available: boolean; reason?: string };
  response_completed_at: string | null;
  cleanup_pending: boolean;
  unread: boolean;
  attention: 'none' | 'input' | 'failed';
  archived: boolean;
  archived_at: string | null;
  deleted: boolean;
  deleted_at: string | null;
  approval_resume_error: { code: string; message: string } | null;
  background_resume_state: BackgroundContinuationState | null;
  usage_limit_continue_state: ConversationUsageLimitContinueState | null;
  branch_id?: string | null;
  branch_count?: number;
  forked: boolean;
  native_fork_pending: boolean;
  fork_parent_id?: string | null;
  fork_root_id?: string | null;
  swarm_activity?: ConversationSwarmActivity | null;
  call_activity?: ConversationCallActivity | null;
}
export interface ConversationTurnSwarmSlot {
  slot_id?: string;
  agent_profile_id: string;
  provider: string;
  node_id?: string;
  model?: string | null;
  model_provider?: string | null;
  reasoning_effort?: string | null;
  max_instances?: number;
  display_label: string;
}
export interface ConversationTurnSwarmMeta {
  swarm_id: string;
  role: 'coordinator';
  phase: 'dispatch' | 'report';
  is_followup_report?: boolean;
  authorized_slots?: ConversationTurnSwarmSlot[];
}
export type {
  CcCompactSection,
  ConversationHandoffSummary,
  PostCompactRecoveryInfo,
} from './cc-compact.ts';
export interface ConversationAgentEndpointSummary {
  agent_profile_id: string;
  name: string;
  provider: AgentProvider;
  node_id: string;
  model: string | null;
  reasoning_effort: string | null;
}
export interface ConversationAgentHandoffMeta {
  from: ConversationAgentEndpointSummary;
  to: ConversationAgentEndpointSummary;
  handoff_mode: ConversationHandoffMode;
  instructions?: string | null;
  custom_edited?: boolean;
}
export interface ConversationPreparedHandoff {
  prepare_id?: string;
  conversation_id: string;
  recommended_mode: ConversationHandoffMode;
  handoff_mode: ConversationHandoffMode;
  turn_count: number;
  summary: string;
  handoff_summary: ConversationHandoffSummary;
}
export interface ConversationTurn {
  kind?: 'message' | 'compact' | 'agent_handoff';
  compact_mode?: CompactMode;
  handoff_summary?: ConversationHandoffSummary | null;
  agent_handoff?: ConversationAgentHandoffMeta | null;
  goal?: { id: string; objective: string; round_number: number; report_tag: string };
  swarm?: ConversationTurnSwarmMeta | null;
  id: string;
  session_id: string;
  conversation_id: string;
  text: string;
  attachments: Array<ReturnType<Artifacts['get']> & { artifact_id: string }>;
  assistant_text: string;
  input_anchors: Array<{ id: string; offset: number; text?: string }>;
  assistant_output?: AssistantOutput;
  status: string;
  created_at: string;
  updated_at: string;
  context_reset: boolean;
  session: Session | null;
  error: { code: string; message: string; usage_limit?: UsageLimitFailureMeta } | null;
  output_truncated: boolean;
  timing: ConversationTiming;
  approval_resume: boolean;
  approval_source_session_id: string | null;
  background_resume: boolean;
  background_source_session_id: string | null;
  background_task_turn_id: string | null;
  changes_summary?: ConversationChangesSummary;
}
export interface ConversationPorts {
  assertProject: (id: string) => void;
  host: (id: string) => Host;
  validate: (profile: AgentProfileRecord) => Promise<void>;
  /** Throws when the turn's extensions cannot run at all; skipped, not-ready ones do not. */
  checkExtensions?: (input: {
    project_id: string;
    session_id: string;
    provider: NativeProvider;
    agent_profile_id: string;
    extension_ids?: string[];
    disabled_extension_ids: string[];
    expected_extensions_hash?: string;
  }) => void;
  issueGrant: (input: Record<string, unknown>) => Promise<{ id: string }>;
  abandonGrant: (host: Host, grantId: string, sessionId: string) => Promise<void>;
  launch: (input: Record<string, unknown>, host: Host, requestThreadTitle?: boolean) => Session;
  nativeMetadata?: (conversationId:string,sessionId:string) => Promise<NativeMetadata|null|undefined>;
  nativePlanSupported?: (profile: AgentProfileRecord) => Promise<boolean>;
  event?: (kind: string, payload: { project_id: string; conversation_id: string; revision: number }) => void;
  progressCommentary?: () => boolean;
  prepareTurnPrompt?: (context: {
    conversation_id: string;
    turn_id: string;
    text: string;
    sidecar_of: string | null;
    is_resume: boolean;
    control?: 'compact';
  }) => string | null;
  onTurnPrelaunchFailed?: (turnId: string) => void;
  materializeAntigravityFork?: (input: {
    project_id: string;
    fork_id: string;
    agent_profile_id: string;
    source_conversation_id: string;
    source_session_id: string;
    source_native_session_id: string;
  }) => Promise<{ native_session_id: string; runtime_directory: string }>;
}

export interface RuntimeHibernateDecision {
  allowed: boolean;
  reason: string;
}

/** A durable chat owns messages; each send owns a separate scoped execution. */
/**
 * How an owner message in a chat coordinated by an open Swarm was delivered. `turn` in the
 * same result is then the Coordinator turn that took it, or the chat's latest turn when the
 * message is waiting on the Swarm board; the UI keeps the sent bubble in either case.
 */
export interface SwarmMainChatDelivery {
  status: 'dispatched' | 'queued_on_board' | 'coordinator_unavailable';
  swarm_id: string;
  board_seq: number | null;
  coordinator_state: string;
  message: string;
}

export class Conversations {
  private changes?: ConversationChanges;
  readonly db: DatabaseSync;
  readonly sessions: Sessions;
  readonly profiles: AgentProfiles;
  readonly ports: ConversationPorts;
  readonly timings: ConversationTimings;
  readonly assistantOutputs: AssistantOutputStore;
  readonly branchStore: ConversationBranches;
  readonly forks: ConversationForks;
  readonly interjections: ConversationInterjections;
  readonly background: ConversationBackground;
  readonly usageLimitContinue: ConversationUsageLimitContinue;
  onBackgroundContinuation?: (conversationId: string, state: BackgroundContinuationState) => void;
  onUsageLimitContinue?: (conversationId: string, state: ConversationUsageLimitContinueState | null) => void;
  isUsageLimitAutoContinueEnabled?: () => boolean;
  peekCachedQuotaSync?: (profileId: string) => CachedQuotaReading | null;
  peekCachedQuota?: (profile: AgentProfileRecord | null) => Promise<CachedQuotaReading | null>;
  verifyQuotaAfterReset?: (profile: AgentProfileRecord | null, resetsAtMs: number) => Promise<QuotaResetVerification>;
  readonly pending = new Map<string, { cancelled: boolean; project_id: string }>();
  private readonly nativeTitleInFlight = new Set<string>();
  private readonly nativeTitleRetries = new Map<string, {
    sessionId: string; nativeId: string; revision: number; attempts: number; retry: boolean;
    timer?: ReturnType<typeof setTimeout>;
  }>();
  private nativeTitleStopped = false;
  canAutoResume?: (conversationId: string) => boolean;
  canAcceptInput?: (conversationId: string) => boolean;
  /**
   * Installed by the backend. While an open Swarm owns a conversation's main chat, owner
   * messages sent from the server side (queued inputs) go to its coordinator exactly like an
   * owner `conversations.send`; system continuations wait instead of racing the coordinator.
   */
  openSwarmRouter?: {
    owns: (conversationId: string) => boolean;
    /**
     * True while the Swarm Coordinator runs a turn on this conversation's runtime, even one
     * not attached to the chat (watchdog turns), so no direct turn is recorded meanwhile.
     */
    isCoordinatorBusy?: (conversationId: string) => boolean;
    /** Null when this message is not eligible for the Swarm (fork, control, native goal, ...). */
    send: (
      input: Record<string, any>,
    ) => Promise<{ conversation: Conversation; turn: ConversationTurn; swarm_delivery?: SwarmMainChatDelivery } | null>;
    /** Posts a new owner input straight to the Swarm board (no conversation queue). */
    post: (input: {
      conversation_id: string;
      text: string;
      attachments: Array<{ artifact_id: string }>;
      priority: 'normal' | 'urgent';
      interrupt_if_unsteerable: boolean;
      idempotency_key: string;
    }) => Promise<void>;
  };
  routeInterjectionSend?: (
    input: {
      conversation_id: string;
      id: string;
      text: string;
      attachments: Array<{ artifact_id: string }>;
    },
    queueId: string,
  ) => Promise<boolean>;
  private approvalReconciliation?: Promise<void>;
  private branchMutations = new Set<string>();
  private backgroundSubmissions = new Set<string>();
  private stopping = false;
  private readonly liveProjections = new Map<string, LiveProjectionEntry>();
  private selectTurnStmt?: StatementSync;
  private selectProviderStmt?: StatementSync;
  private updateTurnOutputStmt?: StatementSync;
  private touchConversationStmt?: StatementSync;
  private hasGoalTurnsTable?: boolean;
  constructor(
    db: DatabaseSync,
    sessions: Sessions,
    profiles: AgentProfiles,
    ports: ConversationPorts,
  ) {
    this.db = db;
    this.sessions = sessions;
    this.profiles = profiles;
    this.ports = ports;
    db.exec(`CREATE TABLE IF NOT EXISTS conversations(
      id TEXT PRIMARY KEY,project_id TEXT NOT NULL,agent_profile_id TEXT NOT NULL,expected_profile_revision INTEGER NOT NULL,
      title TEXT NOT NULL,title_source TEXT NOT NULL,revision INTEGER NOT NULL,runtime_options_json TEXT NOT NULL,settings_json TEXT NOT NULL,
      create_hash TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS conversations_project_created ON conversations(project_id,created_at DESC,id DESC);
      CREATE TABLE IF NOT EXISTS conversation_turns(
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,conversation_id TEXT NOT NULL,key TEXT NOT NULL,request_hash TEXT NOT NULL,
      text TEXT NOT NULL,assistant_text TEXT NOT NULL DEFAULT '',projection_json TEXT,status TEXT NOT NULL,error_json TEXT,
      grant_id TEXT,parent_session_id TEXT,context_reset INTEGER NOT NULL DEFAULT 0,output_truncated INTEGER NOT NULL DEFAULT 0,
      native_title TEXT,native_title_session_id TEXT,native_title_source TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
      UNIQUE(conversation_id,key));
      CREATE INDEX IF NOT EXISTS conversation_turns_chat_seq ON conversation_turns(conversation_id,sequence DESC);
      CREATE INDEX IF NOT EXISTS conversation_turns_grant_seq ON conversation_turns(grant_id,sequence DESC);
      CREATE TABLE IF NOT EXISTS conversation_purges(
      conversation_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,purged_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS conversation_forks(
      conversation_id TEXT PRIMARY KEY,source_conversation_id TEXT NOT NULL,source_turn_id TEXT,
      created_at TEXT NOT NULL);`);
    this.forks = new ConversationForks(db);
    if (!db.prepare('PRAGMA table_info(conversations)').all().some((column) => column.name === 'checkout_id'))
      db.exec("ALTER TABLE conversations ADD COLUMN checkout_id TEXT NOT NULL DEFAULT 'primary'");
    if (!db.prepare('PRAGMA table_info(conversations)').all().some((column) => column.name === 'checkout_generation'))
      db.exec('ALTER TABLE conversations ADD COLUMN checkout_generation INTEGER NOT NULL DEFAULT 1');
    if (!db.prepare('PRAGMA table_info(conversation_turns)').all().some((column) => column.name === 'checkout_id'))
      db.exec("ALTER TABLE conversation_turns ADD COLUMN checkout_id TEXT NOT NULL DEFAULT 'primary'");
    if (!db.prepare('PRAGMA table_info(conversation_turns)').all().some((column) => column.name === 'checkout_generation'))
      db.exec('ALTER TABLE conversation_turns ADD COLUMN checkout_generation INTEGER NOT NULL DEFAULT 1');
    if (
      !db
        .prepare('PRAGMA table_info(conversations)')
        .all()
        .some((column) => column.name === 'deleted_at')
    )
      db.exec('ALTER TABLE conversations ADD COLUMN deleted_at TEXT');
    if (
      !db.prepare('PRAGMA table_info(conversations)').all().some((column) => column.name === 'archived_at')
    )
      db.exec('ALTER TABLE conversations ADD COLUMN archived_at TEXT');
    if (!db.prepare('PRAGMA table_info(conversations)').all().some((column) => column.name === 'sidecar_of'))
      db.exec('ALTER TABLE conversations ADD COLUMN sidecar_of TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS conversations_sidecar_of ON conversations(sidecar_of) WHERE sidecar_of IS NOT NULL;');
    db.exec(`CREATE INDEX IF NOT EXISTS conversations_project_archived
      ON conversations(project_id,archived_at DESC,id DESC) WHERE archived_at IS NOT NULL;`);
    if (!db.prepare('PRAGMA table_info(conversation_turns)').all().some(column => column.name === 'dsh_control_state_json'))
      db.exec('ALTER TABLE conversation_turns ADD COLUMN dsh_control_state_json TEXT');
    if (!db.prepare('PRAGMA table_info(conversation_turns)').all().some(column => column.name === 'compact_mode'))
      db.exec('ALTER TABLE conversation_turns ADD COLUMN compact_mode TEXT');
    if (!db.prepare('PRAGMA table_info(conversation_turns)').all().some(column => column.name === 'handoff_json'))
      db.exec('ALTER TABLE conversation_turns ADD COLUMN handoff_json TEXT');
    if (!db.prepare('PRAGMA table_info(conversations)').all().some(column => column.name === 'dsh_control_intent_override_json'))
      db.exec('ALTER TABLE conversations ADD COLUMN dsh_control_intent_override_json TEXT');
    db.exec(`CREATE INDEX IF NOT EXISTS conversations_project_deleted ON conversations(project_id,deleted_at DESC,id DESC)
      WHERE deleted_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS conversations_deleted ON conversations(deleted_at DESC,id DESC)
      WHERE deleted_at IS NOT NULL;
      CREATE TABLE IF NOT EXISTS conversation_reads(
        conversation_id TEXT PRIMARY KEY,
        read_at TEXT NOT NULL
      );`);
    ensureSqliteMigrationsTable(db);
    const hasMigration = (version: number) =>
      Boolean(
        db
          .prepare('SELECT 1 FROM schema_migrations WHERE namespace=? AND version=?')
          .get('conversations', version),
      );
    const recordMigration = (version: number, name: string) => {
      db.prepare(
        'INSERT OR IGNORE INTO schema_migrations(namespace, version, name, checksum, applied_at) VALUES(?,?,?,?,?)',
      ).run('conversations', version, name, hash(`conversations:${version}:${name}`), new Date().toISOString());
    };
    const hasConversations = Boolean(db.prepare('SELECT 1 FROM conversations LIMIT 1').get());
    // Old conversations must not light up as unread on upgrade.
    if (hasConversations && !hasMigration(1)) {
      db.prepare(
        `INSERT OR IGNORE INTO conversation_reads(conversation_id,read_at)
         SELECT id,? FROM conversations`,
      ).run(new Date().toISOString());
      recordMigration(1, 'backfill_conversation_reads');
    }
    // Clear historical native titles corrupted by leaked Crossnode prompt context
    // (e.g. Claude SDK summary falling back to lastPrompt). Manual titles stay untouched.
    const hasTurns = Boolean(db.prepare('SELECT 1 FROM conversation_turns LIMIT 1').get());
    if ((hasConversations || hasTurns) && !hasMigration(2)) {
      for (const row of db.prepare(
        "SELECT id,title FROM conversations WHERE title_source='native' AND (title LIKE '%[Crossnode %' OR title LIKE '%<crossnode_message_%' OR title LIKE '%[Workstation-%')",
      ).all()) {
        if (hasCrossnodePromptContext(String(row.title))) {
          db.prepare(
            "UPDATE conversations SET title='新会话',title_source='default' WHERE id=? AND title_source='native'",
          ).run(String(row.id));
        }
      }
      for (const row of db.prepare(
        "SELECT id,native_title FROM conversation_turns WHERE native_title IS NOT NULL AND (native_title LIKE '%[Crossnode %' OR native_title LIKE '%<crossnode_message_%' OR native_title LIKE '%[Workstation-%')",
      ).all()) {
        if (hasCrossnodePromptContext(String(row.native_title))) {
          db.prepare(
            'UPDATE conversation_turns SET native_title=NULL,native_title_session_id=NULL,native_title_source=NULL WHERE id=?',
          ).run(String(row.id));
        }
      }
      recordMigration(2, 'clean_corrupted_native_titles');
    }
    if (
      !db
        .prepare('PRAGMA table_info(conversation_turns)')
        .all()
        .some((column) => column.name === 'attachments_json')
    )
      db.exec(
        "ALTER TABLE conversation_turns ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'",
      );
    if (
      !db
        .prepare('PRAGMA table_info(conversation_turns)')
        .all()
        .some((column) => column.name === 'context_json')
    )
      db.exec('ALTER TABLE conversation_turns ADD COLUMN context_json TEXT');
    if (
      !db
        .prepare('PRAGMA table_info(conversation_turns)')
        .all()
        .some((column) => column.name === 'settings_json')
    )
      db.exec('ALTER TABLE conversation_turns ADD COLUMN settings_json TEXT');
    db.exec(`CREATE TABLE IF NOT EXISTS conversation_approval_continuations(
      source_session_id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL,target_turn_id TEXT UNIQUE NOT NULL,
      request_json TEXT NOT NULL,state TEXT NOT NULL,receipt_json TEXT NOT NULL,error_json TEXT,created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS conversation_approval_continuations_conv_state
      ON conversation_approval_continuations(conversation_id,state,created_at DESC);
      CREATE TABLE IF NOT EXISTS conversation_auto_resume_boundaries(
      conversation_id TEXT PRIMARY KEY,through_sequence INTEGER NOT NULL,restored_at TEXT NOT NULL);
    `);
    this.timings = new ConversationTimings(db);
    if (
      !db
        .prepare('PRAGMA table_info(conversation_turns)')
        .all()
        .some((column) => column.name === 'kind')
    )
      db.exec("ALTER TABLE conversation_turns ADD COLUMN kind TEXT NOT NULL DEFAULT 'message'");
    this.assistantOutputs = new AssistantOutputStore(db);
    this.branchStore = new ConversationBranches(db);
    this.interjections = new ConversationInterjections(db, {
      get: (id) => this.get(id),
      host: (project) => this.ports.host(project),
      capability: (conversation, session) =>
        this.sessions.conversationRuntimes.interjectionCapability(conversation, session),
      deliver: (conversation, session, input) =>
        this.sessions.conversationRuntimes.interject(conversation, session, input),
      send: async (input, queueId) => {
        const req = input as {
          conversation_id: string;
          id: string;
          text: string;
          attachments?: Array<{ artifact_id: string }>;
        };
        if (
          this.routeInterjectionSend &&
          (await this.routeInterjectionSend(
            {
              conversation_id: req.conversation_id,
              id: req.id,
              text: req.text,
              attachments: req.attachments ?? [],
            },
            queueId,
          ))
        ) {
          return;
        }
        return this.send(input, queueId);
      },
      allowed: (id) => !this.branchMutations.has(id) && (this.canAcceptInput?.(id) ?? true),
      ensureBranch: (id) => this.branchStore.ensure(id),
      pathIds: (id) => this.pathRows(id).map((row) => String(row.id)),
      accepted: (sessionId, id, nativeId) => this.anchorInterjection(sessionId, id, nativeId),
      displayAnchor: (sessionId) => this.captureDisplayAnchor(sessionId),
      interrupt: (conversationId, sessionId) =>
        this.interruptActiveTurnForInterjection(conversationId, sessionId),
      profileRevisionCompatible: (id, revision) =>
        this.profiles.matchesExecutionRevision(this.profiles.get(id), revision),
    });
    this.background = new ConversationBackground(db, {
      get: (id) => this.get(id),
      session: (id) => this.session(id),
      path: (id) => this.pathRows(id),
      host: (project) => this.ports.host(project),
      send: async (input) => {
        const id = String((input as { id: string }).id);
        this.backgroundSubmissions.add(id);
        try {
          return await this.send(input, undefined, 'system');
        } finally {
          this.backgroundSubmissions.delete(id);
        }
      },
      allowed: (id) =>
        !this.branchMutations.has(id) &&
        !this.pending.has(id) &&
        !this.interjections.hasOutstanding(id) &&
        !this.usageLimitContinue?.isHolding(id) &&
        (this.canAutoResume?.(id) ?? true),
      live: (id) => this.sessions.live.has(id),
      emit: (id, state) => this.onBackgroundContinuation?.(id, state),
      profileRevisionCompatible: (id, revision) =>
        this.profiles.matchesExecutionRevision(this.profiles.get(id), revision),
      bindingCompatible: (chat, saved, binding) => this.matchesContinuationBinding(chat, saved, binding),
    });
    this.usageLimitContinue = new ConversationUsageLimitContinue(db, {
      get: (id) => this.get(id),
      path: (id) => this.selectPathRows(id,
        'SELECT t.id,t.sequence,t.status,t.error_json,t.created_at,t.updated_at FROM conversation_turns t'),
      profile: (profileId) => {
        try {
          return this.profiles.get(profileId);
        } catch {
          return null;
        }
      },
      send: (input) => this.send(input, undefined, 'system'),
      allowed: (id) =>
        !this.branchMutations.has(id) &&
        !this.pending.has(id) &&
        !this.interjections.hasOutstanding(id) &&
        (this.canAutoResume?.(id) ?? true),
      isAutoContinueEnabled: () => this.isUsageLimitAutoContinueEnabled?.() ?? true,
      peekCachedQuotaSync: (profileId) => this.peekCachedQuotaSync?.(profileId) ?? null,
      peekCachedQuota: (profile) => this.peekCachedQuota?.(profile) ?? Promise.resolve(null),
      verifyQuotaAfterReset: (profile, resetsAtMs) =>
        this.verifyQuotaAfterReset?.(profile, resetsAtMs) ?? Promise.resolve({ status: 'clear' }),
      boundarySequence: (id) =>
        Number(
          (
            this.db
              .prepare(
                'SELECT through_sequence FROM conversation_auto_resume_boundaries WHERE conversation_id=?',
              )
              .get(id) as { through_sequence?: unknown } | undefined
          )?.through_sequence ?? 0,
        ),
      emit: (id, state) => this.onUsageLimitContinue?.(id, state),
    });
    // Recovery records facts only. A preparing intent is never automatically submitted again.
    for (const row of db
      .prepare(
        "SELECT id FROM conversation_turns WHERE status IN ('preparing','accepted','running','cancelling')",
      )
      .all()) {
      const session = this.session(String(row.id));
      if (!session)
        db.prepare(
          'UPDATE conversation_turns SET status=?,error_json=?,updated_at=? WHERE id=?',
        ).run(
          'unknown',
          JSON.stringify({
            code: 'COORDINATOR_RESTARTED',
            message: 'The previous send has no confirmed final result. It was not replayed.',
          }),
          new Date().toISOString(),
          row.id,
        );
    }
  }
  private row(id: string): Row {
    const row = this.db.prepare('SELECT * FROM conversations WHERE id=?').get(id);
    if (!row) fail('NOT_FOUND', 'Conversation not found.');
    return row;
  }
  private session(id: string): Session | null {
    return this.db.prepare('SELECT 1 FROM agent_sessions WHERE id=?').get(id)
      ? this.sessions.get(id)
      : null;
  }
  private profile(row: Row): ConversationAgentProfile | null {
    try {
      const profile = this.profiles.get(String(row.agent_profile_id));
      return {
        ...profile,
        attachment_limits: effectiveAttachmentLimits(profile.provider),
        attachment_capabilities: attachmentLimitSources(profile.provider),
      };
    } catch (error) {
      if (publicError(error).code === 'NOT_FOUND') return null;
      throw error;
    }
  }
  private isContextBoundaryRow(row: Row): boolean {
    if (row.kind === 'agent_handoff') return true;
    if (row.kind === 'compact' && row.compact_mode === 'crossnode_cc')
      return (row.session_status ?? row.status) === 'succeeded';
    return Boolean(row.context_reset) && row.session_id !== null;
  }
  private lastSessionAfterAgentHandoff(rows: Row[]): Row | undefined {
    for (let index = rows.length - 1; index >= 0; index--) {
      const turn = rows[index]!;
      if (turn.kind === 'agent_handoff') return undefined;
      if (turn.session_id !== null) return turn;
    }
    return undefined;
  }
  private hasUnknownBoundary(id: string, rows = this.pathRows(id, true), latest?: Session | null): boolean {
    let start = 0;
    for (let index = 0; index < rows.length; index++)
      if (this.isContextBoundaryRow(rows[index]!)) start = index;
    return (
      rows
        .slice(start)
        .some((row) => {
          if (row.session_id === null) return row.status === 'unknown';
          if (row.session_status !== 'unknown') return false;
          // Only stored unknown sessions can have a derived status (legacy
          // Claude compaction). Preserve that repair without hydrating every turn.
          const session = latest?.id === row.id ? latest : this.sessions.get(String(row.id));
          return session.status === 'unknown';
        }) ||
      this.interjections.hasUncertain(
        id,
        rows.slice(start).map((row) => String(row.id)),
      )
    );
  }
  private pathRows(id: string, summary = false): Row[] {
    if (!summary && this.liveProjections.size > 0) {
      for (const [sessionId, entry] of this.liveProjections) {
        if (entry.conversationId === id && entry.dirty) this.flushLiveProjection(sessionId);
      }
    }
    const select = summary
      ? `SELECT t.id,t.conversation_id,t.sequence,t.status,t.kind,t.compact_mode,t.context_reset,t.created_at,t.updated_at,t.dsh_control_state_json,
          s.id AS session_id,s.status AS session_status,s.updated_at AS session_updated_at
        FROM conversation_turns t LEFT JOIN agent_sessions s ON s.id=t.id`
      : 'SELECT t.* FROM conversation_turns t';
    return this.selectPathRows(id, select);
  }
  private selectPathRows(id: string, select: string): Row[] {
    const current = this.branchStore.currentId(id);
    if (!current)
      return this.db
        .prepare(select + ' WHERE t.conversation_id=? ORDER BY t.sequence')
        .all(id);
    const ids = this.branchStore.ids(id);
    if (!ids.length) return [];
    const rows = this.db
      .prepare(select + ` WHERE t.id IN (${ids.map(() => '?').join(',')})`)
      .all(...ids);
    const byId = new Map(rows.map((row) => [String(row.id), row]));
    return ids.flatMap((turn) => (byId.has(turn) ? [byId.get(turn)!] : []));
  }
  private forEachChunk<T>(items: T[], size: number, fn: (chunk: T[]) => void): void {
    for (let i = 0; i < items.length; i += size) fn(items.slice(i, i + size));
  }
  private batchSummaryPaths(ids: string[]): {
    branchHeadById: Map<string, string>;
    pathsByConv: Map<string, Row[]>;
  } {
    const branchHeadById = new Map<string, string>();
    const pathsByConv = new Map<string, Row[]>();
    if (!ids.length) return { branchHeadById, pathsByConv };
    const summarySelect = `SELECT t.id,t.conversation_id,t.sequence,t.status,t.kind,t.compact_mode,t.context_reset,t.created_at,t.updated_at,t.dsh_control_state_json,
        s.id AS session_id,s.status AS session_status,s.updated_at AS session_updated_at
      FROM conversation_turns t LEFT JOIN agent_sessions s ON s.id=t.id`;
    this.forEachChunk(ids, 200, (chunk) => {
      const rows = this.db
        .prepare(`SELECT conversation_id,branch_id FROM conversation_branch_heads WHERE conversation_id IN (${chunk.map(() => '?').join(',')})`)
        .all(...chunk);
      for (const row of rows) branchHeadById.set(String(row.conversation_id), String(row.branch_id));
    });
    const unbranchedIds: string[] = [];
    const branchedIds: string[] = [];
    for (const id of ids) {
      if (branchHeadById.has(id)) branchedIds.push(id);
      else unbranchedIds.push(id);
    }
    if (unbranchedIds.length) {
      this.forEachChunk(unbranchedIds, 200, (chunk) => {
        const rows = this.db
          .prepare(`${summarySelect} WHERE t.conversation_id IN (${chunk.map(() => '?').join(',')}) ORDER BY t.conversation_id,t.sequence`)
          .all(...chunk);
        for (const row of rows) {
          const convId = String(row.conversation_id);
          let list = pathsByConv.get(convId);
          if (!list) {
            list = [];
            pathsByConv.set(convId, list);
          }
          list.push(row);
        }
      });
    }
    if (branchedIds.length) {
      const branchIds = [...new Set(branchedIds.map((id) => branchHeadById.get(id)!))];
      const branchPathIds = new Map<string, string[]>();
      const allTurnIds = new Set<string>();
      this.forEachChunk(branchIds, 200, (chunk) => {
        const rows = this.db
          .prepare(`SELECT id,conversation_id,path_json FROM conversation_branches WHERE id IN (${chunk.map(() => '?').join(',')})`)
          .all(...chunk);
        for (const row of rows) {
          const convId = String(row.conversation_id);
          if (branchHeadById.get(convId) !== String(row.id)) continue;
          const turnIds = JSON.parse(String(row.path_json)) as string[];
          branchPathIds.set(convId, turnIds);
          for (const turnId of turnIds) allTurnIds.add(turnId);
        }
      });
      const turnById = new Map<string, Row>();
      if (allTurnIds.size) {
        this.forEachChunk([...allTurnIds], 200, (chunk) => {
          const rows = this.db
            .prepare(`${summarySelect} WHERE t.id IN (${chunk.map(() => '?').join(',')})`)
            .all(...chunk);
          for (const row of rows) turnById.set(String(row.id), row);
        });
      }
      for (const convId of branchedIds) {
        const turnIds = branchPathIds.get(convId) ?? [];
        pathsByConv.set(
          convId,
          turnIds.flatMap((turnId) => (turnById.has(turnId) ? [turnById.get(turnId)!] : [])),
        );
      }
    }
    return { branchHeadById, pathsByConv };
  }
  private hasUnknownBoundaryFromBatch(
    rows: Row[],
    latest: Session | null | undefined,
    unknownInterjections: Row[] | undefined,
  ): boolean {
    let start = 0;
    for (let index = 0; index < rows.length; index++)
      if (this.isContextBoundaryRow(rows[index]!)) start = index;
    const slice = rows.slice(start);
    if (
      slice.some((row) => {
        if (row.session_id === null) return row.status === 'unknown';
        if (row.session_status !== 'unknown') return false;
        const session = latest?.id === row.id ? latest : this.sessions.get(String(row.id));
        return session.status === 'unknown';
      })
    )
      return true;
    if (!unknownInterjections?.length) return false;
    const pathSet = new Set(slice.map((row) => String(row.id)));
    return unknownInterjections.some(
      (row) => pathSet.has(String(row.target_session_id)) || pathSet.has(String(row.delivered_session_id)),
    );
  }
  private loadSwarmActivity(ids: string[]): Map<string, ConversationSwarmActivity> {
    const swarmActivityByConvId = new Map<string, ConversationSwarmActivity>();
    if (!ids.length) return swarmActivityByConvId;
    try {
      this.forEachChunk(ids, 200, (chunk) => {
        const placeholders = chunk.map(() => '?').join(',');
        for (const row of this.db
          .prepare(
            `SELECT s.host_conversation_id, s.id AS swarm_id, s.status AS swarm_status,
                    SUM(CASE WHEN m.member_state IN ('spawning', 'queued', 'working') THEN 1 ELSE 0 END) AS working_members,
                    SUM(CASE WHEN m.member_state IN ('failed', 'unknown') THEN 1 ELSE 0 END) AS failed_members
             FROM swarms s
             LEFT JOIN swarm_members m ON m.swarm_id = s.id AND m.member_state != 'killed'
             WHERE s.status IN ('active', 'paused', 'needs_attention')
               AND s.host_conversation_id IN (${placeholders})
             GROUP BY s.id`,
          )
          .all(...chunk)) {
          const convId = String(row.host_conversation_id);
          const swarmStatus = String(row.swarm_status) as ConversationSwarmActivity['status'];
          const workingMembers = Number(row.working_members ?? 0);
          const failedMembers = Number(row.failed_members ?? 0);
          swarmActivityByConvId.set(convId, {
            swarm_id: String(row.swarm_id),
            status: swarmStatus,
            working_members: workingMembers,
            needs_attention:
              swarmStatus === 'needs_attention' || (workingMembers === 0 && failedMembers > 0),
          });
        }
      });
    } catch {
      /* swarms / swarm_members tables may not exist in minimal unit-test DBs. */
    }
    return swarmActivityByConvId;
  }
  /** Running collaborator Calls per host conversation, so the sidebar can show them as working. */
  private loadCallActivity(ids: string[]): Map<string, ConversationCallActivity> {
    const callActivityByConvId = new Map<string, ConversationCallActivity>();
    if (!ids.length) return callActivityByConvId;
    try {
      this.forEachChunk(ids, 200, (chunk) => {
        const placeholders = chunk.map(() => '?').join(',');
        for (const row of this.db
          .prepare(
            `SELECT r.host_conversation_id, COUNT(*) AS working_calls
             FROM conversation_call_runs r
             JOIN conversation_turns t ON t.id = r.sidecar_turn_id
             LEFT JOIN agent_sessions s ON s.id = r.sidecar_turn_id
             WHERE r.host_conversation_id IN (${placeholders})
               AND COALESCE(s.status, t.status) IN ('accepted', 'preparing', 'running', 'cancelling')
             GROUP BY r.host_conversation_id`,
          )
          .all(...chunk)) {
          const working = Number(row.working_calls ?? 0);
          if (working > 0) callActivityByConvId.set(String(row.host_conversation_id), { working_calls: working });
        }
      });
    } catch {
      /* conversation_call_runs may not exist in minimal unit-test DBs. */
    }
    return callActivityByConvId;
  }
  private hydrateMany(rows: Row[]): Conversation[] {
    if (!rows.length) return [];
    const ids = rows.map((row) => String(row.id));
    const { branchHeadById, pathsByConv } = this.batchSummaryPaths(ids);
    const swarmActivityByConvId = this.loadSwarmActivity(ids);
    const callActivityByConvId = this.loadCallActivity(ids);
    const forksById = new Map<
      string,
      {
        source_conversation_id: string;
        root_conversation_id: string;
        materialized: boolean;
      }
    >();
    const branchCountById = new Map<string, number>();
    const readAtById = new Map<string, string>();
    const unknownInterjectionsByConv = new Map<string, Row[]>();
    const approvalErrorById = new Map<string, SQLOutputValue>();
    const backgroundIds = new Set<string>();
    this.forEachChunk(ids, 200, (chunk) => {
      const placeholders = chunk.map(() => '?').join(',');
      for (const row of this.db
        .prepare(`SELECT conversation_id,source_conversation_id,root_conversation_id,materialized_native_session_id,materialized_runtime_directory,materialized_source_session_id FROM conversation_forks WHERE conversation_id IN (${placeholders})`)
        .all(...chunk)) {
        forksById.set(String(row.conversation_id), {
          source_conversation_id: String(row.source_conversation_id),
          root_conversation_id: String(row.root_conversation_id),
          materialized:
            typeof row.materialized_native_session_id === 'string' &&
            row.materialized_native_session_id.length > 0 &&
            typeof row.materialized_runtime_directory === 'string' &&
            row.materialized_runtime_directory.length > 0 &&
            typeof row.materialized_source_session_id === 'string' &&
            row.materialized_source_session_id.length > 0,
        });
      }
      for (const row of this.db
        .prepare(`SELECT conversation_id,COUNT(*) AS n FROM conversation_branches WHERE conversation_id IN (${placeholders}) GROUP BY conversation_id`)
        .all(...chunk)) {
        branchCountById.set(String(row.conversation_id), Number(row.n));
      }
      for (const row of this.db
        .prepare(`SELECT conversation_id,read_at FROM conversation_reads WHERE conversation_id IN (${placeholders})`)
        .all(...chunk)) {
        if (row.read_at != null) readAtById.set(String(row.conversation_id), String(row.read_at));
      }
      for (const row of this.db
        .prepare(`SELECT conversation_id,target_session_id,delivered_session_id FROM conversation_interjections WHERE conversation_id IN (${placeholders}) AND status='unknown'`)
        .all(...chunk)) {
        const convId = String(row.conversation_id);
        let list = unknownInterjectionsByConv.get(convId);
        if (!list) {
          list = [];
          unknownInterjectionsByConv.set(convId, list);
        }
        list.push(row);
      }
      for (const row of this.db
        .prepare(`SELECT conversation_id,error_json FROM conversation_approval_continuations WHERE conversation_id IN (${placeholders}) AND state='not_started' ORDER BY created_at DESC`)
        .all(...chunk)) {
        const convId = String(row.conversation_id);
        if (!approvalErrorById.has(convId)) approvalErrorById.set(convId, row.error_json);
      }
      if (this.background) {
        for (const row of this.db
          .prepare(`SELECT DISTINCT conversation_id FROM conversation_background_continuations WHERE conversation_id IN (${placeholders})`)
          .all(...chunk)) {
          backgroundIds.add(String(row.conversation_id));
        }
      }
    });
    const lastIds: string[] = [];
    for (const id of ids) {
      const last = pathsByConv.get(id)?.at(-1);
      if (last) lastIds.push(String(last.id));
    }
    const timingRows = this.timings.loadRows(lastIds);
    const profileCache = new Map<string, ConversationAgentProfile | null>();
    const now = new Date().toISOString();
    return rows.map((row) => {
      const id = String(row.id);
      const settings: ConversationSettings = row.settings_json
        ? JSON.parse(String(row.settings_json))
        : conversationSettingsSchema.parse({});
      const profileId = String(row.agent_profile_id);
      let profile = profileCache.get(profileId);
      if (profile === undefined) {
        profile = this.profile(row);
        profileCache.set(profileId, profile);
      }
      if (!settings.native_controls && settings.authorization.permission_mode && profile)
        settings.native_controls = defaultNativeControls(
          profile.provider,
          settings.authorization.permission_mode,
        );
      const fork = forksById.get(id) ?? null;
      const forked = !!fork;
      const path = pathsByConv.get(id) ?? [];
      const last = path.at(-1);
      const lastSession = this.lastSessionAfterAgentHandoff(path);
      // Only hydrate full session state when stored status is 'unknown' (preserving
      // legacy Claude compact status derivation) to avoid O(N) JSON parses.
      const session =
        last?.session_id && last.session_status === 'unknown'
          ? this.sessions.get(String(last.id))
          : null;
      const sessionStatus =
        session?.status ??
        (last?.session_id != null && last.session_status != null
          ? String(last.session_status)
          : undefined);
      const sessionUpdatedAt =
        session?.updated_at ??
        (last?.session_id != null && last.session_updated_at != null
          ? String(last.session_updated_at)
          : undefined);
      let state = sessionStatus ?? (last ? String(last.status) : 'empty');
      if (!activeStates.has(state) && this.hasUnknownBoundaryFromBatch(path, session, unknownInterjectionsByConv.get(id)))
        state = 'unknown';
      const active =
        !!last &&
        (this.pending.has(id) || this.sessions.live.has(String(last.id)) || activeStates.has(state));
      let timing: ConversationTiming | null = null;
      if (last) {
        const lastId = String(last.id);
        const cachedTiming = timingRows.get(lastId);
        const timingStatus = sessionStatus ?? String(last.status);
        const timingUpdated = sessionUpdatedAt ?? String(last.updated_at);
        timing = cachedTiming
          ? this.timings.fromRow(cachedTiming, String(last.created_at), timingStatus, timingUpdated, active, now)
          : this.timings.get(lastId, String(last.created_at), timingStatus, timingUpdated, active, now);
      }
      const readAt = readAtById.get(id);
      const displayStatus = state === 'succeeded' ? 'idle' : state;
      const completedAt = timing?.response_completed_at ?? null;
      const unread =
        !row.deleted_at &&
        !row.archived_at &&
        !!completedAt &&
        ['idle', 'failed'].includes(displayStatus) &&
        completedAt > String(readAt ?? row.created_at);
      const nativeState = profile?.provider === 'dsh' ? this.nativeControlState(path) : undefined;
      const nativePending = nativeState ? this.nativeControlPending(row, path, nativeState, settings) : undefined;
      const codexPermissions =
        profile?.provider === 'codex'
          ? codexPermissionState(this.db, path, settings, profile, (revision) =>
              this.profiles.matchesExecutionRevision(profile!, revision),
            )
          : undefined;
      return {
        id,
        project_id: String(row.project_id),
        checkout_id: row.checkout_id ? String(row.checkout_id) : 'primary',
        checkout_generation: Number(row.checkout_generation ?? 1),
        agent_profile_id: profileId,
        expected_profile_revision:
          profile && !profile.archived_at
            ? profile.revision
            : Number(row.expected_profile_revision),
        agent_profile: profile,
        title: String(row.title),
        title_source: String(row.title_source) as Conversation['title_source'],
        revision: Number(row.revision),
        runtime_options: parse<InferenceOptions>(row.runtime_options_json, {}),
        settings,
        ...(nativeState ? { native_control_state: nativeState, native_control_pending: nativePending } : {}),
        ...(codexPermissions ? { codex_permission_state: codexPermissions } : {}),
        created_at: String(row.created_at),
        updated_at: String(row.updated_at),
        last_activity_at: last ? String(last.created_at) : String(row.created_at),
        turn_count: path.length,
        branch_id: branchHeadById.get(id) ?? null,
        branch_count: branchCountById.get(id) ?? 0,
        forked,
        native_fork_pending: forked && !fork?.materialized && !!this.pendingForkSource(id, path),
        fork_parent_id: fork?.source_conversation_id ?? null,
        fork_root_id: fork?.root_conversation_id ?? null,
        background_resume_state: backgroundIds.has(id) ? (this.background?.state(id) ?? null) : null,
        usage_limit_continue_state:
          !row.deleted_at && !row.archived_at && displayStatus === 'failed'
            ? (this.usageLimitContinue?.state(id) ?? null)
            : null,
        active_session_id: active ? String(last!.id) : null,
        last_session_id: lastSession ? String(lastSession.id) : null,
        status: displayStatus,
        ...(displayStatus === 'unknown' ? { context_recovery: this.contextRecovery(id) } : {}),
        response_completed_at: timing?.response_completed_at ?? null,
        cleanup_pending: timing?.cleanup_pending ?? false,
        unread,
        attention:
          displayStatus === 'awaiting_approval'
            ? 'input'
            : unread && displayStatus === 'failed'
              ? 'failed'
              : 'none',
        archived: !!row.archived_at,
        archived_at: row.archived_at ? String(row.archived_at) : null,
        deleted: !!row.deleted_at,
        deleted_at: row.deleted_at ? String(row.deleted_at) : null,
        approval_resume_error: parse(approvalErrorById.get(id), null),
        swarm_activity: swarmActivityByConvId.get(id) ?? null,
        call_activity: callActivityByConvId.get(id) ?? null,
      };
    });
  }
  /**
   * A settled cancelled/failed turn launched with `resume_from` may never have
   * persisted its own native_session_id (e.g. hard-stopped before a worker
   * context frame was observed). Follow only its accepted same-conversation,
   * same-runtime `resume_from` binding; never cross a context reset, fork,
   * mismatch, or cleared backup runtime directory.
   */
  private retainedResumedContext(conversationId: string, session: Session): Session | null {
    if (session.native_session_id || !['cancelled', 'failed'].includes(session.status)) return null;
    if (
      session.result?.stop_reason === 'native_session_mismatch' ||
      session.result?.error?.code === 'NATIVE_SESSION_MISMATCH'
    )
      return null;
    const saved = this.db.prepare('SELECT * FROM agent_sessions WHERE id=?').get(session.id);
    if (!saved || typeof saved.runtime_directory !== 'string') return null;
    const branchIds = this.branchStore.ids(conversationId);
    const branchReset = new Set(
      this.db
        .prepare('SELECT id FROM conversation_turns WHERE conversation_id=? AND context_reset=1')
        .all(conversationId)
        .map((row) => String(row.id)),
    );
    const visited = new Set<string>([session.id]);
    let curId = session.id;
    let curRow: Row = saved;
    for (let depth = 0; depth < 100; depth++) {
      const curTurn = this.db
        .prepare('SELECT * FROM conversation_turns WHERE id=? AND conversation_id=?')
        .get(curId, conversationId);
      if (!curTurn || curTurn.context_reset) return null;
      const curContext = this.turnContext(curTurn);
      if (!curContext?.resume_from || curContext.fork_from || curContext.new_context) return null;
      const curReq = parse<{ resume_from?: string; fork_from?: unknown }>(curRow.request_json, {});
      if (curReq.resume_from !== curContext.resume_from || curReq.fork_from) return null;
      const priorId = curContext.resume_from;
      if (visited.has(priorId)) return null;
      visited.add(priorId);
      const priorTurn = this.db
        .prepare('SELECT * FROM conversation_turns WHERE id=? AND conversation_id=?')
        .get(priorId, conversationId);
      if (!priorTurn || Number(priorTurn.sequence) >= Number(curTurn.sequence)) return null;
      const priorAt = branchIds.indexOf(priorId),
        curAt = branchIds.indexOf(curId);
      if (priorAt >= 0 && curAt > priorAt) {
        for (const id of branchIds.slice(priorAt + 1, curAt + 1)) {
          if (branchReset.has(id)) return null;
        }
      }
      const priorRow = this.db.prepare('SELECT * FROM agent_sessions WHERE id=?').get(priorId);
      const priorSession = this.session(priorId);
      if (
        !priorRow ||
        !priorSession ||
        this.sessions.live.has(priorId) ||
        !resumable.has(priorSession.status) ||
        priorSession.result?.stop_reason === 'native_session_mismatch' ||
        priorSession.result?.error?.code === 'NATIVE_SESSION_MISMATCH' ||
        priorRow.project_id !== curRow.project_id ||
        priorRow.node_id !== curRow.node_id ||
        priorRow.provider !== curRow.provider ||
        typeof priorRow.runtime_directory !== 'string' ||
        priorRow.runtime_directory !== curRow.runtime_directory ||
        (priorRow.node_runtime_hash ?? null) !== (curRow.node_runtime_hash ?? null)
      )
        return null;
      if (priorSession.native_session_id) return priorSession;
      if (!['cancelled', 'failed'].includes(priorSession.status)) return null;
      curId = priorId;
      curRow = priorRow;
    }
    return null;
  }
  /**
   * Find the last usable native context on this branch. A failed control turn
   * may be durably recorded without starting a provider process; it must not
   * hide the preceding native session from a retry.
   */
  private sessionMatchesConversationProfile(session: Session, conversationId: string): boolean {
    const convProfileId = String(this.row(conversationId).agent_profile_id);
    const rawReqJson = (session as unknown as { request_json?: unknown }).request_json;
    const sessionProfileId =
      session.agent_profile?.profile_id ??
      (typeof rawReqJson === 'string'
        ? parse<{ agent_profile_id?: string } | null>(rawReqJson, null)?.agent_profile_id
        : undefined);
    if (sessionProfileId && sessionProfileId !== convProfileId) return false;
    return true;
  }
  private latestNativeContext(id: string): Session | null {
    const forked = this.db.prepare('SELECT 1 FROM conversation_forks WHERE conversation_id=?').get(id);
    for (const row of [...this.pathRows(id)].reverse()) {
      if (row.kind === 'agent_handoff') return null;
      // Source history must be forked before it becomes this chat's own runtime.
      if (forked && String(row.conversation_id) !== id) continue;
      const session = this.session(String(row.id));
      if (
        row.kind === 'compact' &&
        row.compact_mode === 'crossnode_cc' &&
        (session?.status ?? String(row.status)) === 'succeeded'
      ) {
        return null;
      }
      if (!session) continue;
      if (!this.sessionMatchesConversationProfile(session, id)) return null;
      if (session.native_session_id && resumable.has(session.status)) return session;
      const retained = this.retainedResumedContext(id, session);
      if (retained) return retained;
      if (
        session.result?.model_started === false &&
        ['failed', 'cancelled'].includes(session.status)
      )
        continue;
      return null;
    }
    return null;
  }
  /** A failed pre-launch attempt does not consume the inherited fork boundary. */
  private pendingForkSource(id: string, rows: Row[]): Session | null {
    for (const row of [...rows].reverse()) {
      const session = this.session(String(row.id));
      if (String(row.conversation_id) === id) {
        if (row.context_reset || session?.native_session_id ||
          (session && session.result?.model_started !== false) ||
          activeStates.has(String(row.status)) || row.status === 'unknown') return null;
        continue;
      }
      if (session?.native_session_id && resumable.has(session.status)) return session;
      if (row.context_reset || (session && session.result?.model_started !== false)) return null;
    }
    return null;
  }
  /** Compare legacy hashes without changing their persisted authority or waking stopped work. */
  matchesContinuationBinding(chat: Conversation, saved: string, binding: (chat: Conversation) => string): boolean {
    if (binding(chat) === saved) return true;
    if (!chat.agent_profile || chat.agent_profile.archived_at) return false;
    const current = this.profiles.get(chat.agent_profile_id);
    if (!this.profiles.matchesExecutionRevision(current, chat.expected_profile_revision)) return false;
    const revisions = this.profiles.executionCompatibleRevisions(current);
    const matches = (expected: number, actual: number) => binding({
      ...chat, expected_profile_revision: expected,
      agent_profile: { ...chat.agent_profile!, revision: actual },
    }) === saved;
    // Normally both revisions matched when captured. Older DTOs exposed the
    // persisted expected revision beside the newer actual display revision.
    for (const revision of revisions) if (matches(revision, revision)) return true;
    const expected = Number(this.row(chat.id).expected_profile_revision);
    if (revisions.includes(expected)) for (const actual of revisions)
      if (expected !== actual && matches(expected, actual)) return true;
    return false;
  }
  private recoveryPath(id: string): Row[] {
    const rows = this.pathRows(id, true);
    let start = 0;
    for (let index = 0; index < rows.length; index++)
      if (this.isContextBoundaryRow(rows[index]!)) start = index;
    return rows.slice(start);
  }

  private contextRecovery(id: string): { available: boolean; reason?: string } {
    const rows = this.recoveryPath(id);
    if (this.interjections.hasUncertain(id, rows.map(row => String(row.id))))
      return { available: false, reason: 'uncertain_input' };
    const unknown = rows.filter(row => row.session_status === 'unknown' || (!row.session_id && row.status === 'unknown'));
    if (!unknown.length) return { available: false, reason: 'native_context_unavailable' };
    for (const row of unknown) {
      if (!row.session_id) return { available: false, reason: 'native_context_unavailable' };
      const candidate = this.sessions.recoveryEligibility(String(row.id));
      if (!candidate.available) return candidate;
    }
    return { available: true };
  }

  /** Only an explicit owner message calls this; reads and automatic continuations never do. */
  private async recoverInterruptedContext(conversation: Conversation, host: Host): Promise<Conversation> {
    const rows = this.recoveryPath(conversation.id);
    const ids = rows.map(row => String(row.id));
    const unknown = rows.filter(row => row.session_status === 'unknown' || (!row.session_id && row.status === 'unknown'));
    if (!unknown.length || unknown.some(row => !row.session_id))
      fail('SESSION_RECOVERY_REQUIRES_REVIEW', '原会话仍有未核实的输入或上下文记录，请核对后继续。历史记录已保留。');
    this.branchMutations.add(conversation.id);
    try {
      const prepared = [];
      for (const row of unknown) prepared.push(await this.sessions.prepareInterruptedRecovery(String(row.id), host,
        this.interjections.hasUncertain(conversation.id, ids)));
      this.assertWritable(this.row(conversation.id));
      if (Number(this.row(conversation.id).revision) !== conversation.revision ||
          canonical(this.recoveryPath(conversation.id).map(row => String(row.id))) !== canonical(ids))
        fail('VERSION_CONFLICT', '核对期间会话分支或设置发生变化，请重试续接。');
      if (this.interjections.hasUncertain(conversation.id, ids) || this.interjections.hasOutstanding(conversation.id))
        fail('SESSION_RECOVERY_REQUIRES_REVIEW', '仍有排队或投递未确认的输入，请处理后继续。原上下文已保留。');
      const now = new Date().toISOString();
      this.db.exec('SAVEPOINT conversation_interrupted_recovery');
      try {
        for (const recovery of prepared) {
          const error = this.sessions.commitInterruptedRecovery(recovery, host, now);
          this.db.prepare('UPDATE conversation_turns SET status=?,error_json=?,updated_at=? WHERE id=?').run(
            'failed', JSON.stringify(error), now, recovery.session_id);
          this.timings.observe(recovery.session_id, 'session.cleaned_up', {}, false, now);
          this.db.prepare('UPDATE conversation_turn_timing SET response_status=? WHERE session_id=?').run('failed', recovery.session_id);
          this.db.prepare('INSERT OR IGNORE INTO conversation_background_observed_sessions(source_session_id) VALUES(?)').run(recovery.session_id);
        }
        // Restoring usability must not make old approvals or background intents eligible again.
        this.db.prepare(`INSERT INTO conversation_auto_resume_boundaries(conversation_id,through_sequence,restored_at)
          SELECT ?,COALESCE(MAX(sequence),0),? FROM conversation_turns WHERE conversation_id=?
          ON CONFLICT(conversation_id) DO UPDATE SET through_sequence=MAX(through_sequence,excluded.through_sequence),restored_at=excluded.restored_at`)
          .run(conversation.id, now, conversation.id);
        this.db.prepare(`UPDATE conversation_background_continuations SET state='cancelled',reason='CONTEXT_INTERRUPTED_RECOVERED',updated_at=?
          WHERE conversation_id=? AND state IN ('waiting','preparing')`).run(now, conversation.id);
        this.db.prepare('UPDATE conversations SET revision=revision+1,updated_at=? WHERE id=?').run(now, conversation.id);
        this.db.exec('RELEASE conversation_interrupted_recovery');
      } catch (error) {
        this.db.exec('ROLLBACK TO conversation_interrupted_recovery');
        this.db.exec('RELEASE conversation_interrupted_recovery');
        throw error;
      }
      const recovered = this.get(conversation.id);
      this.ports.event?.('conversation.interruption_recovered', { project_id: conversation.project_id,
        conversation_id: conversation.id, revision: recovered.revision });
      return recovered;
    } finally { this.branchMutations.delete(conversation.id); }
  }

  /** Reconciles an interrupted host conversation when the owner explicitly dispatches a Swarm turn. */
  async recoverInterruptedContextIfAvailable(id: string): Promise<void> {
    const conversation = this.get(id);
    if (conversation.status !== 'unknown' || !conversation.context_recovery?.available) return;
    const host = this.ports.host(conversation.project_id);
    if (host.closed || host.maintenance) return;
    try {
      await this.recoverInterruptedContext(conversation, host);
    } catch {
      // Never block an explicit Swarm coordinator dispatch if an unrelated pending check rejects.
    }
  }

  get(id: string): Conversation {
    const row = this.row(id);
    const settings = parse<ConversationSettings>(
      row.settings_json,
      conversationSettingsSchema.parse({}),
    );
    const profile = this.profile(row);
    if (!settings.native_controls && settings.authorization.permission_mode && profile)
      settings.native_controls = defaultNativeControls(
        profile.provider,
        settings.authorization.permission_mode,
      );
    const fork = this.forks.get(id), forked = !!fork;
    const path = this.pathRows(id, true),
      last = path.at(-1);
    const lastSession = this.lastSessionAfterAgentHandoff(path);
    // Only hydrate full session state when stored status is 'unknown' (preserving
    // legacy Claude compact status derivation) to avoid overflow-page reads and JSON parses.
    const session =
      last?.session_id && last.session_status === 'unknown'
        ? this.sessions.get(String(last.id))
        : null;
    const sessionStatus =
      session?.status ??
      (last?.session_id != null && last.session_status != null
        ? String(last.session_status)
        : undefined);
    const sessionUpdatedAt =
      session?.updated_at ??
      (last?.session_id != null && last.session_updated_at != null
        ? String(last.session_updated_at)
        : undefined);
    let state = sessionStatus ?? (last ? String(last.status) : 'empty');
    if (!activeStates.has(state) && this.hasUnknownBoundary(id, path, session)) state = 'unknown';
    const active =
      !!last &&
      (this.pending.has(id) || this.sessions.live.has(String(last.id)) || activeStates.has(state));
    const timing = last
      ? this.timings.get(
          String(last.id),
          String(last.created_at),
          sessionStatus ?? String(last.status),
          sessionUpdatedAt ?? String(last.updated_at),
          active,
        )
      : null;
    const readAt = this.db
      .prepare('SELECT read_at FROM conversation_reads WHERE conversation_id=?')
      .get(id)?.read_at;
    const displayStatus = state === 'succeeded' ? 'idle' : state;
    const completedAt = timing?.response_completed_at ?? null;
    const unread =
      !row.deleted_at &&
      !row.archived_at &&
      !!completedAt &&
      ['idle', 'failed'].includes(displayStatus) &&
      completedAt > String(readAt ?? row.created_at);
    const nativeState = profile?.provider === 'dsh' ? this.nativeControlState(path) : undefined;
    const nativePending = nativeState ? this.nativeControlPending(row,path,nativeState,settings) : undefined;
    const codexPermissions = profile?.provider==='codex' ? codexPermissionState(this.db,path,settings,profile,
      revision=>this.profiles.matchesExecutionRevision(profile,revision)) : undefined;
    return {
      id,
      project_id: String(row.project_id),
      checkout_id: row.checkout_id ? String(row.checkout_id) : 'primary',
      checkout_generation: Number(row.checkout_generation ?? 1),
      agent_profile_id: String(row.agent_profile_id),
      // Active agent profiles apply their latest configuration automatically without
      // forcing manual per-conversation confirmation.
      expected_profile_revision: profile && !profile.archived_at
        ? profile.revision : Number(row.expected_profile_revision),
      agent_profile: profile,
      title: String(row.title),
      title_source: String(row.title_source) as Conversation['title_source'],
      revision: Number(row.revision),
      runtime_options: parse<InferenceOptions>(row.runtime_options_json, {}),
      settings,
      ...(nativeState ? {native_control_state:nativeState,native_control_pending:nativePending} : {}),
      ...(codexPermissions ? {codex_permission_state:codexPermissions} : {}),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
      last_activity_at: last ? String(last.created_at) : String(row.created_at),
      turn_count: path.length,
      branch_id: this.branchStore.currentId(id),
      branch_count: this.branchStore.count(id),
      forked,
      native_fork_pending: forked && !this.forks.materialized(id) && !!this.pendingForkSource(id, path),
      fork_parent_id: fork?.source_conversation_id ?? null,
      fork_root_id: fork?.root_conversation_id ?? null,
      background_resume_state: this.background?.state(id) ?? null,
      usage_limit_continue_state:
        !row.deleted_at && !row.archived_at && displayStatus === 'failed'
          ? (this.usageLimitContinue?.state(id) ?? null)
          : null,
      active_session_id: active ? String(last!.id) : null,
      last_session_id: lastSession ? String(lastSession.id) : null,
      status: displayStatus,
      ...(displayStatus === 'unknown' ? { context_recovery: this.contextRecovery(id) } : {}),
      response_completed_at: timing?.response_completed_at ?? null,
      cleanup_pending: timing?.cleanup_pending ?? false,
      unread,
      attention:
        displayStatus === 'awaiting_approval'
          ? 'input'
          : unread && displayStatus === 'failed'
            ? 'failed'
            : 'none',
      archived: !!row.archived_at,
      archived_at: row.archived_at ? String(row.archived_at) : null,
      deleted: !!row.deleted_at,
      deleted_at: row.deleted_at ? String(row.deleted_at) : null,
      approval_resume_error: parse(
        this.db
          .prepare(
            "SELECT error_json FROM conversation_approval_continuations WHERE conversation_id=? AND state='not_started' ORDER BY created_at DESC LIMIT 1",
          )
          .get(id)?.error_json,
        null,
      ),
      swarm_activity: this.loadSwarmActivity([id]).get(id) ?? null,
      call_activity: this.loadCallActivity([id]).get(id) ?? null,
    };
  }
  markRead(input: unknown): { read_at: string } {
    const { conversation_id } = conversationProcedures['conversations.mark_read'].parse(input);
    this.row(conversation_id);
    const read_at = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO conversation_reads(conversation_id,read_at) VALUES(?,?)
         ON CONFLICT(conversation_id) DO UPDATE SET read_at=excluded.read_at`,
      )
      .run(conversation_id, read_at);
    return { read_at };
  }
  private swarmMemberSessionsForConversation(conversationId: string): Array<{
    session_id: string;
    swarm_id: string;
    member_name: string;
    created_at: string;
    updated_at: string;
  }> {
    try {
      return this.db
        .prepare(
          `SELECT sms.session_id, sms.swarm_id, sms.member_name, sms.created_at, sms.updated_at
           FROM swarm_member_sessions sms
           JOIN swarms sw ON sw.id = sms.swarm_id
           WHERE sw.host_conversation_id = ?
           ORDER BY sms.created_at ASC, sms.session_id ASC`,
        )
        .all(conversationId)
        .map((row) => ({
          session_id: String(row.session_id),
          swarm_id: String(row.swarm_id),
          member_name: String(row.member_name),
          created_at: String(row.created_at),
          updated_at: String(row.updated_at),
        }));
    } catch {
      /* swarms / swarm_member_sessions tables may not exist in minimal unit-test DBs. */
      return [];
    }
  }
  private resolveSwarmChangeScopes(conversationId: string, visible: Row[]) {
    const swarmRows = this.swarmMemberSessionsForConversation(conversationId);
    const memberBySessionId = new Map<string, string>();
    const workerSessionsByTurn = new Map<string, ChangeSession[]>();
    if (!swarmRows.length) {
      return { visibleSwarmRows: swarmRows, workerSessionsByTurn, memberBySessionId };
    }
    const swarmIdBySessionId = new Map<string, string>();
    const swarmCreatedAtBySessionId = new Map<string, string>();
    for (const row of swarmRows) {
      memberBySessionId.set(row.session_id, row.member_name);
      swarmIdBySessionId.set(row.session_id, row.swarm_id);
      swarmCreatedAtBySessionId.set(row.session_id, row.created_at);
    }
    // pathRows(id, true) omits context_json to keep summary queries lean for non-Swarm
    // chats; load own turn context_json once here only when this chat hosts a Swarm.
    const allOwnTurns = this.db
      .prepare('SELECT id,context_json,created_at FROM conversation_turns WHERE conversation_id=? ORDER BY sequence ASC')
      .all(conversationId);
    const ownTurnIds = new Set<string>();
    const ownContextById = new Map<string, string | null>();
    for (const row of allOwnTurns) {
      const id = String(row.id);
      ownTurnIds.add(id);
      ownContextById.set(id, row.context_json == null ? null : String(row.context_json));
    }
    const visibleSwarmIds = new Set<string>();
    const visibleTurnIds = new Set<string>();
    const epochsBySwarm = new Map<string, Array<{ startAt: string; turns: Array<{ id: string; createdAt: string }> }>>();
    for (const turn of visible) {
      if (turn.conversation_id !== conversationId) continue;
      const turnId = String(turn.id);
      visibleTurnIds.add(turnId);
      const createdAt = String(turn.created_at ?? '');
      const ctx = parse<Record<string, any>>(turn.context_json ?? ownContextById.get(turnId), {});
      const meta = ctx?.swarm && typeof ctx.swarm === 'object' ? (ctx.swarm as Record<string, unknown>) : null;
      const swarmId =
        typeof meta?.swarm_id === 'string' && meta.swarm_id
          ? meta.swarm_id
          : swarmIdBySessionId.get(turnId);
      if (!swarmId) continue;
      visibleSwarmIds.add(swarmId);
      let list = epochsBySwarm.get(swarmId);
      if (!list) {
        list = [];
        epochsBySwarm.set(swarmId, list);
      }
      const phase = meta?.phase === 'dispatch' || meta?.phase === 'report' ? meta.phase : null;
      if (phase === 'dispatch' || list.length === 0) {
        list.push({ startAt: createdAt, turns: [{ id: turnId, createdAt }] });
      } else {
        list[list.length - 1]!.turns.push({ id: turnId, createdAt });
      }
    }
    const hasBranchHead = Boolean(
      this.db
        .prepare('SELECT 1 FROM conversation_branch_heads WHERE conversation_id=?')
        .get(conversationId),
    );
    const hiddenCutoffBySwarm = new Map<string, string>();
    if (hasBranchHead && visibleSwarmIds.size > 0) {
      const lastVisibleAtBySwarm = new Map<string, string>();
      for (const [swarmId, epochs] of epochsBySwarm) {
        const lastTurn = epochs[epochs.length - 1]?.turns.at(-1);
        if (lastTurn) lastVisibleAtBySwarm.set(swarmId, lastTurn.createdAt);
      }
      for (const turn of allOwnTurns) {
        const turnId = String(turn.id);
        if (visibleTurnIds.has(turnId)) continue;
        const ctx = parse<Record<string, any>>(turn.context_json, {});
        const meta = ctx?.swarm && typeof ctx.swarm === 'object' ? (ctx.swarm as Record<string, unknown>) : null;
        const swarmId =
          typeof meta?.swarm_id === 'string' && meta.swarm_id
            ? meta.swarm_id
            : swarmIdBySessionId.get(turnId);
        if (!swarmId || !visibleSwarmIds.has(swarmId)) continue;
        const turnCreatedAt = String(turn.created_at ?? '');
        const smsCreatedAt = swarmCreatedAtBySessionId.get(turnId);
        const cutoffAt =
          smsCreatedAt && smsCreatedAt < turnCreatedAt ? smsCreatedAt : turnCreatedAt;
        const lastVisibleAt = lastVisibleAtBySwarm.get(swarmId) ?? '';
        if (turnCreatedAt > lastVisibleAt) {
          const prev = hiddenCutoffBySwarm.get(swarmId);
          if (!prev || cutoffAt < prev) hiddenCutoffBySwarm.set(swarmId, cutoffAt);
        }
      }
    }
    const visibleSwarmRows = hasBranchHead
      ? swarmRows.filter((row) => {
          if (ownTurnIds.has(row.session_id)) return visibleTurnIds.has(row.session_id);
          if (!visibleSwarmIds.has(row.swarm_id)) return false;
          const cutoff = hiddenCutoffBySwarm.get(row.swarm_id);
          return !cutoff || row.created_at < cutoff;
        })
      : swarmRows;
    for (const [swarmId, epochs] of epochsBySwarm) {
      const workers = visibleSwarmRows.filter(
        (row) => row.swarm_id === swarmId && row.member_name !== 'coordinator',
      );
      if (!workers.length) continue;
      for (let i = 0; i < epochs.length; i++) {
        const epoch = epochs[i]!;
        const windowStart = i === 0 ? '' : epoch.startAt;
        const windowEnd = epochs[i + 1]?.startAt ?? null;
        const terminalTurnId = epoch.turns[epoch.turns.length - 1]!.id;
        const matched = workers
          .filter(
            (worker) =>
              worker.created_at >= windowStart &&
              (windowEnd === null || worker.created_at < windowEnd),
          )
          .map((worker): ChangeSession => ({ id: worker.session_id, member_id: worker.member_name }));
        if (!matched.length) continue;
        const existing = workerSessionsByTurn.get(terminalTurnId);
        if (existing) existing.push(...matched);
        else workerSessionsByTurn.set(terminalTurnId, matched);
      }
    }
    return { visibleSwarmRows, workerSessionsByTurn, memberBySessionId };
  }
  private changeSessions(conversationId: string, sessionId?: string) {
    const conversation = this.row(conversationId);
    const visible = this.pathRows(conversationId, true);
    const { visibleSwarmRows, workerSessionsByTurn, memberBySessionId } =
      this.resolveSwarmChangeScopes(conversationId, visible);
    if (sessionId) {
      const isVisibleTurn = visible.some((turn) => turn.id === sessionId);
      const matchedSwarm = visibleSwarmRows.find((row) => row.session_id === sessionId);
      if (!isVisibleTurn && !matchedSwarm)
        fail('SCOPE_DENIED', 'This execution does not belong to the visible conversation branch.');
      if (isVisibleTurn) {
        const memberId = memberBySessionId.get(sessionId);
        const sessions: ChangeSession[] = [
          { id: sessionId, ...(memberId ? { member_id: memberId } : {}) },
          ...(workerSessionsByTurn.get(sessionId) ?? []),
        ];
        return { projectId: String(conversation.project_id), sessions };
      }
      return {
        projectId: String(conversation.project_id),
        sessions: [{ id: matchedSwarm!.session_id, member_id: matchedSwarm!.member_name }],
      };
    }
    // Inherited fork history is readable on its reply, but is not this chat's new work.
    const byId = new Map<string, ChangeSession>();
    for (const turn of visible) {
      if (turn.conversation_id !== conversationId) continue;
      const turnId = String(turn.id);
      const memberId = memberBySessionId.get(turnId);
      byId.set(turnId, { id: turnId, ...(memberId ? { member_id: memberId } : {}) });
    }
    for (const row of visibleSwarmRows) {
      if (!byId.has(row.session_id)) {
        byId.set(row.session_id, { id: row.session_id, member_id: row.member_name });
      }
    }
    return { projectId: String(conversation.project_id), sessions: [...byId.values()] };
  }
  changesSummary(input: unknown) {
    const {conversation_id, session_id} = conversationProcedures['conversations.changes_summary'].parse(input);
    const {projectId, sessions} = this.changeSessions(conversation_id, session_id);
    this.changes ??= new ConversationChanges(this.db, this.ports.host);
    return this.changes.summary(projectId, sessions);
  }
  changesDetail(input: unknown) {
    const {conversation_id, session_id, file_id} = conversationProcedures['conversations.changes_detail'].parse(input);
    const {projectId, sessions} = this.changeSessions(conversation_id, session_id);
    this.changes ??= new ConversationChanges(this.db, this.ports.host);
    return this.changes.detail(projectId, sessions, file_id);
  }
  releaseChangeCache(projectId?: string) {
    this.changes?.release(projectId);
  }
  unreadCounts(): Array<{ project_id: string; unread: number; attention: number }> {
    const rows = this.db
      .prepare('SELECT id,project_id,created_at FROM conversations WHERE deleted_at IS NULL AND archived_at IS NULL AND sidecar_of IS NULL')
      .all();
    if (!rows.length) return [];
    const ids = rows.map((row) => String(row.id));
    const { pathsByConv } = this.batchSummaryPaths(ids);
    const readAtById = new Map<string, string>();
    const unknownInterjectionsByConv = new Map<string, Row[]>();
    this.forEachChunk(ids, 200, (chunk) => {
      const placeholders = chunk.map(() => '?').join(',');
      for (const row of this.db
        .prepare(`SELECT conversation_id,read_at FROM conversation_reads WHERE conversation_id IN (${placeholders})`)
        .all(...chunk)) {
        if (row.read_at != null) readAtById.set(String(row.conversation_id), String(row.read_at));
      }
      for (const row of this.db
        .prepare(`SELECT conversation_id,target_session_id,delivered_session_id FROM conversation_interjections WHERE conversation_id IN (${placeholders}) AND status='unknown'`)
        .all(...chunk)) {
        const convId = String(row.conversation_id);
        let list = unknownInterjectionsByConv.get(convId);
        if (!list) {
          list = [];
          unknownInterjectionsByConv.set(convId, list);
        }
        list.push(row);
      }
    });
    const lastIds: string[] = [];
    for (const id of ids) {
      const last = pathsByConv.get(id)?.at(-1);
      if (last) lastIds.push(String(last.id));
    }
    const timingRows = this.timings.loadRows(lastIds);
    const now = new Date().toISOString();
    const counts = new Map<string, { unread: number; attention: number }>();
    for (const row of rows) {
      const id = String(row.id);
      const path = pathsByConv.get(id) ?? [];
      const last = path.at(-1);
      // Only hydrate full session state when stored status is 'unknown' (preserving
      // legacy Claude compact status derivation) to avoid O(N) JSON parses.
      const session =
        last?.session_id && last.session_status === 'unknown'
          ? this.sessions.get(String(last.id))
          : null;
      const sessionStatus =
        session?.status ??
        (last?.session_id !== null && last?.session_status !== undefined
          ? String(last.session_status)
          : undefined);
      const sessionUpdatedAt =
        session?.updated_at ??
        (last?.session_id !== null && last?.session_updated_at !== undefined
          ? String(last.session_updated_at)
          : undefined);
      let state = sessionStatus ?? (last ? String(last.status) : 'empty');
      if (
        !activeStates.has(state) &&
        this.hasUnknownBoundaryFromBatch(path, session, unknownInterjectionsByConv.get(id))
      )
        state = 'unknown';
      const active =
        !!last &&
        (this.pending.has(id) || this.sessions.live.has(String(last.id)) || activeStates.has(state));
      let completedAt: string | null = null;
      if (last) {
        const lastId = String(last.id);
        const cachedTiming = timingRows.get(lastId);
        const timingStatus = sessionStatus ?? String(last.status);
        const timingUpdated = sessionUpdatedAt ?? String(last.updated_at);
        const timing = cachedTiming
          ? this.timings.fromRow(cachedTiming, String(last.created_at), timingStatus, timingUpdated, active, now)
          : this.timings.get(lastId, String(last.created_at), timingStatus, timingUpdated, active, now);
        completedAt = timing.response_completed_at;
      }
      const displayStatus = state === 'succeeded' ? 'idle' : state;
      const readAt = readAtById.get(id);
      const unread =
        !!completedAt &&
        ['idle', 'failed'].includes(displayStatus) &&
        completedAt > String(readAt ?? row.created_at);
      const attention =
        displayStatus === 'awaiting_approval'
          ? 'input'
          : unread && displayStatus === 'failed'
            ? 'failed'
            : 'none';
      if (!unread && attention === 'none') continue;
      const projectId = String(row.project_id);
      const count = counts.get(projectId) ?? { unread: 0, attention: 0 };
      if (unread) count.unread++;
      if (attention !== 'none') count.attention++;
      counts.set(projectId, count);
    }
    return [...counts].map(([project_id, count]) => ({ project_id, ...count }));
  }
  list(input: unknown): Conversation[] {
    const { project_id, limit, before, include_archived } = conversationProcedures['conversations.list'].parse(input);
    if (project_id) this.ports.assertProject(project_id);
    const where: string[] = ['deleted_at IS NULL', 'sidecar_of IS NULL'],
      values: (string | number)[] = [];
    if (!include_archived) where.push('archived_at IS NULL');
    if (project_id) {
      where.push('project_id=?');
      values.push(project_id);
    }
    if (before) {
      const cursor = this.row(before);
      if (project_id && cursor.project_id !== project_id)
        fail('SCOPE_DENIED', 'Conversation cursor belongs to another project.');
      where.push('(created_at<? OR (created_at=? AND id<?))');
      values.push(String(cursor.created_at), String(cursor.created_at), before);
    }
    const rows = this.db
      .prepare(
        'SELECT * FROM conversations' +
          (where.length ? ' WHERE ' + where.join(' AND ') : '') +
          ' ORDER BY created_at DESC,id DESC LIMIT ?',
      )
      .all(...values, limit);
    return this.hydrateMany(rows);
  }
  listArchived(input: unknown): Conversation[] {
    const { project_id, limit, before } = conversationProcedures['conversations.list_archived'].parse(input);
    if (project_id) this.ports.assertProject(project_id);
    const where = ['archived_at IS NOT NULL', 'deleted_at IS NULL', 'sidecar_of IS NULL'];
    const values: (string | number)[] = [];
    if (project_id) {
      where.push('project_id=?');
      values.push(project_id);
    }
    if (before) {
      const cursor = this.db.prepare('SELECT * FROM conversations WHERE id=?').get(before);
      if (!cursor || !cursor.archived_at || cursor.deleted_at)
        fail('INVALID_CURSOR', 'This conversation is no longer archived. Reload the archive list.');
      if (project_id && cursor.project_id !== project_id)
        fail('SCOPE_DENIED', 'Conversation cursor belongs to another project.');
      where.push('(archived_at<? OR (archived_at=? AND id<?))');
      values.push(String(cursor.archived_at), String(cursor.archived_at), before);
    }
    const rows = this.db.prepare('SELECT * FROM conversations WHERE ' + where.join(' AND ') +
      ' ORDER BY archived_at DESC,id DESC LIMIT ?').all(...values, limit);
    return this.hydrateMany(rows);
  }
  listDeleted(input: unknown): Conversation[] {
    const { project_id, limit, before } =
      conversationProcedures['conversations.list_deleted'].parse(input);
    if (project_id) this.ports.assertProject(project_id);
    const where = ['deleted_at IS NOT NULL', 'sidecar_of IS NULL'];
    const values: (string | number)[] = [];
    if (project_id) {
      where.push('project_id=?');
      values.push(project_id);
    }
    if (before) {
      const cursor = this.row(before);
      if (project_id && cursor.project_id !== project_id)
        fail('SCOPE_DENIED', 'Conversation cursor belongs to another project.');
      if (!cursor.deleted_at)
        fail(
          'INVALID_CURSOR',
          'This recycle-bin cursor has been restored. Reload the deleted conversation list.',
        );
      where.push('(deleted_at<? OR (deleted_at=? AND id<?))');
      values.push(String(cursor.deleted_at), String(cursor.deleted_at), before);
    }
    const rows = this.db
      .prepare(
        'SELECT * FROM conversations WHERE ' +
          where.join(' AND ') +
          ' ORDER BY deleted_at DESC,id DESC LIMIT ?',
      )
      .all(...values, limit);
    return this.hydrateMany(rows);
  }
  /**
   * Read-only pre-validation matching `create()`. Callers that allocate side
   * effects (such as creating a Git worktree) run this first so profile or
   * settings rejections never leave orphan worktrees behind.
   */
  validateCreate(input: unknown): void {
    try {
      const args: Create = conversationProcedures['conversations.create'].parse(input),
        fingerprint = hash(canonical(args));
      const old = this.db.prepare('SELECT create_hash FROM conversations WHERE id=?').get(args.id);
      if (old) {
        if (old.create_hash !== fingerprint)
          fail('IDEMPOTENCY_CONFLICT', 'Conversation ID is bound to a different creation request.');
        return;
      }
      this.ports.assertProject(args.project_id);
      const profile = this.profiles.get(args.agent_profile_id);
      if (profile.archived_at) fail('AGENT_PROFILE_ARCHIVED', 'Choose an active Agent profile.');
      if (
        profile.revision !== args.expected_profile_revision &&
        !this.profiles.matchesExecutionRevision(profile, args.expected_profile_revision)
      )
        fail(
          'VERSION_CONFLICT',
          'The Agent profile changed. Reload it before creating this conversation.',
        );
      this.persistedSettings(
        args.settings ?? conversationSettingsSchema.parse({}),
        args.project_id,
        profile.provider,
      );
    } catch (error) {
      markRequestRejected(error);
      throw error;
    }
  }
  create(input: unknown, resolvedCheckout?: { id: string; generation: number }): Conversation {
    const args: Create = conversationProcedures['conversations.create'].parse(input),
      fingerprint = hash(canonical(args));
    const old = this.db.prepare('SELECT create_hash FROM conversations WHERE id=?').get(args.id);
    let settings: ConversationSettings | undefined;
    let profileRevision = args.expected_profile_revision;
    const checkoutId =
      resolvedCheckout?.id ??
      (args.work_location?.kind === 'existing_checkout'
        ? args.work_location.checkout_id
        : 'primary');
    const checkoutGeneration = resolvedCheckout?.generation ?? 1;
    try {
      if (old) {
        if (old.create_hash !== fingerprint)
          fail('IDEMPOTENCY_CONFLICT', 'Conversation ID is bound to a different creation request.');
      } else {
        this.ports.assertProject(args.project_id);
        const profile = this.profiles.get(args.agent_profile_id);
        if (profile.archived_at) fail('AGENT_PROFILE_ARCHIVED', 'Choose an active Agent profile.');
        if (profile.revision !== args.expected_profile_revision &&
          !this.profiles.matchesExecutionRevision(profile, args.expected_profile_revision))
          fail(
            'VERSION_CONFLICT',
            'The Agent profile changed. Reload it before creating this conversation.',
          );
        profileRevision = profile.revision;
        settings = this.persistedSettings(
          args.settings ?? conversationSettingsSchema.parse({}),
          args.project_id,
          profile.provider,
        );
      }
    } catch (error) {
      // Only validation before the first write proves that no conversation was created.
      // Failures while projecting an existing or newly inserted row remain uncertain.
      markRequestRejected(error);
      throw error;
    }
    if (old) return this.get(args.id);
    const now = new Date().toISOString();
    this.db
      .prepare(
        'INSERT INTO conversations(id,project_id,agent_profile_id,expected_profile_revision,title,title_source,revision,runtime_options_json,settings_json,create_hash,created_at,updated_at,checkout_id,checkout_generation) VALUES(?,?,?,?,?,?,1,?,?,?,?,?,?,?)',
      )
      .run(
        args.id,
        args.project_id,
        args.agent_profile_id,
        profileRevision,
        '新会话',
        'default',
        JSON.stringify(args.runtime_options ?? {}),
        JSON.stringify(settings),
        fingerprint,
        now,
        now,
        checkoutId,
        checkoutGeneration,
      );
    this.db
      .prepare('INSERT OR IGNORE INTO conversation_reads(conversation_id,read_at) VALUES(?,?)')
      .run(args.id, now);
    return this.get(args.id);
  }
  /**
   * Pre-validate that an empty conversation is eligible to lazily bind a fresh
   * Git worktree on its very first message send.
   */
  assertReadyForFirstWorktreeSend(conversationId: string, expectedRevision: number): Conversation {
    try {
      const conversation = this.get(conversationId);
      this.assertWritable(this.row(conversation.id));
      if (conversation.revision !== expectedRevision)
        fail('VERSION_CONFLICT', 'Conversation settings changed. Reload before sending.');
      if (conversation.active_session_id || this.pending.has(conversation.id))
        fail('BUSY', 'This conversation already has a turn in progress.');
      if (conversation.turn_count > 0 || conversation.checkout_id !== 'primary')
        fail(
          'INVALID_REQUEST',
          'A worktree can only be attached before the first message of a conversation.',
        );
      return conversation;
    } catch (error) {
      markRequestRejected(error);
      throw error;
    }
  }
  /** Bind a conversation to a checkout before its first turn is persisted. */
  bindCheckout(conversationId: string, checkout: { id: string; generation: number }): void {
    this.db
      .prepare('UPDATE conversations SET checkout_id=?,checkout_generation=? WHERE id=?')
      .run(checkout.id, checkout.generation, conversationId);
  }
  sidecarOf(id: string): string | null {
    const row = this.row(id);
    return row.sidecar_of == null ? null : String(row.sidecar_of);
  }
  /** Where a running reply currently ends; inputs and collaborator calls sent now are shown there. */
  captureDisplayAnchor(sessionId: string): InterjectionDisplayAnchor | undefined {
    this.flushLiveProjection(sessionId);
    const row = this.db.prepare('SELECT assistant_text,output_truncated FROM conversation_turns WHERE id=?').get(sessionId);
    if (!row) return;
    const output = this.assistantOutputs.read(sessionId, this.sessions.get(sessionId).status,
      String(row.assistant_text), !!row.output_truncated);
    const sequence = this.db.prepare('SELECT MAX(seq) AS seq FROM session_events WHERE session_id=?').get(sessionId)?.seq;
    return captureInterjectionDisplayAnchor(sessionId, output, typeof sequence === 'number' ? sequence : null);
  }
  activePathLastTurnId(conversationId: string): string | null {
    const last = this.pathRows(conversationId, true).at(-1);
    return last ? String(last.id) : null;
  }
  /**
   * Project a Swarm @coordinator turn into the host main conversation so user-facing
   * replies stream live and persist in conversation history without a DB migration.
   */
  attachSwarmCoordinatorTurn(input: {
    conversationId: string;
    sessionId: string;
    grantId: string;
    userText: string;
    swarm: ConversationTurnSwarmMeta;
    titleHint?: string;
    attachments?: Array<{ artifact_id: string }>;
    resumeFrom?: string | null;
    /** The coordinator starts a fresh native context instead of continuing the host's. */
    contextReset?: boolean;
  }): { parentSessionId: string | null } {
    let parentSessionId: string | null = null;
    let projectId = '';
    let revision = 1;
    let inserted = false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.row(input.conversationId);
      this.assertWritable(row);
      projectId = String(row.project_id);
      const existing = this.db
        .prepare('SELECT id, conversation_id, parent_session_id FROM conversation_turns WHERE id=?')
        .get(input.sessionId);
      if (existing) {
        if (String(existing.conversation_id) !== input.conversationId) {
          fail('IDEMPOTENCY_CONFLICT', 'Swarm coordinator turn ID belongs to another conversation.');
        }
        parentSessionId = existing.parent_session_id ? String(existing.parent_session_id) : null;
        revision = Number(row.revision);
        this.db.exec('COMMIT');
        return { parentSessionId };
      }
      parentSessionId = this.activePathLastTurnId(input.conversationId);
      const attachments =
        input.attachments && input.attachments.length > 0
          ? (() => {
              const artifactStore = new Artifacts(this.db);
              return input.attachments!.map(({ artifact_id }) => ({
                ...artifactStore.get(artifact_id, projectId),
                artifact_id,
              }));
            })()
          : [];
      const now = new Date().toISOString();
      const key = 'swarm_turn_' + input.sessionId;
      const requestHash = hash(
        canonical({
          swarm: input.swarm,
          sessionId: input.sessionId,
          userText: input.userText,
          attachments: (input.attachments ?? []).map((a) => a.artifact_id),
        }),
      );
      const reset = input.contextReset && !input.resumeFrom;
      const effectiveParent = reset ? null : input.resumeFrom ?? parentSessionId;
      const contextPayload: Record<string, unknown> = {
        ...(input.resumeFrom ? { resume_from: input.resumeFrom } : reset ? { new_context: true } : {}),
        swarm: input.swarm,
      };
      const checkoutId = row.checkout_id ? String(row.checkout_id) : 'primary';
      const checkoutGeneration = Number(row.checkout_generation ?? 1);
      this.branchStore.ensure(input.conversationId);
      this.db
        .prepare(
          `INSERT INTO conversation_turns(
             id,conversation_id,key,request_hash,text,status,grant_id,
             parent_session_id,context_reset,created_at,updated_at,
             attachments_json,context_json,kind,checkout_id,checkout_generation
           ) VALUES(?,?,?,?,?,'running',?,?,?,?,?,?,?,'message',?,?)`,
        )
        .run(
          input.sessionId,
          input.conversationId,
          key,
          requestHash,
          input.userText,
          input.grantId,
          effectiveParent,
          // A fresh coordinator context after existing history is a real context break.
          reset && parentSessionId ? 1 : 0,
          now,
          now,
          JSON.stringify(attachments),
          JSON.stringify(contextPayload),
          checkoutId,
          checkoutGeneration,
        );
      this.branchStore.append(input.conversationId, input.sessionId);
      const rawHint = (input.titleHint ?? input.userText)
        .trim()
        .replace(/^\/swarm\s+/i, '')
        .replace(/\s+/g, ' ')
        .trim();
      const autoTitle =
        row.title_source === 'default' && rawHint.length > 0
          ? [...rawHint].slice(0, 60).join('')
          : null;
      if (autoTitle) {
        this.db
          .prepare(
            "UPDATE conversations SET title=?,title_source='first_message',revision=revision+1,updated_at=? WHERE id=?",
          )
          .run(autoTitle, now, input.conversationId);
      } else {
        this.db
          .prepare('UPDATE conversations SET revision=revision+1,updated_at=? WHERE id=?')
          .run(now, input.conversationId);
      }
      revision = Number(this.row(input.conversationId).revision);
      inserted = true;
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    if (inserted) {
      this.cancelNativeTitleRetry(input.conversationId);
      this.ports.event?.('conversation.updated', {
        project_id: projectId,
        conversation_id: input.conversationId,
        revision,
      });
    }
    return { parentSessionId };
  }
  /** Cleanly fail an attached Swarm coordinator turn if launch fails before session creation. */
  failSwarmCoordinatorTurn(
    sessionId: string,
    error: { code: string; message: string },
  ): void {
    const row = this.db
      .prepare('SELECT id, conversation_id, status FROM conversation_turns WHERE id=?')
      .get(sessionId);
    if (!row) return;
    if (['succeeded', 'failed', 'cancelled'].includes(String(row.status))) return;
    const now = new Date().toISOString();
    const conversationId = String(row.conversation_id);
    this.db
      .prepare('UPDATE conversation_turns SET status=?, error_json=?, updated_at=? WHERE id=?')
      .run(
        'failed',
        JSON.stringify({
          code: String(error.code || 'SESSION_FAILED'),
          message: String(error.message || 'The Swarm coordinator turn failed.'),
        }),
        now,
        sessionId,
      );
    this.db
      .prepare(
        'UPDATE conversations SET revision=revision+1, updated_at=? WHERE id=? AND deleted_at IS NULL AND archived_at IS NULL',
      )
      .run(now, conversationId);
    const conv = this.db
      .prepare('SELECT project_id, revision FROM conversations WHERE id=?')
      .get(conversationId);
    if (conv) {
      this.ports.event?.('conversation.updated', {
        project_id: String(conv.project_id),
        conversation_id: conversationId,
        revision: Number(conv.revision),
      });
    }
  }
  listActiveTurnsForHost(conversationId: string) {
    const row = this.row(conversationId);
    const artifactStore = new Artifacts(this.db);
    return this.pathRows(conversationId).map((turn) => {
      const attachments: Array<{ artifact_id: string; name?: string; kind: string; mime_type?: string }> =
        parse<Array<{ artifact_id: string }>>(turn.attachments_json, []).flatMap((item) => {
          try {
            const info = artifactStore.get(item.artifact_id, String(row.project_id));
            return [{
              artifact_id: item.artifact_id,
              name: info.name,
              kind: info.kind,
              mime_type: info.mime_type,
            }];
          } catch {
            return [{ artifact_id: item.artifact_id, kind: 'file' }];
          }
        });
      return {
        id: String(turn.id),
        sequence: Number(turn.sequence),
        kind: String(turn.kind ?? 'message'),
        text: String(turn.text ?? ''),
        assistant_text: String(turn.assistant_text ?? ''),
        status: String(turn.status ?? 'preparing'),
        output_truncated: !!turn.output_truncated,
        created_at: String(turn.created_at),
        updated_at: String(turn.updated_at),
        grant_id: turn.grant_id ? String(turn.grant_id) : null,
        attachments,
      };
    });
  }
  listActiveContextArtifactIds(conversationId: string): string[] {
    try {
      const conv = this.get(conversationId);
      const ids = new Set<string>(conv.settings.authorization.artifact_ids);
      const history = this.pathRows(conversationId);
      const reset = history.findLastIndex((row) => !!row.context_reset);
      for (const turn of history.slice(Math.max(0, reset))) {
        for (const item of parse<Array<{ artifact_id?: string }>>(turn.attachments_json, [])) {
          if (typeof item?.artifact_id === 'string' && item.artifact_id.length > 0) {
            ids.add(item.artifact_id);
          }
        }
      }
      return [...ids];
    } catch {
      return [];
    }
  }
  createSidecar(input: {
    id: string;
    project_id: string;
    sidecar_of: string;
    agent_profile_id: string;
    expected_profile_revision: number;
    runtime_options?: InferenceOptions;
    settings?: ConversationSettings;
  }): Conversation {
    const hostRow = this.row(input.sidecar_of);
    if (hostRow.sidecar_of != null)
      fail('INVALID_REQUEST', 'Sidecar conversations cannot be nested.');
    if (String(hostRow.project_id) !== input.project_id)
      fail('SCOPE_DENIED', 'Sidecar conversation belongs to another project.');
    const old = this.db.prepare('SELECT id,sidecar_of FROM conversations WHERE id=?').get(input.id);
    if (old) {
      if (String(old.sidecar_of ?? '') !== input.sidecar_of)
        fail('IDEMPOTENCY_CONFLICT', 'Sidecar conversation ID belongs to another conversation.');
      return this.get(input.id);
    }
    this.ports.assertProject(input.project_id);
    const profile = this.profiles.get(input.agent_profile_id);
    if (profile.archived_at) fail('AGENT_PROFILE_ARCHIVED', 'Choose an active Agent profile.');
    if (
      profile.revision !== input.expected_profile_revision &&
      !this.profiles.matchesExecutionRevision(profile, input.expected_profile_revision)
    )
      fail('VERSION_CONFLICT', 'The Agent profile changed. Reload before creating this collaborator.');
    const settings = this.persistedSettings(
      input.settings ?? conversationSettingsSchema.parse({}),
      input.project_id,
      profile.provider,
    );
    const fingerprint = hash(canonical({ sidecar: true, ...input }));
    const now = new Date().toISOString();
    this.db
      .prepare(
        'INSERT INTO conversations(id,project_id,agent_profile_id,expected_profile_revision,title,title_source,revision,runtime_options_json,settings_json,create_hash,created_at,updated_at,sidecar_of,checkout_id,checkout_generation) VALUES(?,?,?,?,?,?,1,?,?,?,?,?,?,?,?)',
      )
      .run(
        input.id,
        input.project_id,
        input.agent_profile_id,
        profile.revision,
        profile.name,
        'default',
        JSON.stringify(input.runtime_options ?? {}),
        JSON.stringify(settings),
        fingerprint,
        now,
        now,
        input.sidecar_of,
        hostRow.checkout_id ? String(hostRow.checkout_id) : 'primary',
        Number(hostRow.checkout_generation ?? 1),
      );
    this.db
      .prepare('INSERT OR IGNORE INTO conversation_reads(conversation_id,read_at) VALUES(?,?)')
      .run(input.id, now);
    return this.get(input.id);
  }
  private persistedSettings(
    settings: ConversationSettings,
    projectId?: string,
    provider?: NativeProvider,
    previous?: ConversationSettings,
  ): ConversationSettings {
    // Extension previews are bound to each turn ID, never reuse a prior turn's hash.
    const { expected_extensions_hash, ...saved } = settings;
    // Old clients can change authorization while echoing unchanged native settings.
    if (
      provider &&
      previous &&
      saved.native_controls &&
      !saved.native_controls.codex_permissions &&
      canonical(saved.native_controls) === canonical(previous.native_controls) &&
      saved.authorization.permission_mode &&
      saved.authorization.permission_mode !== previous.authorization.permission_mode
    )
      saved.native_controls = {
        ...defaultNativeControls(provider, saved.authorization.permission_mode),
        ...(saved.native_controls.fast_mode !== undefined ? { fast_mode: saved.native_controls.fast_mode } : {}),
        ...(saved.native_controls.ultracode !== undefined ? { ultracode: saved.native_controls.ultracode } : {}),
        ...(saved.native_controls.output_style !== undefined ? { output_style: saved.native_controls.output_style } : {}),
        ...(saved.native_controls.advisor_model !== undefined ? { advisor_model: saved.native_controls.advisor_model } : {}),
      };

    if (provider && saved.native_controls) {
      saved.native_controls = resolveNativeControls(provider, saved.native_controls);
      if (saved.native_controls.permission_mode === 'plan') {
        saved.work_mode = 'plan';
        const prior = previous?.native_controls;
        const claudeModes = {
          ...(saved.native_controls.fast_mode !== undefined ? { fast_mode: saved.native_controls.fast_mode } : {}),
          ...(saved.native_controls.ultracode !== undefined ? { ultracode: saved.native_controls.ultracode } : {}),
          ...(saved.native_controls.output_style !== undefined ? { output_style: saved.native_controls.output_style } : {}),
          ...(saved.native_controls.advisor_model !== undefined ? { advisor_model: saved.native_controls.advisor_model } : {}),
        };
        const base =
          prior?.permission_mode && prior.permission_mode !== 'crossnode_read_only'
            ? prior
            : defaultNativeControls(provider, 'ask');
        saved.native_controls = { ...base, ...claudeModes };
        if (prior?.permission_mode && prior.permission_mode !== 'crossnode_read_only' && previous)
          saved.authorization = { ...previous.authorization };
      }
      if (!saved.native_controls.codex_permissions) saved.authorization = {
        ...saved.authorization,
        permission_mode: nativeBridgePermission(saved.native_controls, saved.authorization.permission_mode),
      };
    }
    const mode = saved.authorization.permission_mode;
    if (mode && projectId)
      return {
        ...saved,
        authorization: {
          ...saved.authorization,
          ...permissionAuthorization(
            mode,
            this.ports.host(projectId).config.command_profiles.map((p) => p.id),
          ),
        },
      };
    return saved;
  }
  update(input: unknown): Conversation {
    let committed = false;
    try {
      const args: Update = conversationProcedures['conversations.update'].parse(input),
        row = this.row(args.conversation_id);
      this.assertWritable(row);
      if (Number(row.revision) !== args.expected_revision)
        fail('VERSION_CONFLICT', 'Conversation settings changed. Reload before saving.');
      if (
        args.runtime_options !== undefined ||
        args.settings !== undefined ||
        args.dsh_control_selection !== undefined ||
        args.expected_profile_revision !== undefined
      )
        this.assertNoActiveTurnForUpdate(args.conversation_id);
      if (args.expected_profile_revision !== undefined) {
        const profile = this.profile(row);
        if (!profile || profile.archived_at)
          fail('AGENT_PROFILE_ARCHIVED', 'The Agent profile is unavailable.');
        if (profile.revision !== args.expected_profile_revision)
          fail('VERSION_CONFLICT', 'The Agent profile changed again.');
      }
      let title = String(row.title),
        source = String(row.title_source);
      if (args.title !== undefined) {
        if (args.title !== null) {
          title = args.title;
          source = 'manual';
        } else {
          const path = this.pathRows(args.conversation_id),
            last = path.at(-1);
          const validNative =
            last?.native_title &&
            last.native_title_session_id === this.session(String(last.id))?.native_session_id;
          title = validNative
            ? String(last!.native_title)
            : '新会话';
          source = validNative ? 'native' : 'default';
        }
      }
      const nativeState = this.profile(row)?.provider === 'dsh'
        ? this.nativeControlState(this.pathRows(args.conversation_id)) : undefined;
      let controlOverride = row.dsh_control_intent_override_json;
      if (nativeState && args.settings) {
        // The UI displays native command state. Re-selecting an old saved value
        // is still explicit intent, even when the settings JSON is unchanged.
        const previousOverride = parse<{native_session_id:string;through_sequence:number;intent:DshNativeControlState['intent'];fields?:string[]} | null>(
          row.dsh_control_intent_override_json,null);
        const latestSequence = Number(this.pathRows(args.conversation_id).at(-1)?.sequence ?? 0);
        const continuing = previousOverride?.native_session_id === nativeState.native_session_id && latestSequence <= previousOverride.through_sequence;
        const intent = {...(continuing ? previousOverride.intent : nativeState.intent)};
        const fields = new Set(continuing ? previousOverride.fields ?? [] : []);
        const supplied = (input as {settings?: Record<string, unknown>}).settings;
        const selected = args.dsh_control_selection;
        if (selected ? selected.includes('mode') : supplied && Object.hasOwn(supplied, 'work_mode')) {intent.mode = nativeState.mode;fields.add('mode');}
        if (selected ? selected.includes('native_controls') : supplied && Object.hasOwn(supplied, 'native_controls')) {intent.native_controls = nativeState.native_controls;fields.add('native_controls');}
        controlOverride = JSON.stringify({native_session_id:nativeState.native_session_id,
          through_sequence:latestSequence,intent,fields:[...fields]});
      }
      const nextRuntimeOptions = args.runtime_options
        ? JSON.stringify(args.runtime_options)
        : String(row.runtime_options_json);
      const nextSettings = args.settings
        ? JSON.stringify(
            this.persistedSettings(
              args.settings,
              String(row.project_id),
              this.profiles.get(String(row.agent_profile_id)).provider,
              this.get(String(row.id)).settings,
            ),
          )
        : String(row.settings_json);
      this.db
        .prepare(
          'UPDATE conversations SET title=?,title_source=?,revision=revision+1,runtime_options_json=?,settings_json=?,expected_profile_revision=?,updated_at=?,dsh_control_intent_override_json=? WHERE id=?',
        )
        .run(
          title,
          source,
          nextRuntimeOptions,
          nextSettings,
          args.expected_profile_revision ?? Number(row.expected_profile_revision),
          new Date().toISOString(),
          controlOverride ?? null,
          args.conversation_id,
        );
      committed = true;
      this.cancelNativeTitleRetry(args.conversation_id);
      return this.get(args.conversation_id);
    } catch (error) {
      if (!committed) markRequestRejected(error);
      throw error;
    }
  }
  private assertWritable(row: Row) {
    this.assertNotDeleted(row);
    if (row.archived_at) fail('CONVERSATION_ARCHIVED', '此会话已归档，请取消归档后继续。');
  }
  private assertNotDeleted(row: Row) {
    if (row.deleted_at) fail('CONVERSATION_DELETED', '此会话已删除。');
  }
  archive(input: unknown): Conversation {
    try {
      const args = conversationProcedures['conversations.archive'].parse(input);
      const row = this.row(args.conversation_id);
      this.assertNotDeleted(row);
      if (Number(row.revision) !== args.expected_revision)
        fail('VERSION_CONFLICT', '会话已更新，请重新读取版本。');
      if (!!row.archived_at === args.archived) return this.get(args.conversation_id);
      if (args.archived) {
        const active = this.db.prepare(`SELECT t.id,COALESCE(s.status,t.status) AS status,COALESCE(t.grant_id,s.grant_id) AS grant_id
          FROM conversation_turns t LEFT JOIN agent_sessions s ON s.id=t.id WHERE t.conversation_id=?`)
          .all(args.conversation_id);
        if (this.pending.has(args.conversation_id) || this.branchMutations.has(args.conversation_id) ||
          active.some((turn) => activeStates.has(String(turn.status)) || this.sessions.live.has(String(turn.id))))
          fail('CONVERSATION_BUSY', '回复仍在准备、运行或清理资源，请停止后再归档。');
        const grants = active.filter(turn => typeof turn.grant_id === 'string').map(turn => String(turn.grant_id));
        if (grants.length) {
          let host: Host | undefined;
          try {
            host = this.ports.host(String(row.project_id));
          } catch (error) {
            if (publicError(error).code !== 'PROJECT_CLOSED') throw error;
          }
          if (host && !host.closed && host.store.db.prepare(`SELECT 1 FROM operations o
            WHERE o.grant_id IN (SELECT value FROM json_each(?)) AND
            (o.status='running' OR (o.status='accepted' AND NOT EXISTS(
              SELECT 1 FROM approvals a JOIN approval_intents i ON i.operation_id=a.operation_id
              WHERE a.operation_id=o.id AND a.state='approved' AND i.execution_state='not_started'))) LIMIT 1`)
            .get(JSON.stringify(grants)))
            fail('CONVERSATION_BUSY', '此会话的操作仍在执行，请等待完成后再归档。');
        }
      }
      const now = new Date().toISOString();
      this.db.exec('SAVEPOINT conversation_archive_visibility');
      try {
        if (args.archived)
          this.db.prepare(`INSERT INTO conversation_auto_resume_boundaries(conversation_id,through_sequence,restored_at)
            SELECT ?,COALESCE(MAX(sequence),0),? FROM conversation_turns WHERE conversation_id=?
            ON CONFLICT(conversation_id) DO UPDATE SET through_sequence=MAX(through_sequence,excluded.through_sequence),restored_at=excluded.restored_at`)
            .run(args.conversation_id, now, args.conversation_id);
        this.db.prepare('UPDATE conversations SET archived_at=?,revision=revision+1,updated_at=? WHERE id=?')
          .run(args.archived ? now : null, now, args.conversation_id);
        this.db.exec('RELEASE SAVEPOINT conversation_archive_visibility');
      } catch (error) {
        this.db.exec('ROLLBACK TO SAVEPOINT conversation_archive_visibility');
        this.db.exec('RELEASE SAVEPOINT conversation_archive_visibility');
        throw error;
      }
      if (args.archived) {
        this.cancelNativeTitleRetry(args.conversation_id);
        this.background.cancel(args.conversation_id, 'conversation_archived');
        this.interjections.pause(args.conversation_id, 'CONVERSATION_ARCHIVED');
      }
      const conversation = this.get(args.conversation_id);
      this.ports.event?.(args.archived ? 'conversation.archived' : 'conversation.unarchived', {
        project_id: conversation.project_id, conversation_id: conversation.id, revision: conversation.revision,
      });
      return conversation;
    } catch (error) {
      markRequestRejected(error);
      throw error;
    }
  }
  /** Read-only business eligibility, not an execution or cancellation authority.
   * The runtime owner must recheck this while fencing new input, then confirm
   * native idleness and the exact owned process exit before releasing its slot. */
  canHibernateRuntime(input: { conversationId: string; sessionId?: string; unclaimedResumePrewarm?: true }): RuntimeHibernateDecision {
    const denied = (reason: string): RuntimeHibernateDecision => ({ allowed: false, reason });
    try {
      if (this.stopping) return denied('host_stopping');
      const id = input.conversationId;
      const row = this.db.prepare('SELECT project_id FROM conversations WHERE id=?').get(id);
      if (!row) return denied('conversation_missing');
      if (this.pending.has(id) || this.branchMutations.has(id) || this.backgroundSubmissions.has(id))
        return denied('input_preparing');
      if (this.interjections.hasOutstanding(id)) return denied('input_pending');
      if (this.hasUnknownBoundary(id)) return denied('outcome_unconfirmed');
      const host = this.ports.host(String(row.project_id));
      if (host.closed || host.maintenance) return denied('host_unavailable');
      const turns = this.db.prepare(`SELECT t.id,COALESCE(s.status,t.status) AS status,
        t.grant_id AS turn_grant_id,s.grant_id AS session_grant_id,s.id AS session_id,s.native_session_id,s.runtime_directory
        FROM conversation_turns t LEFT JOIN agent_sessions s ON s.id=t.id WHERE t.conversation_id=?`).all(id);
      if (turns.some(turn => this.sessions.live.has(String(turn.id)) || !resumable.has(String(turn.status))))
        return denied('turn_unsettled');
      const owned = input.sessionId ? turns.find(turn => turn.id === input.sessionId) : undefined;
      if (input.sessionId && (!owned?.session_id || !owned.native_session_id || !owned.runtime_directory))
        return denied('runtime_context_unconfirmed');
      if (!input.sessionId && (this.forks.get(id) ||
          (!input.unclaimedResumePrewarm && (turns.length || this.pathRows(id, true).length))))
        return denied('runtime_session_required');
      if (this.db.prepare("SELECT 1 FROM conversation_background_continuations WHERE conversation_id=? AND state IN ('waiting','preparing') LIMIT 1").get(id))
        return denied('background_pending');
      if (this.db.prepare("SELECT 1 FROM conversation_approval_continuations WHERE conversation_id=? AND state='preparing' LIMIT 1").get(id))
        return denied('approval_continuation_pending');
      if (this.db.prepare("SELECT 1 FROM conversation_goals WHERE conversation_id=? AND status='active' LIMIT 1").get(id))
        return denied('goal_active');
      if (this.db.prepare(`SELECT 1 FROM session_durable_turns d JOIN conversation_turns t ON t.id=d.session_id
        WHERE t.conversation_id=? AND d.state IN ('pending','cancel_requested') LIMIT 1`).get(id))
        return denied('runtime_recovery_pending');
      if (this.db.prepare(`SELECT 1 FROM session_compact_jobs j JOIN conversation_turns t ON t.id=j.session_id
        WHERE t.conversation_id=? AND j.state='pending' LIMIT 1`).get(id))
        return denied('compact_pending');
      // Unknown native children are not confirmed stopped. Restrict stale
      // records to this native context; unrelated historical branches do not
      // keep a newly reset context resident forever.
      // A spare has never accepted input. Check the selected history's native children
      // without treating the previous process as the owner of this unused worker.
      let context = owned;
      if (input.unclaimedResumePrewarm && !owned) {
        const established = new Map(turns.filter(turn => turn.native_session_id && turn.runtime_directory)
          .map(turn => [turn.id, turn]));
        const source = this.pathRows(id, true).findLast(turn => established.has(turn.id));
        if (source) context = established.get(source.id);
      }
      if (context) {
        const children = this.db.prepare(`SELECT n.record_json FROM native_subagents n
          JOIN agent_sessions s ON s.id=n.session_id JOIN conversation_turns t ON t.id=s.id
          WHERE t.conversation_id=? AND s.native_session_id=? AND s.runtime_directory=?`).all(
            id, context.native_session_id, context.runtime_directory);
        if (children.some(child => !['completed', 'failed', 'cancelled'].includes(
          String(parse<{ status?: unknown }>(child.record_json, {}).status))))
          return denied('subagent_unsettled');
      }
      const grants = [...new Set(turns.flatMap(turn => [turn.turn_grant_id, turn.session_grant_id]
        .filter((grant): grant is string => typeof grant === 'string')))];
      if (grants.length) {
        const encoded = JSON.stringify(grants);
        if (host.store.db.prepare(`SELECT 1 FROM operations o WHERE o.grant_id IN (SELECT value FROM json_each(?))
          AND (o.status IN ('accepted','running','awaiting_approval')
            OR (o.status IN ('unknown','partial') AND NOT EXISTS
              (SELECT 1 FROM reconciliations r WHERE r.operation_id=o.id))) LIMIT 1`).get(encoded))
          return denied('operation_unsettled');
        if (host.store.db.prepare(`SELECT 1 FROM operations o JOIN approvals a ON a.operation_id=o.id
          LEFT JOIN approval_intents i ON i.operation_id=o.id WHERE o.grant_id IN (SELECT value FROM json_each(?))
          AND (a.state='pending' OR (a.state='approved' AND i.execution_state IN ('not_started','claimed'))) LIMIT 1`).get(encoded))
          return denied('approval_pending');
        // An accepted URL question may have returned to Claude while its
        // completion notification is still attached to the resident runtime.
        if (host.store.db.prepare(`SELECT 1 FROM operations o JOIN operation_requests r ON r.operation_id=o.id
          WHERE o.grant_id IN (SELECT value FROM json_each(?)) AND o.tool='agent_user_input' AND o.status='succeeded'
          AND json_extract(r.payload_json,'$.elicitation.mode')='url'
          AND json_extract(o.result_json,'$.elicitation_response.action')='accept'
          AND NOT EXISTS(SELECT 1 FROM elicitation_completions e WHERE e.operation_id=o.id) LIMIT 1`).get(encoded))
          return denied('elicitation_completion_pending');
      }
      return { allowed: true, reason: owned ? 'settled' : 'empty' };
    } catch {
      // Missing/unreadable evidence is never permission to terminate a worker.
      return denied('state_unavailable');
    }
  }
  assertNoActiveTurnForUpdate(id: string) {
    if (this.pending.has(id) || this.branchMutations.has(id))
      fail('CONVERSATION_BUSY', '回复进行中，请等待结束或先停止后再修改模型与设置。');
    const turns = this.db
      .prepare(
        `SELECT t.id,COALESCE(s.status,t.status) AS status FROM conversation_turns t
       LEFT JOIN agent_sessions s ON s.id=t.id WHERE t.conversation_id=?`,
      )
      .all(id);
    if (
      turns.some(
        (turn) => activeStates.has(String(turn.status)) || this.sessions.live.has(String(turn.id)),
      )
    )
      fail('CONVERSATION_BUSY', '回复进行中，请等待结束或先停止后再修改模型与设置。');
    if (
      this.db
        .prepare(
          "SELECT 1 FROM conversation_approval_continuations WHERE conversation_id=? AND state='preparing' LIMIT 1",
        )
        .get(id)
    )
      fail('CONVERSATION_BUSY', '回复进行中，请等待结束或先停止后再修改模型与设置。');
  }
  private assertInactive(row: Row, ownBranchMutation = false, operationCheck: 'all' | 'compact' | 'none' = 'all') {
    if (this.interjections.hasOutstanding(String(row.id)))
      fail(
        'CONVERSATION_BUSY',
        'There are queued or unconfirmed input deliveries. Cancel pending inputs first.',
      );
    const id = String(row.id);
    if (this.pending.has(id) || (!ownBranchMutation && this.branchMutations.has(id)))
      fail('CONVERSATION_BUSY', '消息仍在准备中，请先停止回复。');
    const turns = this.db
      .prepare(
        `SELECT t.id,COALESCE(t.grant_id,s.grant_id) AS grant_id,COALESCE(s.status,t.status) AS status FROM conversation_turns t
       LEFT JOIN agent_sessions s ON s.id=t.id WHERE t.conversation_id=?`,
      )
      .all(id);
    if (
      turns.some(
        (turn) => activeStates.has(String(turn.status)) || this.sessions.live.has(String(turn.id)),
      )
    )
      fail('CONVERSATION_BUSY', '回复仍在运行或清理资源，请停止后再删除。');
    if (this.hasUnknownBoundary(id))
      fail('CONVERSATION_BUSY', '本轮结果尚未确认，请先核对执行结果。');
    if (
      this.db
        .prepare(
          "SELECT 1 FROM conversation_approval_continuations WHERE conversation_id=? AND state='preparing' LIMIT 1",
        )
        .get(id)
    )
      fail('CONVERSATION_BUSY', '审批后的续聊仍在准备中，请稍后再删除。');
    // Editing a stopped conversation creates a new message/version; it does
    // not execute, approve, reconcile or roll back any historical operation.
    // Old tool records must not turn that history action into a permanent lock.
    if(operationCheck==='none')return;
    const grants = turns
      .filter((turn) => typeof turn.grant_id === 'string')
      .map((turn) => String(turn.grant_id));
    if (!grants.length) return;
    // Only this conversation's outstanding operations block deletion; another
    // conversation or an historical task record does not make this chat busy.
    const host = this.ports.host(String(row.project_id));
    const unresolved = host.store.db.prepare(
      `SELECT 1 FROM operations o WHERE grant_id=? AND status IN ('accepted','running') LIMIT 1`,
    );
    if (grants.some((grant) => operationCheck==='compact' ? host.store.hasBlockingOperationsForCompact(grant) : unresolved.get(grant)))
      fail('CONVERSATION_BUSY', '此会话还有正在执行的操作，请稍后再试。');
  }
  /** Hide the conversation without erasing its messages, executions or audit trail. */
  delete(input: unknown): Conversation {
    let conversationId: string;
    try {
      const args = conversationProcedures['conversations.delete'].parse(input);
      conversationId = args.conversation_id;
      const row = this.row(conversationId);
      if (
        Number(row.revision) !== args.expected_revision &&
        !(row.deleted_at && Number(row.revision) === args.expected_revision + 1)
      )
        fail('VERSION_CONFLICT', '会话已更新，请刷新后再删除。');
      if (row.deleted_at) return this.get(conversationId);
      const now = new Date().toISOString();
      // Trash is a visibility change. Unknown outcomes and approvals remain
      // available as evidence; they are not prerequisites for hiding this chat.
      this.db.exec('SAVEPOINT conversation_trash_visibility');
      try {
        this.db
          .prepare(
            `INSERT INTO conversation_auto_resume_boundaries(conversation_id,through_sequence,restored_at)
          SELECT ?,COALESCE(MAX(sequence),0),? FROM conversation_turns WHERE conversation_id=?
          ON CONFLICT(conversation_id) DO UPDATE SET through_sequence=MAX(through_sequence,excluded.through_sequence),restored_at=excluded.restored_at`,
          )
          .run(conversationId, now, conversationId);
        this.db
          .prepare(
            'UPDATE conversations SET deleted_at=?,revision=revision+1,updated_at=? WHERE id=?',
          )
          .run(now, now, conversationId);
        this.db.exec('RELEASE conversation_trash_visibility');
      } catch (error) {
        this.db.exec('ROLLBACK TO conversation_trash_visibility');
        this.db.exec('RELEASE conversation_trash_visibility');
        throw error;
      }
    } catch (error) {
      markRequestRejected(error);
      throw error;
    }
    // Stop preparation synchronously; cleanup must not delay or undo the
    // committed visibility change. A restored chat never replays queued work.
    this.cancelNativeTitleRetry(conversationId);
    const pending = this.pending.get(conversationId);
    if (pending) pending.cancelled = true;
    this.background.cancel(conversationId, 'conversation_deleted');
    this.interjections.pause(conversationId, 'CONVERSATION_DELETED');
    const owned = this.db
      .prepare('SELECT id,grant_id FROM conversation_turns WHERE conversation_id=?')
      .all(conversationId);
    let host: Host | undefined;
    try {
      host = this.ports.host(String(this.row(conversationId).project_id));
    } catch {}
    for (const turn of owned) {
      try {
        if (this.sessions.live.has(String(turn.id)))
          void this.sessions.cancel(String(turn.id)).catch(() => {});
      } catch {}
      try {
        if (host && typeof turn.grant_id === 'string')
          void host.revokeGrant(turn.grant_id, 'session_cancelled').catch(() => {});
      } catch {}
    }
    return this.get(conversationId);
  }
  /** Restore visibility only; messages, authorization and runtime state are not replayed. */
  restore(input: unknown): Conversation {
    let conversationId: string;
    try {
      const args = conversationProcedures['conversations.restore'].parse(input);
      conversationId = args.conversation_id;
      const row = this.row(conversationId);
      const revision = Number(row.revision);
      if (
        revision !== args.expected_revision &&
        !(!row.deleted_at && revision === args.expected_revision + 1)
      )
        fail('VERSION_CONFLICT', 'Conversation changed. Reload before restoring it.');
      if (row.deleted_at) {
        const now = new Date().toISOString();
        // Visibility must not make an old completed approval eligible to launch again.
        // Persist this boundary with the restore so it also survives a coordinator restart.
        this.db.exec('SAVEPOINT conversation_restore_visibility');
        try {
          this.db
            .prepare(
              `INSERT INTO conversation_auto_resume_boundaries(conversation_id,through_sequence,restored_at)
            SELECT ?,COALESCE(MAX(sequence),0),? FROM conversation_turns WHERE conversation_id=?
            ON CONFLICT(conversation_id) DO UPDATE SET
            through_sequence=MAX(through_sequence,excluded.through_sequence),restored_at=excluded.restored_at`,
            )
            .run(conversationId, now, conversationId);
          this.db
            .prepare(
              'UPDATE conversations SET deleted_at=NULL,revision=revision+1,updated_at=? WHERE id=?',
            )
            .run(now, conversationId);
          this.db.exec('RELEASE conversation_restore_visibility');
        } catch (error) {
          this.db.exec('ROLLBACK TO conversation_restore_visibility');
          this.db.exec('RELEASE conversation_restore_visibility');
          throw error;
        }
      }
    } catch (error) {
      markRequestRejected(error);
      throw error;
    }
    return this.get(conversationId);
  }
  /** Permanently remove a trashed conversation and its execution rows. */
  purge(input: unknown): { id: string; purged: true } {
    let id = '';
    let projectId = '';
    let owned: Row[] = [];
    let turns: string[] = [];
    try {
      const args = conversationProcedures['conversations.purge'].parse(input);
      id = args.conversation_id;
      if (this.db.prepare('SELECT 1 FROM conversation_purges WHERE conversation_id=?').get(id))
        return { id, purged: true };
      const row = this.row(id);
      if (!row.deleted_at)
        fail('CONVERSATION_NOT_DELETED', 'Move the conversation to Trash before deleting it permanently.');
      if (Number(row.revision) !== args.expected_revision)
        fail('VERSION_CONFLICT', 'Conversation changed. Reload before deleting it permanently.');
      projectId = String(row.project_id);
      owned = this.db.prepare('SELECT id,grant_id FROM conversation_turns WHERE conversation_id=?').all(id);
      // Historical unknown/approval states must never permanently lock Trash purge.
      // Only reject if an in-memory turn, branch mutation or live child process is still active right now.
      if (
        this.pending.has(id) ||
        this.branchMutations.has(id) ||
        owned.some((turn) => this.sessions.live.has(String(turn.id)))
      )
        fail('CONVERSATION_BUSY', '回复仍在停止清理中，请稍候再试。');
      turns = owned.map((turn) => String(turn.id));
      const now = new Date().toISOString();
      const hasTableColumn = (table: string, column: string) =>
        Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) &&
        this.db.prepare(`PRAGMA table_info(${table})`).all().some((info) => info.name === column);
      this.db.exec('SAVEPOINT conversation_purge');
      try {
        const tables: Array<[string, string]> = [
          ['conversation_goal_turns', 'conversation_id'],
          ['conversation_goals', 'conversation_id'],
          ['conversation_interjections', 'conversation_id'],
          ['conversation_turn_timing', 'conversation_id'],
          ['conversation_background_continuations', 'conversation_id'],
          ['conversation_background_observed_sessions', 'conversation_id'],
          ['conversation_usage_limit_cancellations', 'conversation_id'],
          ['conversation_usage_limit_chains', 'conversation_id'],
          ['conversation_approval_continuations', 'conversation_id'],
          ['conversation_auto_resume_boundaries', 'conversation_id'],
          ['conversation_resends', 'conversation_id'],
          ['conversation_branch_heads', 'conversation_id'],
          ['conversation_branches', 'conversation_id'],
          ['conversation_forks', 'conversation_id'],
          ['conversation_file_changes', 'conversation_id'],
          ['conversation_mcp_requests', 'conversation_id'],
          ['conversation_reads', 'conversation_id'],
        ];
        for (const [table, column] of tables) {
          if (hasTableColumn(table, column)) this.db.prepare(`DELETE FROM ${table} WHERE ${column}=?`).run(id);
        }
        if (turns.length) {
          const sessionTables: Array<[string, string]> = [
            ['conversation_goal_turns', 'turn_id'],
            ['assistant_output_views', 'session_id'],
            ['session_events', 'session_id'],
            ['session_durable_turns', 'session_id'],
            ['session_compact_jobs', 'session_id'],
            ['native_subagents', 'session_id'],
            ['session_resume_compatibility', 'session_id'],
            ['dashboard_events', 'session_id'],
            ['dashboard_sessions', 'session_id'],
          ];
          for (const [table, column] of sessionTables) {
            if (!hasTableColumn(table, column)) continue;
            const del = this.db.prepare(`DELETE FROM ${table} WHERE ${column}=?`);
            for (const turn of turns) del.run(turn);
          }
          const delSession = this.db.prepare('DELETE FROM agent_sessions WHERE id=?');
          for (const turn of turns) delSession.run(turn);
        }
        this.db.prepare('DELETE FROM conversation_turns WHERE conversation_id=?').run(id);
        this.db.prepare('DELETE FROM conversations WHERE id=?').run(id);
        this.db.prepare('INSERT INTO conversation_purges VALUES(?,?,?)').run(id, projectId, now);
        this.db.exec('RELEASE conversation_purge');
      } catch (error) {
        this.db.exec('ROLLBACK TO conversation_purge');
        this.db.exec('RELEASE conversation_purge');
        throw error;
      }
    } catch (error) {
      markRequestRejected(error);
      throw error;
    }
    this.cancelNativeTitleRetry(id);
    this.background.cancel(id, 'conversation_deleted');
    this.interjections.pause(id, 'CONVERSATION_DELETED');
    this.changes?.releaseSessions(turns);
    let host: Host | undefined;
    try {
      host = this.ports.host(projectId);
    } catch {}
    for (const turn of owned) {
      try {
        if (
          host &&
          typeof turn.grant_id === 'string' &&
          typeof (host as { revokeGrant?: unknown }).revokeGrant === 'function'
        )
          void host.revokeGrant(String(turn.grant_id), 'session_cancelled').catch(() => {});
      } catch {}
    }
    return { id, purged: true };
  }
  private turnGoal(id: string): ConversationTurn['goal'] {
    if (!this.hasGoalTurnsTable) {
      if (
        !this.db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_goal_turns'",
          )
          .get()
      )
        return undefined;
      this.hasGoalTurnsTable = true;
    }
    const format = (row: Row): ConversationTurn['goal'] => ({
      id: String(row.id),
      objective: String(row.objective),
      round_number: Number(row.round_number),
      report_tag: 'crossnode-goal-' + String(row.report_marker),
    });
    const direct = this.db
      .prepare(
        'SELECT g.id,g.objective,g.report_marker,t.round_number FROM conversation_goal_turns t JOIN conversation_goals g ON g.id=t.goal_id WHERE t.turn_id=?',
      )
      .get(id);
    if (direct) return format(direct);
    if (!this.db.prepare('SELECT 1 FROM conversation_goal_turns LIMIT 1').get()) return undefined;
    const isContinuation =
      Boolean(
        this.db
          .prepare('SELECT 1 FROM conversation_approval_continuations WHERE target_turn_id=?')
          .get(id),
      ) ||
      Boolean(
        this.db
          .prepare('SELECT 1 FROM conversation_background_continuations WHERE target_turn_id=?')
          .get(id),
      );
    if (!isContinuation) return undefined;
    const row = this.db
      .prepare(
        `WITH RECURSIVE source(id,depth) AS (
      SELECT ?,0 UNION ALL SELECT a.source_session_id,s.depth+1 FROM conversation_approval_continuations a JOIN source s ON a.target_turn_id=s.id WHERE s.depth<128
      UNION ALL SELECT b.source_session_id,s.depth+1 FROM conversation_background_continuations b JOIN source s ON b.target_turn_id=s.id WHERE s.depth<128
    ) SELECT g.id,g.objective,g.report_marker,t.round_number FROM source s JOIN conversation_goal_turns t ON t.turn_id=s.id JOIN conversation_goals g ON g.id=t.goal_id LIMIT 1`,
      )
      .get(id);
    return row ? format(row) : undefined;
  }
  getTurn(id: string): ConversationTurn {
    this.flushLiveProjection(id);
    const row = (this.selectTurnStmt ??= this.db.prepare(
      'SELECT * FROM conversation_turns WHERE id=?',
    )).get(id);
    if (!row) fail('NOT_FOUND', 'Conversation turn not found.');
    const session = this.session(id);
    const approval = this.db
      .prepare(
        'SELECT source_session_id FROM conversation_approval_continuations WHERE target_turn_id=?',
      )
      .get(id);
    const savedError=parse<{code:string;message:string;usage_limit?:UsageLimitFailureMeta}|null>(row.error_json,null);
    const error=['failed','cancelled'].includes(session?.status??String(row.status)) && (!savedError || savedError.code==='SESSION_FAILED')
      ? this.sessions.claudeFailureReason?.(id)??this.sessions.codexFailureReason?.(id)??savedError : savedError;
    const parsedContext = (() => {
      try {
        const parsed = parse<unknown>(row.context_json, null);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      } catch {
        return null;
      }
    })();
    const rawSwarm = parsedContext?.swarm;
    const swarm: ConversationTurnSwarmMeta | null = (() => {
      if (!rawSwarm || typeof rawSwarm !== 'object' || Array.isArray(rawSwarm)) {
        return null;
      }
      const raw = rawSwarm as Record<string, unknown>;
      if (
        typeof raw.swarm_id !== 'string' ||
        raw.role !== 'coordinator' ||
        (raw.phase !== 'dispatch' && raw.phase !== 'report')
      ) {
        return null;
      }
      const authorizedSlots: ConversationTurnSwarmSlot[] = [];
      if (Array.isArray(raw.authorized_slots)) {
        for (const entry of raw.authorized_slots) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
          const slot = entry as Record<string, unknown>;
          if (
            typeof slot.agent_profile_id !== 'string' ||
            slot.agent_profile_id.trim().length === 0 ||
            typeof slot.provider !== 'string' ||
            slot.provider.trim().length === 0 ||
            typeof slot.display_label !== 'string' ||
            slot.display_label.trim().length === 0
          ) {
            continue;
          }
          const parsedSlot: ConversationTurnSwarmSlot = {
            agent_profile_id: slot.agent_profile_id,
            provider: slot.provider,
            display_label: slot.display_label,
          };
          if (typeof slot.slot_id === 'string' && slot.slot_id.trim().length > 0) {
            parsedSlot.slot_id = slot.slot_id;
          }
          if (typeof slot.node_id === 'string' && slot.node_id.trim().length > 0) {
            parsedSlot.node_id = slot.node_id;
          }
          if (typeof slot.model === 'string' || slot.model === null) {
            parsedSlot.model = slot.model;
          }
          if (typeof slot.model_provider === 'string' || slot.model_provider === null) {
            parsedSlot.model_provider = slot.model_provider;
          }
          if (typeof slot.reasoning_effort === 'string' || slot.reasoning_effort === null) {
            parsedSlot.reasoning_effort = slot.reasoning_effort;
          }
          if (typeof slot.max_instances === 'number' && Number.isFinite(slot.max_instances)) {
            parsedSlot.max_instances = slot.max_instances;
          }
          authorizedSlots.push(parsedSlot);
        }
      }
      return {
        swarm_id: raw.swarm_id,
        role: 'coordinator',
        phase: raw.phase,
        ...(raw.is_followup_report === true ? { is_followup_report: true } : {}),
        ...(authorizedSlots.length > 0 ? { authorized_slots: authorizedSlots } : {}),
      };
    })();
    const parsedHandoff = parse<{
      handoff_summary?: ConversationHandoffSummary | null;
      agent_handoff?: ConversationAgentHandoffMeta | null;
    } | null>(row.handoff_json, null);
    const turnKind: ConversationTurn['kind'] =
      row.kind === 'compact'
        ? 'compact'
        : row.kind === 'agent_handoff'
          ? 'agent_handoff'
          : 'message';
    const compactMode: CompactMode | undefined =
      row.compact_mode === 'auto' ||
      row.compact_mode === 'native' ||
      row.compact_mode === 'crossnode_cc'
        ? row.compact_mode
        : undefined;
    const resolvedStatus = session?.status ?? String(row.status);
    const isCleanSummaryTurn =
      turnKind === 'agent_handoff' ||
      (turnKind === 'compact' && compactMode === 'crossnode_cc' && resolvedStatus === 'succeeded');
    const cleanAssistantText = isCleanSummaryTurn
      ? (parsedHandoff?.handoff_summary?.raw_summary ??
        formatCcCompactSummary(String(row.assistant_text)))
      : extractNextStepsFromText(String(row.assistant_text)).text;
    return {
      id,
      session_id: id,
      kind: turnKind,
      ...(compactMode ? { compact_mode: compactMode } : {}),
      ...(parsedHandoff?.handoff_summary !== undefined
        ? { handoff_summary: parsedHandoff.handoff_summary }
        : {}),
      ...(parsedHandoff?.agent_handoff !== undefined
        ? { agent_handoff: parsedHandoff.agent_handoff }
        : {}),
      goal: this.turnGoal(id),
      swarm,
      conversation_id: String(row.conversation_id),
      text: String(row.text),
      attachments: parse(row.attachments_json, []),
      assistant_text: cleanAssistantText,
      input_anchors: (parse<Record<string, unknown>>(row.projection_json, {}).input_anchors as
        | Array<{ id: string; offset: number; text?: string }>
        | undefined) ?? [],
      assistant_output: isCleanSummaryTurn
        ? legacyAssistantOutput(cleanAssistantText, resolvedStatus, !!row.output_truncated)
        : this.assistantOutputs.read(
            id,
            resolvedStatus,
            String(row.assistant_text),
            !!row.output_truncated,
          ),
      status: resolvedStatus,
      created_at: String(row.created_at),
      updated_at: session?.updated_at ?? String(row.updated_at),
      session,
      error,
      context_reset: !!row.context_reset,
      output_truncated: !!row.output_truncated,
      timing: this.timings.get(
        id,
        String(row.created_at),
        session?.status ?? String(row.status),
        session?.updated_at ?? String(row.updated_at),
        this.sessions.live.has(id) || this.pending.has(String(row.conversation_id)),
      ),
      approval_resume: !!approval,
      approval_source_session_id: approval ? String(approval.source_session_id) : null,
      ...this.background.turn(id),
    };
  }
  messages(input: unknown): ConversationTurn[] {
    const { conversation_id, before, limit, turn_id } =
      conversationProcedures['conversations.messages'].parse(input);
    const conversation = this.row(conversation_id);
    const attachChanges = (turns: ConversationTurn[], visiblePath?: Row[]): ConversationTurn[] => {
      if (!turns.length) return turns;
      const turnsWithSession = turns.filter((turn) => !!turn.session);
      if (!turnsWithSession.length) return turns;
      this.changes ??= new ConversationChanges(this.db, this.ports.host);
      const { workerSessionsByTurn, memberBySessionId } = this.resolveSwarmChangeScopes(
        conversation_id,
        visiblePath ?? this.pathRows(conversation_id, true),
      );
      const groups = turnsWithSession.map((turn) => {
        const sid = turn.session!.id;
        const memberId = memberBySessionId.get(sid);
        return {
          key: sid,
          sessions: [
            { id: sid, ...(memberId ? { member_id: memberId } : {}) },
            ...(workerSessionsByTurn.get(sid) ?? []),
          ],
        };
      });
      const bySession = this.changes.summariesByGroups(String(conversation.project_id), groups);
      return turns.map((turn) => {
        if (!turn.session) return turn;
        const summary = bySession.get(turn.session.id) ?? {
          additions: 0,
          deletions: 0,
          files: [],
          members: [],
        };
        return { ...turn, changes_summary: summary };
      });
    };
    if (turn_id) {
      const owned = this.db.prepare('SELECT id FROM conversation_turns WHERE id=? AND conversation_id=?')
        .get(turn_id, conversation_id);
      return owned ? attachChanges([this.getTurn(turn_id)]) : [];
    }
    const path = this.pathRows(conversation_id, true);
    let cursor = path.length;
    if (before) {
      cursor = path.findIndex((row) => row.id === before);
      if (cursor < 0)
        fail('SCOPE_DENIED', 'Message cursor does not belong to this conversation version.');
    }
    return attachChanges(
      path
        .slice(Math.max(0, cursor - limit), cursor)
        .map((row) => this.getTurn(String(row.id))),
      path,
    );
  }
  isBusy(projectId?: string) {
    return (
      [...this.pending.values()].some((p) => !projectId || p.project_id === projectId) ||
      [...this.branchMutations].some((id) => !projectId || this.row(id).project_id === projectId)
    );
  }
  branches(input: unknown): ConversationBranch[] {
    const { conversation_id } = conversationProcedures['conversations.branches'].parse(input);
    this.row(conversation_id);
    return this.branchStore.list(conversation_id);
  }
  private prepareFork(input: unknown) {
    const args = conversationProcedures['conversations.fork'].parse(input);
    const source = this.row(args.conversation_id);
    this.assertWritable(source);
    if (Number(source.revision) !== args.expected_revision)
      fail('VERSION_CONFLICT', 'Conversation changed. Reload before creating a branch.');
    this.assertInactive(source, true);
    const path = this.branchStore.ids(args.conversation_id);
    const anchor = args.turn_id ?? path.at(-1);
    const at = anchor ? path.indexOf(anchor) : -1;
    if (at < 0)
      fail('NOT_FOUND', 'The branch point is not part of the current conversation version.');
    const sourceRows = this.pathRows(args.conversation_id);
    const sourceMaterialized =
      this.pendingForkSource(args.conversation_id, sourceRows)
        ? this.forks.materialized(args.conversation_id)
        : null;
    const nestedMaterializedHead =
      sourceMaterialized !== null && String(anchor) === sourceMaterialized.source_session_id;
    if (!nestedMaterializedHead) {
      // Keep the selected completed turn, including its reply. For lazy-fork providers
      // the native child is created by the first send; Antigravity eager-forks immediately.
      this.assertForkAvailable(String(anchor), 'after');
    }
    const anchorSession = this.session(String(anchor));
    const sourceNativeSessionId = nestedMaterializedHead
      ? sourceMaterialized!.native_session_id
      : (anchorSession?.native_session_id ?? null);
    let provider: string | null = anchorSession?.provider ?? null;
    if (!provider) {
      try {
        provider = this.profiles.get(String(source.agent_profile_id)).provider;
      } catch {
        provider = null;
      }
    }
    return {
      args,
      source,
      anchor: String(anchor),
      prefix: path.slice(0, at + 1),
      provider,
      sourceNativeSessionId,
      nestedMaterializedHead,
    };
  }
  private commitFork(
    prepared: ReturnType<Conversations['prepareFork']>,
    forkId?: string,
    materialized?: MaterializedFork,
  ): Conversation {
    const { args, anchor, prefix } = prepared;
    const id =
      forkId ??
      'chat-fork-' + hash(args.conversation_id + ':' + anchor + ':' + Math.random()).slice(7, 47);
    const branchId = 'branch-original-' + hash(id).slice(7, 39);
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const latestSource = this.row(args.conversation_id);
      this.assertWritable(latestSource);
      if (Number(latestSource.revision) !== args.expected_revision)
        fail('VERSION_CONFLICT', 'Conversation changed. Reload before creating a branch.');
      this.assertInactive(latestSource, true);
      const root = this.forks.get(args.conversation_id)?.root_conversation_id ?? args.conversation_id;
      const title = args.title ?? forkTitle(String(latestSource.title));
      this.db
        .prepare(
          'INSERT INTO conversations(id,project_id,agent_profile_id,expected_profile_revision,title,title_source,revision,runtime_options_json,settings_json,create_hash,created_at,updated_at,checkout_id,checkout_generation) VALUES(?,?,?,?,?,?,1,?,?,?,?,?,?,?)',
        )
        .run(
          id,
          String(latestSource.project_id),
          String(latestSource.agent_profile_id),
          Number(latestSource.expected_profile_revision),
          title,
          'manual',
          String(latestSource.runtime_options_json),
          String(latestSource.settings_json),
          'fork:' + hash(id),
          now,
          now,
          latestSource.checkout_id ? String(latestSource.checkout_id) : 'primary',
          Number(latestSource.checkout_generation ?? 1),
        );
      this.db
        .prepare('INSERT INTO conversation_branches VALUES(?,?,NULL,?,?,?,?)')
        .run(branchId, id, anchor, JSON.stringify(prefix), '原始版本', now);
      this.db.prepare('INSERT INTO conversation_branch_heads VALUES(?,?)').run(id, branchId);
      this.db
        .prepare(
          `INSERT INTO conversation_forks(
            conversation_id,source_conversation_id,source_turn_id,created_at,
            root_conversation_id,materialized_native_session_id,materialized_runtime_directory,materialized_source_session_id
          ) VALUES(?,?,?,?,?,?,?,?)`,
        )
        .run(
          id,
          args.conversation_id,
          anchor,
          now,
          root,
          materialized?.native_session_id ?? null,
          materialized?.runtime_directory ?? null,
          materialized?.source_session_id ?? null,
        );
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.get(id);
  }
  /**
   * Branch at an existing message. The new conversation references immutable
   * source turns; no model call is made and the source conversation is untouched.
   */
  fork(input: unknown, materialized?: MaterializedFork): Conversation {
    const prepared = this.prepareFork(input);
    return this.commitFork(prepared, undefined, materialized);
  }
  /**
   * Async conversation fork entrypoint used by the coordinator RPC layer.
   * For Antigravity (head-only ACP `session/fork`), eagerly materializes the distinct
   * child native session immediately so subsequent turns on the parent conversation
   * never invalidate this branch.
   */
  async forkConversation(input: unknown): Promise<Conversation> {
    const prepared = this.prepareFork(input);
    if (
      prepared.provider === 'antigravity' &&
      this.ports.materializeAntigravityFork &&
      prepared.sourceNativeSessionId
    ) {
      const forkId =
        'chat-fork-' +
        hash(prepared.args.conversation_id + ':' + prepared.anchor + ':' + Math.random()).slice(7, 47);
      const materialized = await this.ports.materializeAntigravityFork({
        project_id: String(prepared.source.project_id),
        fork_id: forkId,
        agent_profile_id: String(prepared.source.agent_profile_id),
        source_conversation_id: prepared.args.conversation_id,
        source_session_id: prepared.anchor,
        source_native_session_id: prepared.sourceNativeSessionId,
      });
      return this.commitFork(prepared, forkId, {
        source_session_id: prepared.anchor,
        native_session_id: materialized.native_session_id,
        runtime_directory: materialized.runtime_directory,
      });
    }
    return this.commitFork(prepared);
  }
  private fenceHistory(id: string) {
    this.db
      .prepare(
        `INSERT INTO conversation_auto_resume_boundaries(conversation_id,through_sequence,restored_at)
      SELECT ?,COALESCE(MAX(sequence),0),? FROM conversation_turns WHERE conversation_id=?
      ON CONFLICT(conversation_id) DO UPDATE SET through_sequence=MAX(through_sequence,excluded.through_sequence),restored_at=excluded.restored_at`,
      )
      .run(id, new Date().toISOString(), id);
    this.background.cancel(id, 'history_changed');
    this.usageLimitContinue?.cancelOnOwnerStop(id);
  }
  /** The launch intent survives even when validation fails before a session exists. */
  private turnContext(
    turn: Row,
  ): {
    resume_from?: string;
    fork_from?: ForkSource;
    materialized_fork?: MaterializedFork;
    new_context?: boolean;
  } | null {
    if (turn.context_json) return this.normalizeCompactRetryContext(turn, parse(turn.context_json, {}));
    const saved = this.db
      .prepare('SELECT request_json FROM agent_sessions WHERE id=?')
      .get(turn.id);
    const request = parse<{
      id?: string;
      resume_from?: string;
      fork_from?: ForkSource;
      materialized_fork?: MaterializedFork;
    }>(saved?.request_json, {});
    if (request.fork_from) return this.normalizeCompactRetryContext(turn, { fork_from: request.fork_from });
    if (request.materialized_fork) return { materialized_fork: request.materialized_fork };
    if (request.resume_from) return { resume_from: request.resume_from };
    if (turn.context_reset || request.id) return { new_context: true };
    if (typeof turn.parent_session_id === 'string') return { resume_from: turn.parent_session_id };
    return null;
  }
  /** Compaction changes the representation of an existing context, not its user-input boundary. */
  private completedCompactParent(sessionId: string, conversationId: string): string | undefined {
    const row = this.db.prepare(`SELECT t.kind,s.status,s.native_session_id,s.request_json
      FROM conversation_turns t JOIN agent_sessions s ON s.id=t.id
      WHERE t.id=? AND t.conversation_id=?`).get(sessionId, conversationId);
    if (row?.kind !== 'compact' || row.status !== 'succeeded' || !row.native_session_id) return;
    const request = parse<{control?: string;resume_from?: string;fork_from?: ForkSource}>(row.request_json, {});
    if (request.control !== 'compact' || request.fork_from || typeof request.resume_from !== 'string') return;
    const parent = this.db.prepare(`SELECT s.native_session_id FROM agent_sessions s
      JOIN conversation_turns t ON t.id=s.id WHERE s.id=? AND t.conversation_id=?`)
      .get(request.resume_from, conversationId);
    if (parent?.native_session_id === row.native_session_id) return request.resume_from;
  }
  /** Old versions recorded a before-input cut at /compact, which has no prompt UUID.
   * Repair only a proven unsubmitted retry; real missing message anchors keep their error. */
  private normalizeCompactRetryContext(
    turn: Row,
    context: {
      resume_from?: string;
      fork_from?: ForkSource;
      materialized_fork?: MaterializedFork;
      new_context?: boolean;
    },
  ) {
    if (!context.fork_from || context.fork_from.boundary || !['failed', 'cancelled'].includes(String(turn.status))) return context;
    const execution = this.session(String(turn.id));
    if (execution && execution.result?.model_started !== false) return context;
    const parent = this.completedCompactParent(context.fork_from.session_id, String(turn.conversation_id));
    return parent ? { resume_from: parent } : context;
  }
  /** Insert only omitted maintenance, preserving the selected path and chronological order. */
  private insertCompactions(ids: string[], compactions: string[], conversationId: string) {
    const positions = new Map(this.db.prepare('SELECT id,sequence FROM conversation_turns WHERE conversation_id=?')
      .all(conversationId).map(row => [String(row.id), Number(row.sequence)]));
    for (const compact of [...new Set(compactions)].sort((a,b) => (positions.get(a) ?? Infinity) - (positions.get(b) ?? Infinity))) {
      const sequence = positions.get(compact);
      if (sequence === undefined || ids.includes(compact)) continue;
      const at = ids.findIndex(id => (positions.get(id) ?? -Infinity) > sequence);
      ids.splice(at < 0 ? ids.length : at, 0, compact);
    }
  }
  private assertForkAvailable(sessionId: string, boundary?: 'after') {
    const session = this.session(sessionId);
    if (!session?.native_session_id || session.status === 'unknown')
      fail('CONVERSATION_CONTEXT_UNAVAILABLE', '该消息缺少可核对的原生会话位置，无法从这里重发。');
    const eligibility = this.sessions.forkEligibility?.(sessionId, boundary);
    if (!eligibility?.allowed)
      fail(
        eligibility?.reason ?? 'NATIVE_FORK_UNSUPPORTED',
        eligibility?.message ?? '当前 Agent 尚未提供可用的历史分支能力。',
      );
  }
  /** Native sessions are mutable: exclude later turns from every version, not only the visible suffix. */
  private resumeBoundary(
    conversationId: string,
    sessionId: string,
    retained: Set<string>,
  ): { resumeSession?: string; forkSession?: string; compactionTurns?: string[] } {
    const source = this.session(sessionId);
    const sourceRow = this.db
      .prepare('SELECT sequence FROM conversation_turns WHERE id=? AND conversation_id=?')
      .get(sessionId, conversationId);
    if (!source?.native_session_id || !sourceRow)
      fail('CONVERSATION_CONTEXT_UNAVAILABLE', '原生会话上下文不可用。');
    const future = this.db
      .prepare(
        `SELECT t.id,s.result_json FROM conversation_turns t JOIN agent_sessions s ON s.id=t.id
      WHERE t.conversation_id=? AND s.native_session_id=? AND t.sequence>? ORDER BY t.sequence`,
      )
      .all(conversationId, source.native_session_id, sourceRow.sequence);
    const excluded = future.find(
      (turn) =>
        !retained.has(String(turn.id)) &&
        !this.completedCompactParent(String(turn.id), conversationId) &&
        parse<{ model_started?: boolean }>(turn.result_json, {}).model_started !== false,
    );
    if (excluded) {
      const forkSession = String(excluded.id);
      this.assertForkAvailable(forkSession);
      return { forkSession };
    }
    const compactions = future.filter((turn) => this.completedCompactParent(String(turn.id), conversationId));
    return { resumeSession: compactions.at(-1)?.id?.toString() ?? sessionId,
      compactionTurns: compactions.map(turn => String(turn.id)).filter(id => !retained.has(id)) };
  }
  private editPlan(conversationId: string, turnId: string) {
    const conversation = this.get(conversationId),
      row = this.row(conversationId);
    this.assertWritable(row);
    this.assertInactive(row, false, 'none');
    const profile = conversation.agent_profile;
    if (!profile || profile.archived_at) fail('AGENT_PROFILE_ARCHIVED', '此会话的 Agent 不可用。');
    const path = this.pathRows(conversationId),
      index = path.findIndex((turn) => turn.id === turnId);
    if (index < 0) fail('SCOPE_DENIED', '消息不属于当前会话版本。');
    if (path[index].kind === 'compact' || path[index].kind === 'agent_handoff')
      fail('UNSUPPORTED', 'Context maintenance cannot be edited as a user message.');
    if (this.turnGoal(turnId))
      fail('UNSUPPORTED', 'Goal continuations are managed through the goal controls.');
    if (
      this.db
        .prepare('SELECT 1 FROM conversation_approval_continuations WHERE target_turn_id=?')
        .get(turnId)
    )
      fail('UNSUPPORTED', '系统审批续聊不能作为用户消息编辑。');
    if (this.background.turn(turnId).background_resume)
      fail('UNSUPPORTED', 'System background continuations cannot be edited as user messages.');
    const prefix = path.slice(0, index).map((turn) => String(turn.id));
    const target = this.session(turnId);
    if ((target?.status ?? path[index].status) === 'unknown')
      fail('CONVERSATION_RESULT_UNKNOWN', '这条消息的结果尚未确认，请先核对执行结果。');
    let forkSession: string | undefined, parentSession: string | undefined;
    let forkBoundary: 'after' | undefined;
    let materializedFork: MaterializedFork | undefined;
    let inPlace = false;
    const intended = this.turnContext(path[index]);
    let newContext = !!intended?.new_context;
    if (!newContext && target && target.result?.model_started !== false && target.provider === 'antigravity') {
      this.assertInPlaceResend(path, index);
      const effective = target.native_session_id
        ? target
        : this.retainedResumedContext(conversationId, target);
      if (!effective?.native_session_id)
        fail('CONVERSATION_CONTEXT_UNAVAILABLE', '原会话上下文不可用，请退出编辑并开启新上下文后继续。');
      const saved = this.db
        .prepare('SELECT runtime_directory FROM agent_sessions WHERE id=?')
        .get(effective.id);
      if (typeof saved?.runtime_directory !== 'string')
        fail('CONVERSATION_CONTEXT_UNAVAILABLE', '原生运行环境未恢复，请退出编辑并开启新上下文后继续。');
      parentSession = effective.id;
      inPlace = true;
    } else if (!newContext && target && target.result?.model_started !== false) {
      this.assertForkAvailable(target.id);
      forkSession = target.id;
      newContext = false;
    } else if (!newContext && intended?.fork_from) {
      forkSession = intended.fork_from.session_id;
      forkBoundary = intended.fork_from.boundary;
      this.assertForkAvailable(forkSession, forkBoundary);
    } else if (!newContext && intended?.materialized_fork) {
      materializedFork = intended.materialized_fork;
    } else if (!newContext) {
      const previous = path.slice(0, index);
      const reset = previous.findLastIndex((turn) => !!turn.context_reset);
      parentSession =
        intended?.resume_from ??
        previous
          .slice(Math.max(0, reset))
          .filter((turn) => this.session(String(turn.id)))
          .at(-1)
          ?.id?.toString();
      newContext = !parentSession;
    }
    // Preview uses the same cut and context checks as the send path so unavailable
    // native contexts fail immediately instead of rejecting only after editing.
    if (parentSession && !forkSession && !materializedFork) {
      let resolvedParent = this.session(parentSession);
      for (
        let depth = 0;
        resolvedParent && !resolvedParent.native_session_id && resolvedParent.result?.model_started === false;
        depth++
      ) {
        if (depth >= 100)
          fail('CONVERSATION_CONTEXT_UNAVAILABLE', '原会话上下文链路需要核对，请开启新上下文后继续。');
        const savedTurn = this.db
          .prepare('SELECT * FROM conversation_turns WHERE id=? AND conversation_id=?')
          .get(resolvedParent.id, conversationId);
        if (!savedTurn) fail('CONVERSATION_CONTEXT_UNAVAILABLE', '原生会话不属于当前会话。');
        const context = this.turnContext(savedTurn);
        if (context?.fork_from) {
          this.assertForkAvailable(context.fork_from.session_id, context.fork_from.boundary);
          forkSession = context.fork_from.session_id;
          forkBoundary = context.fork_from.boundary;
          resolvedParent = null;
          parentSession = undefined;
          break;
        }
        if (context?.materialized_fork) {
          materializedFork = context.materialized_fork;
          resolvedParent = null;
          parentSession = undefined;
          break;
        }
        const prior = context?.resume_from;
        if (!prior) break;
        const owned = this.db
          .prepare('SELECT 1 FROM conversation_turns WHERE id=? AND conversation_id=?')
          .get(prior, conversationId);
        if (!owned) fail('CONVERSATION_CONTEXT_UNAVAILABLE', '原生会话不属于当前会话。');
        resolvedParent = this.session(prior);
        parentSession = resolvedParent?.id;
      }
      if (!forkSession && !materializedFork && resolvedParent) {
        if (resolvedParent.status === 'unknown')
          fail('CONVERSATION_RESULT_UNKNOWN', '上一条消息的结果尚未确认，请先核对执行结果。');
        if (!resolvedParent.native_session_id) {
          const retained = this.retainedResumedContext(conversationId, resolvedParent);
          if (retained) {
            resolvedParent = retained;
            parentSession = retained.id;
          } else if (resolvedParent.result?.model_started !== false) {
            fail('CONVERSATION_CONTEXT_UNAVAILABLE', '原会话上下文不可用，请退出编辑并开启新上下文后继续。');
          }
        }
        if (resolvedParent.native_session_id) {
          const saved = this.db
            .prepare('SELECT runtime_directory FROM agent_sessions WHERE id=?')
            .get(resolvedParent.id);
          if (typeof saved?.runtime_directory !== 'string')
            fail('CONVERSATION_CONTEXT_UNAVAILABLE', '原生运行环境未恢复，请退出编辑并开启新上下文后继续。');
          const owner = this.db.prepare('SELECT conversation_id FROM conversation_turns WHERE id=?').get(resolvedParent.id);
          if (owner?.conversation_id !== conversationId) {
            const materialized = this.forks.materialized(conversationId);
            if (materialized && materialized.source_session_id === resolvedParent.id) {
              materializedFork = materialized;
              parentSession = undefined;
            } else {
              this.assertForkAvailable(resolvedParent.id, 'after');
              forkSession = resolvedParent.id;
              forkBoundary = 'after';
            }
          } else {
            const boundary = this.resumeBoundary(conversationId, resolvedParent.id, new Set(prefix));
            forkSession = boundary.forkSession;
            if (boundary.resumeSession) parentSession = boundary.resumeSession;
            this.insertCompactions(prefix, boundary.compactionTurns ?? [], conversationId);
          }
        }
      }
    }
    return {
      prefix,
      forkSession,
      forkBoundary,
      materializedFork,
      parentSession,
      newContext,
      strategy: forkSession
        ? ('fork' as const)
        : newContext
          ? ('new_context' as const)
          : inPlace
            ? ('in_place' as const)
            : ('retry' as const),
    };
  }
  /**
   * Antigravity ACP has no rewind or mid-history cut (its `session/fork` only branches
   * from the latest head), so an earlier message cannot be cut out of its native context.
   * Only the latest message may be resent, by continuing the same native session, and only
   * when it left nothing the model would see that the edited message is meant to replace:
   * no reply and no file change.
   */
  private assertInPlaceResend(path: Row[], index: number) {
    const turn = path[index];
    if (index !== path.length - 1)
      fail('CONVERSATION_FORK_UNAVAILABLE', 'Antigravity 不支持回退历史，只能重发最后一条消息。');
    if (String(turn.assistant_text ?? '').trim())
      fail('CONVERSATION_FORK_UNAVAILABLE', '这条消息已有回复。Antigravity 无法撤回原回复，请直接发送新消息继续。');
    // The change ledger is created lazily by ConversationChanges.
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_file_changes'").get() &&
        this.db.prepare('SELECT 1 FROM conversation_file_changes WHERE session_id=? LIMIT 1').get(String(turn.id)))
      fail('CONVERSATION_FORK_UNAVAILABLE', '这条消息已修改文件。Antigravity 无法回退这一轮，请直接发送新消息继续。');
  }
  editPreview(input: unknown): {
    allowed: boolean;
    reason: string | null;
    message: string | null;
    strategy: 'retry' | 'fork' | 'new_context' | 'in_place' | 'unavailable';
    branch_id: string | null;
  } {
    const { conversation_id, turn_id } =
      conversationProcedures['conversations.edit_preview'].parse(input);
    this.row(conversation_id);
    const owned = this.db
      .prepare('SELECT conversation_id FROM conversation_turns WHERE id=?')
      .get(turn_id);
    if (!owned || !this.branchStore.ids(conversation_id).includes(turn_id))
      fail('SCOPE_DENIED', '消息不属于此会话。');
    try {
      const plan = this.editPlan(conversation_id, turn_id);
      return {
        allowed: true,
        reason: null,
        message: null,
        strategy: plan.strategy,
        branch_id: this.branchStore.currentId(conversation_id),
      };
    } catch (error) {
      const safe = publicError(error);
      return {
        allowed: false,
        reason: safe.code,
        message: safe.message,
        strategy: 'unavailable',
        branch_id: this.branchStore.currentId(conversation_id),
      };
    }
  }
  /** Deterministic per (message, revision), so a retried rewind finds its own branch. */
  private rewindAttempt(conversationId: string, turnId: string, revision: number) {
    return 'rewind:' + conversationId + ':' + turnId + ':' + revision;
  }
  /**
   * What rewinding to `turn_id` would remove: the same availability rules as an edit
   * (the next message must be able to cut the native context there), plus the file
   * changes recorded by that message and every later one on the current version.
   */
  rewindPreview(input: unknown) {
    const { conversation_id, turn_id } = conversationProcedures['conversations.rewind_preview'].parse(input);
    const row = this.row(conversation_id);
    const path = this.branchStore.ids(conversation_id);
    const at = path.indexOf(turn_id);
    if (at < 0) fail('SCOPE_DENIED', '消息不属于当前会话版本。');
    let allowed = true, reason: string | null = null, message: string | null = null;
    try {
      const plan = this.editPlan(conversation_id, turn_id);
      if (plan.strategy === 'in_place')
        fail('CONVERSATION_FORK_UNAVAILABLE', 'Antigravity 不支持回退历史，只能编辑并重发最后一条消息。');
    } catch (error) {
      const safe = publicError(error);
      allowed = false; reason = safe.code; message = safe.message;
    }
    const removed = new Set(path.slice(at));
    const visiblePath = this.pathRows(conversation_id, true);
    const removedOwnTurns = visiblePath.filter(
      (turn) => removed.has(String(turn.id)) && turn.conversation_id === conversation_id,
    );
    const { visibleSwarmRows, workerSessionsByTurn, memberBySessionId } =
      this.resolveSwarmChangeScopes(conversation_id, visiblePath);
    const sessionMap = new Map<string, ChangeSession>();
    for (const turn of removedOwnTurns) {
      const turnId = String(turn.id);
      const memberId = memberBySessionId.get(turnId);
      sessionMap.set(turnId, { id: turnId, ...(memberId ? { member_id: memberId } : {}) });
      for (const worker of workerSessionsByTurn.get(turnId) ?? []) {
        if (!sessionMap.has(worker.id)) sessionMap.set(worker.id, worker);
      }
    }
    const earliestRemovedAt = removedOwnTurns.length ? String(removedOwnTurns[0]!.created_at ?? '') : '';
    if (earliestRemovedAt) {
      for (const row of visibleSwarmRows) {
        if (row.created_at >= earliestRemovedAt && !sessionMap.has(row.session_id)) {
          sessionMap.set(row.session_id, { id: row.session_id, member_id: row.member_name });
        }
      }
    }
    const sessions: ChangeSession[] = [...sessionMap.values()];
    // File evidence is advisory here: an unreadable ledger must not block a conversation rewind.
    let changes: ReturnType<ConversationChanges['summary']> | null = null, changesError: string | null = null;
    let restoreOperationIds: string[] = [];
    try {
      this.changes ??= new ConversationChanges(this.db, this.ports.host);
      changes = this.changes.summary(String(row.project_id), sessions);
      restoreOperationIds = this.changes.restorableOperations(String(row.project_id), sessions);
    } catch (error) {
      changesError = publicError(error).message;
    }
    return {
      allowed, reason, message,
      branch_id: this.branchStore.currentId(conversation_id),
      removed_turns: removed.size,
      session_ids: sessions.map(session => session.id),
      changes,
      changes_error: changesError,
      restore_operation_ids: restoreOperationIds,
    };
  }
  /**
   * Rewind: a new version whose path ends just before `turn_id`. Nothing is executed or
   * erased; the original stays under Versions, and the next message cuts the native
   * context at the same boundary an edit-and-resend would use.
   */
  async rewind(input: unknown): Promise<Conversation> {
    const args = conversationProcedures['conversations.rewind'].parse(input);
    try {
      const attempt = this.rewindAttempt(args.conversation_id, args.turn_id, args.expected_revision);
      const branchId = 'branch-' + hash(attempt).slice(7, 47);
      const row = this.row(args.conversation_id);
      this.assertWritable(row);
      if (this.branchStore.currentId(args.conversation_id) === branchId && Number(row.revision) === args.expected_revision + 1)
        return this.get(args.conversation_id);
      if (Number(row.revision) !== args.expected_revision)
        fail('VERSION_CONFLICT', '会话已更新，请重新读取后再回退。');
      const plan = this.editPlan(args.conversation_id, args.turn_id);
      if (plan.strategy === 'in_place')
        fail('CONVERSATION_FORK_UNAVAILABLE', 'Antigravity 不支持回退历史，只能编辑并重发最后一条消息。');
      this.branchMutations.add(args.conversation_id);
      try {
        await this.sessions.conversationRuntimes?.closeConversation(args.conversation_id);
        if (Number(this.row(args.conversation_id).revision) !== args.expected_revision)
          fail('VERSION_CONFLICT', '会话已更新，请重新读取后再回退。');
        this.assertWritable(this.row(args.conversation_id));
        this.assertInactive(this.row(args.conversation_id), true, 'none');
        this.db.exec('BEGIN IMMEDIATE');
        try {
          this.branchStore.fork(args.conversation_id, args.turn_id, plan.prefix, attempt, '回退到此消息之前');
          this.fenceHistory(args.conversation_id);
          this.db
            .prepare('UPDATE conversations SET revision=revision+1,updated_at=? WHERE id=?')
            .run(new Date().toISOString(), args.conversation_id);
          this.db.exec('COMMIT');
        } catch (error) {
          this.db.exec('ROLLBACK');
          throw error;
        }
      } finally {
        this.branchMutations.delete(args.conversation_id);
      }
      return this.get(args.conversation_id);
    } catch (error) {
      markRequestRejected(error);
      throw error;
    }
  }
  async selectBranch(input: unknown): Promise<Conversation> {
    const args = conversationProcedures['conversations.branch.select'].parse(input);
    try {
      const row = this.row(args.conversation_id),
        current = this.branchStore.currentId(args.conversation_id);
      this.assertWritable(row);
      if (
        Number(row.revision) !== args.expected_revision &&
        !(current === args.branch_id && Number(row.revision) === args.expected_revision + 1)
      )
        fail('VERSION_CONFLICT', '会话已更新，请重新读取版本。');
      if (current === args.branch_id) return this.get(args.conversation_id);
      if (
        !this.branchStore.list(args.conversation_id).some((branch) => branch.id === args.branch_id)
      )
        fail('SCOPE_DENIED', '此版本不属于当前会话。');
      this.assertInactive(row);
      this.branchMutations.add(args.conversation_id);
      try {
        await this.sessions.conversationRuntimes?.closeConversation(args.conversation_id);
        if (Number(this.row(args.conversation_id).revision) !== args.expected_revision)
          fail('VERSION_CONFLICT', '会话已更新，请重新读取版本。');
        this.assertWritable(this.row(args.conversation_id));
        this.assertInactive(this.row(args.conversation_id), true);
        this.db.exec('BEGIN IMMEDIATE');
        try {
          this.branchStore.select(args.conversation_id, args.branch_id);
          this.fenceHistory(args.conversation_id);
          this.db
            .prepare('UPDATE conversations SET revision=revision+1,updated_at=? WHERE id=?')
            .run(new Date().toISOString(), args.conversation_id);
          this.db.exec('COMMIT');
        } catch (error) {
          this.db.exec('ROLLBACK');
          throw error;
        }
      } finally {
        this.branchMutations.delete(args.conversation_id);
      }
      return this.get(args.conversation_id);
    } catch (error) {
      markRequestRejected(error);
      throw error;
    }
  }
  async resend(input: unknown): Promise<{ conversation: Conversation; turn: ConversationTurn }> {
    const args = conversationProcedures['conversations.resend'].parse(input),
      requestHash = hash(canonical(args));
    let recorded = false;
    try {
      const existing = this.db
        .prepare('SELECT * FROM conversation_resends WHERE id=? OR (conversation_id=? AND key=?)')
        .get(args.id, args.conversation_id, args.idempotency_key);
      if (existing) {
        if (
          existing.id !== args.id ||
          existing.conversation_id !== args.conversation_id ||
          existing.request_hash !== requestHash
        )
          fail('IDEMPOTENCY_CONFLICT', '此重发编号已绑定其他请求。');
        return { conversation: this.get(args.conversation_id), turn: this.getTurn(args.id) };
      }
      if (
        this.db
          .prepare('SELECT 1 FROM conversation_turns WHERE id=? OR (conversation_id=? AND key=?)')
          .get(args.id, args.conversation_id, args.idempotency_key)
      )
        fail('IDEMPOTENCY_CONFLICT', '请为编辑重发使用新的消息编号。');
      if (this.get(args.conversation_id).revision !== args.expected_revision)
        fail('VERSION_CONFLICT', '会话已更新，请重新读取后发送。');
      const plan = this.editPlan(args.conversation_id, args.turn_id);
      this.branchMutations.add(args.conversation_id);
      try {
        await this.sessions.conversationRuntimes?.closeConversation(args.conversation_id);
        this.assertWritable(this.row(args.conversation_id));
        this.assertInactive(this.row(args.conversation_id), true, 'none');
        const { turn_id: _source, ...send } = args;
        return await this.sendIntent(
          { ...send, new_context: plan.newContext },
          'user',
          () => {
            recorded = true;
          },
          {
            ...plan,
            requestHash,
            source: args.turn_id,
            branchTitle: args.text,
            resendRequest: args,
          },
        );
      } finally {
        this.branchMutations.delete(args.conversation_id);
      }
    } catch (error) {
      if (!recorded) markRequestRejected(error);
      throw error;
    }
  }
  async send(
    input: unknown,
    queueInputId?: string,
    origin: 'user' | 'system' = 'user',
    assertCurrent?: () => void,
  ): Promise<{ conversation: Conversation; turn: ConversationTurn }> {
    let recorded = false;
    try {
      const id = input && typeof input === 'object' && 'id' in input ? String(input.id) : '';
      if (id && this.background.turn(id).background_resume && !this.backgroundSubmissions.has(id))
        fail(
          'SYSTEM_CONTINUATION_MANAGED',
          'Background continuation turns are managed by the server. Send a new owner message instead.',
        );
      const conversationId =
        input && typeof input === 'object' && 'conversation_id' in input
          ? String((input as { conversation_id: unknown }).conversation_id)
          : '';
      if (conversationId && this.openSwarmRouter?.owns(conversationId)) {
        // The Swarm coordinator owns this chat: a server continuation would race it.
        if (origin === 'system')
          fail('BUSY', 'An open Swarm coordinates this conversation; the continuation waits until it closes.');
        const routed = await this.openSwarmRouter.send(input as Record<string, any>);
        if (routed) {
          recorded = true;
          return routed;
        }
      }
      return await this.sendIntent(
        input,
        origin,
        () => {
          recorded = true;
        },
        undefined,
        undefined,
        queueInputId,
        undefined,
        undefined,
        assertCurrent,
      );
    } catch (error) {
      if (!recorded) markRequestRejected(error);
      throw error;
    }
  }
  private collectActiveContextAndRecovery(conversationId: string, beforeTurn?: string): {
    turns: CcTranscriptTurnInput[];
    recovery: PostCompactRecoveryInfo;
  } {
    const convRow = this.row(conversationId);
    const projectId = String(convRow.project_id);
    const settings = parse<ConversationSettings>(
      convRow.settings_json,
      conversationSettingsSchema.parse({}),
    );
    const path = this.pathRows(conversationId);
    const end = beforeTurn ? path.findIndex(row => row.id === beforeTurn) : -1;
    const allRows = end < 0 ? path : path.slice(0, end);

    // Find the start of the current active context window (including any latest handoff/compact anchor).
    let startIdx = 0;
    for (let i = 0; i < allRows.length; i++) {
      const r = allRows[i]!;
      const session = this.session(String(r.id));
      if (this.isContextBoundaryRow({ ...r, session_id: session?.id ?? null, session_status: session?.status ?? null })) {
        startIdx = i;
      }
    }
    const activeRows = allRows.slice(startIdx);
    const editedFiles: string[] = [];
    const readFiles: string[] = [];
    const mentionedTexts: string[] = [];
    const turns: CcTranscriptTurnInput[] = [];

    const convCheckoutId = convRow.checkout_id ? String(convRow.checkout_id) : 'primary';
    let hostRef: Host | null = null;
    let checkoutRoot: string | null = null;
    try {
      const h = this.ports.host(projectId);
      if (!h.closed) {
        hostRef = h;
        const matchedCheckout = h.checkouts
          .list()
          .find((c) => c.checkout_id === convCheckoutId);
        checkoutRoot = matchedCheckout?.code_root ?? h.files.root;
      }
    } catch {
      hostRef = null;
      checkoutRoot = null;
    }

    const hasSessionEventsTable = Boolean(
      this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_events'")
        .get(),
    );

    const extractReadPathsFromPayload = (rawPayload: unknown, out: string[]) => {
      if (!rawPayload || typeof rawPayload !== 'object') return;
      const rec = rawPayload as Record<string, unknown>;
      const result = rec.result as { error?: unknown; data?: { error?: unknown } } | undefined;
      if (result?.error || result?.data?.error) return;
      const name = String(rec.tool ?? rec.name ?? rec.tool_name ?? '').replace(
        /^mcp__crossnode__|^crossnode_/,
        '',
      );
      const argsObj =
        (rec.arguments && typeof rec.arguments === 'object' ? rec.arguments : null) ??
        (rec.input && typeof rec.input === 'object' ? rec.input : null);
      if (
        (name === 'files_read' ||
          name === 'documents_read' ||
          name === 'images_read' ||
          name === 'Read') &&
        argsObj &&
        typeof argsObj === 'object'
      ) {
        const a = argsObj as Record<string, unknown>;
        if (typeof a.path === 'string') {
          const safe = normalizeSafeRelativeRecoveryPath(a.path, checkoutRoot);
          if (safe) out.push(safe);
        }
        if (typeof a.file_path === 'string') {
          const safe = normalizeSafeRelativeRecoveryPath(a.file_path, checkoutRoot);
          if (safe) out.push(safe);
        }
        if (Array.isArray(a.paths)) {
          for (const p of a.paths) {
            if (typeof p === 'string') {
              const safe = normalizeSafeRelativeRecoveryPath(p, checkoutRoot);
              if (safe) out.push(safe);
            }
          }
        }
        if (Array.isArray(a.items)) {
          for (const item of a.items) {
            if (item && typeof item === 'object' && typeof (item as { path?: unknown }).path === 'string') {
              const safe = normalizeSafeRelativeRecoveryPath(
                (item as { path: string }).path,
                checkoutRoot,
              );
              if (safe) out.push(safe);
            }
          }
        }
      }
      if (Array.isArray(rec.content)) {
        for (const block of rec.content) {
          if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'tool_use') {
            extractReadPathsFromPayload(block, out);
          }
        }
      }
      if (rec.message && typeof rec.message === 'object') {
        extractReadPathsFromPayload(rec.message, out);
      }
      if (rec.event && typeof rec.event === 'object') {
        extractReadPathsFromPayload(rec.event, out);
      }
    };

    for (const r of activeRows) {
      const turnId = String(r.id);
      const session = this.session(turnId);
      const status = session?.status ?? String(r.status);
      if (r.kind === 'compact' && r.compact_mode === 'crossnode_cc' && status !== 'succeeded') continue;
      if (['failed', 'cancelled'].includes(status) && (!session || session.result?.model_started === false)) {
        continue;
      }
      const parsedHandoff = parse<{
        handoff_summary?: ConversationHandoffSummary | null;
      } | null>(r.handoff_json, null);
      const userText = String(r.text ?? '');
      const assistantText = extractNextStepsFromText(String(r.assistant_text ?? '')).text;
      if (userText) mentionedTexts.push(userText);
      if (assistantText) mentionedTexts.push(assistantText);

      const turnChangedFiles: string[] = [];
      const turnReadFiles: string[] = [];
      const rowCheckoutId = r.checkout_id ? String(r.checkout_id) : 'primary';

      if (hostRef && r.grant_id && rowCheckoutId === convCheckoutId) {
        try {
          const ops = hostRef.store.db
            .prepare(
              `SELECT result_json FROM operations
               WHERE grant_id = ? AND tool = 'changes_apply' AND status = 'succeeded'
               ORDER BY created_at DESC, id DESC LIMIT 40`,
            )
            .all(String(r.grant_id));
          for (const op of ops.reverse()) {
            const res = parse<{
              checkout_id?: unknown;
              files?: Array<{ path?: unknown }>;
            } | null>(op.result_json, null);
            if (res?.checkout_id && String(res.checkout_id) !== convCheckoutId) continue;
            for (const f of res?.files ?? []) {
              if (typeof f?.path === 'string') {
                const safe = normalizeSafeRelativeRecoveryPath(f.path, checkoutRoot);
                if (safe) turnChangedFiles.push(safe);
              }
            }
          }
        } catch {
          /* Best-effort P0 host operation extraction. */
        }
      }

      if (hasSessionEventsTable && rowCheckoutId === convCheckoutId) {
        try {
          const evRows = this.db
            .prepare(
              `SELECT payload_json FROM session_events
               WHERE session_id = ? AND kind IN ('host.tool_result', 'tool.call', 'assistant.tool_use', 'assistant.message', 'native', 'native.event')
               ORDER BY seq DESC LIMIT 120`,
            )
            .all(turnId);
          for (const ev of evRows.reverse()) {
            const payload = parse<unknown>(ev.payload_json, null);
            extractReadPathsFromPayload(payload, turnReadFiles);
          }
        } catch {
          /* Best-effort session_events read tool extraction. */
        }
      }

      for (const f of turnChangedFiles) editedFiles.push(f);
      for (const f of turnReadFiles) readFiles.push(f);

      turns.push({
        id: turnId,
        kind:
          r.kind === 'compact'
            ? 'compact'
            : r.kind === 'agent_handoff'
              ? 'agent_handoff'
              : 'message',
        user_text: userText,
        assistant_text: assistantText,
        created_at: String(r.created_at ?? ''),
        changed_files: turnChangedFiles,
        read_files: turnReadFiles,
        handoff_summary: parsedHandoff?.handoff_summary ?? null,
      });
    }

    // Newest files first for top-5 Post-Compact workspace recovery.
    const newestEditedFirst = [...editedFiles].reverse();
    const newestReadFirst = [...readFiles].reverse();
    const workspaceRoot = checkoutRoot;

    const pendingTasks: string[] = [];
    try {
      const activeGoal = this.db
        .prepare(
          "SELECT objective FROM conversation_goals WHERE conversation_id=? AND status IN ('active','paused') ORDER BY updated_at DESC LIMIT 1",
        )
        .get(conversationId);
      if (activeGoal?.objective) {
        pendingTasks.push(`Active Goal: ${String(activeGoal.objective).trim()}`);
      }
    } catch {
      /* Goals table optional. */
    }
    try {
      const queuedInputs = this.db
        .prepare(
          "SELECT text FROM conversation_interjections WHERE conversation_id=? AND status IN ('queued','paused') ORDER BY created_at ASC LIMIT 5",
        )
        .all(conversationId);
      for (const q of queuedInputs) {
        if (q.text && String(q.text).trim()) {
          pendingTasks.push(`Queued user message: ${String(q.text).trim().slice(0, 200)}`);
        }
      }
    } catch {
      /* Interjections table optional. */
    }

    const activeSkills: string[] = [];
    try {
      if (
        this.db
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='extensions'")
          .get()
      ) {
        const disabledSet = new Set(settings.disabled_extension_ids ?? []);
        const allowedSet = settings.extension_ids ? new Set(settings.extension_ids) : null;
        const extRows = this.db
          .prepare('SELECT id, name, kind FROM extensions WHERE archived_at IS NULL LIMIT 100')
          .all();
        for (const ext of extRows) {
          const extId = String(ext.id ?? '');
          if (!extId || disabledSet.has(extId)) continue;
          if (allowedSet && !allowedSet.has(extId)) continue;
          if (String(ext.kind ?? '') === 'skill') {
            activeSkills.push(String(ext.name ?? extId));
          }
        }
      }
    } catch {
      /* Extensions table optional in unit tests. */
    }

    const recovery = buildPostCompactRecovery({
      editedFiles: newestEditedFirst,
      readFiles: newestReadFirst,
      mentionedTexts,
      workspaceRoot,
      gitStatusSummary: null,
      pendingTasks,
      activeSkills,
      maxFiles: 5,
    });

    return { turns, recovery };
  }

  pendingHandoff(id: string): string | null {
    const anchor = this.pendingHandoffAnchor(id);
    return anchor ? this.buildHandoffXmlFromAnchorRow(anchor, this.get(id)) : null;
  }

  private pendingHandoffAnchor(conversationId: string): Row | null {
    const rows = this.pathRows(conversationId);
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i]!;
      const session = this.session(String(r.id));
      const status = session?.status ?? String(r.status);
      if (['failed', 'cancelled'].includes(status) &&
          (!session || session.result?.model_started === false ||
           (r.kind === 'compact' && r.compact_mode === 'crossnode_cc'))) {
        continue;
      }
      if (r.kind === 'agent_handoff' && status === 'succeeded') {
        return r;
      }
      if (r.kind === 'compact' && r.compact_mode === 'crossnode_cc' && status === 'succeeded') {
        return r;
      }
      // A normal turn after the anchor already started/continued the post-handoff native session.
      return null;
    }
    return null;
  }

  private buildHandoffXmlFromAnchorRow(anchorRow: Row, conversation: Conversation): string {
    const parsedHandoff = parse<{
      handoff_summary?: ConversationHandoffSummary | null;
      agent_handoff?: ConversationAgentHandoffMeta | null;
      recovery?: PostCompactRecoveryInfo | null;
      custom_instructions?: string | null;
    } | null>(anchorRow.handoff_json, null);

    const isAgentSwitch = anchorRow.kind === 'agent_handoff';
    const handoffMode: ConversationHandoffMode =
      parsedHandoff?.agent_handoff?.handoff_mode ?? 'cc_compact';
    const summaryObj =
      parsedHandoff?.handoff_summary ??
      buildConversationHandoffSummary({
        engine: 'crossnode_cc',
        rawText: String(anchorRow.assistant_text ?? ''),
        recovery: parsedHandoff?.recovery ?? null,
        customInstructions: parsedHandoff?.custom_instructions ?? null,
      });

    return buildCrossnodeHandoffXml({
      kind: isAgentSwitch ? 'agent_handoff' : 'cc_compact',
      handoff_mode: handoffMode,
      handoff_summary: summaryObj,
      from_agent: parsedHandoff?.agent_handoff?.from ?? null,
      to_agent:
        parsedHandoff?.agent_handoff?.to ??
        (conversation.agent_profile
          ? {
              name: conversation.agent_profile.name,
              provider: conversation.agent_profile.provider,
              model: conversation.runtime_options.model ?? conversation.agent_profile.model ?? null,
            }
          : null),
    });
  }

  private finalizeCcCompactTurn(sessionId: string): void {
    this.flushLiveProjection(sessionId);
    const row = this.db.prepare('SELECT * FROM conversation_turns WHERE id=?').get(sessionId);
    if (!row || row.kind !== 'compact' || row.compact_mode !== 'crossnode_cc') return;

    const prevProj = parse<Record<string, unknown> | null>(row.projection_json, null);
    const rawText =
      typeof prevProj?.text === 'string' && prevProj.text
        ? prevProj.text
        : String(row.assistant_text ?? '');
    const existingMeta = parse<{
      handoff_summary?: ConversationHandoffSummary | null;
      recovery?: PostCompactRecoveryInfo | null;
      custom_instructions?: string | null;
    } | null>(row.handoff_json, null);

    // A successful CC turn is already a boundary. Build any fallback from its input history.
    const { turns: priorTurns, recovery: freshRecovery } = this.collectActiveContextAndRecovery(
      String(row.conversation_id), sessionId,
    );
    const recovery = existingMeta?.recovery ?? freshRecovery;
    const customInstructions = existingMeta?.custom_instructions ?? null;

    let handoffSummary = buildConversationHandoffSummary({
      engine: 'crossnode_cc',
      rawText,
      recovery,
      customInstructions,
    });

    if (!handoffSummary.raw_summary || handoffSummary.sections.length === 0) {
      const fallback = buildDeterministicCcSummary({
        turns: priorTurns,
        recovery,
        ...(customInstructions ? { instructions: customInstructions } : {}),
      });
      handoffSummary = {
        engine: 'crossnode_cc',
        raw_summary: handoffSummary.raw_summary || fallback.raw_summary,
        sections: handoffSummary.sections.length > 0 ? handoffSummary.sections : fallback.sections,
        recovery,
        custom_instructions: customInstructions,
      };
    }

    const cleanSummaryText = handoffSummary.raw_summary;
    const nextProj = prevProj
      ? JSON.stringify({
          ...prevProj,
          text: cleanSummaryText,
          characters: cleanSummaryText.length,
        })
      : row.projection_json;

    this.db
      .prepare(
        'UPDATE conversation_turns SET assistant_text=?,projection_json=?,handoff_json=?,updated_at=? WHERE id=?',
      )
      .run(
        cleanSummaryText,
        nextProj ?? null,
        JSON.stringify({
          handoff_summary: handoffSummary,
          recovery,
          custom_instructions: customInstructions,
          requested_mode: (existingMeta as { requested_mode?: CompactMode } | null)?.requested_mode,
        }),
        new Date().toISOString(),
        sessionId,
      );
  }

  buildCompactHandoffSummaryText(conversationId: string): string | null {
    try {
      const prepared = this.ruleHandoff({
        conversation_id: conversationId,
        handoff_mode: 'cc_compact',
      });
      return prepared.summary || null;
    } catch {
      return null;
    }
  }

  private readonly handoffPreviews = new Map<string, {
    controller: AbortController;
    stamp: string;
    prepared?: ConversationPreparedHandoff;
  }>();
  private readonly cancelledHandoffPrepareIds = new Map<string, number>();

  private handoffStamp(conversation: Conversation, instructions?: string) {
    return hash(canonical({
      revision: conversation.revision, profile: conversation.agent_profile_id,
      profileRevision: this.profiles.get(conversation.agent_profile_id).revision,
      checkout: [conversation.checkout_id, conversation.checkout_generation],
      last: this.activePathLastTurnId(conversation.id), instructions: instructions ?? null,
    }));
  }

  private async enrichRecovery(conversation: Conversation, recovery: PostCompactRecoveryInfo) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const host = this.ports.host(conversation.project_id);
      const ctx = await host.checkouts.resolveContext(undefined, conversation.checkout_id);
      if (host.closed || ctx.checkout_generation !== conversation.checkout_generation) return;
      const [files, git] = await Promise.all([
        enrichPostCompactRecoveryFiles(recovery.recent_files, async (relative) => {
          const bytes = await ctx.files.readBytes(relative, POST_COMPACT_MAX_FILE_BYTES);
          return decodeTextBytes(bytes).content;
        }),
        Promise.race([
          gitStatus(ctx.files, 64, { includeStats: true })
            .then(status => formatRealGitStatusSummary(status)).catch(() => null),
          new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 4000); }),
        ]),
      ]);
      if (host.closed || host.checkouts.getOptional(ctx.checkout_id)?.generation !== ctx.checkout_generation) return;
      recovery.recent_files = files;
      recovery.git_status_summary = git;
    } catch {
      // Missing, moved or inaccessible checkout: keep path-only recovery, never fall back to primary.
    } finally {
      clearTimeout(timer);
    }
  }

  /** An isolated session uses the source profile without appending to its native thread or branch. */
  private async generateHandoff(conversation: Conversation, prompt: string, signal: AbortSignal) {
    const profile = this.profiles.get(conversation.agent_profile_id);
    if (profile.archived_at) fail('AGENT_PROFILE_ARCHIVED', 'Source Agent is unavailable.');
    const host = this.ports.host(conversation.project_id);
    const id = 'handoff_' + randomUUID();
    const check = () => {
      if (signal.aborted) fail('CANCELLED', 'Handoff generation was cancelled or timed out.');
    };
    let launched = false;
    const cancel = () => { void this.sessions.cancel(id).catch(() => {}); };
    try {
      await this.ports.validate(profile);
      check();
      const grant = await this.ports.issueGrant({
        project_id: conversation.project_id, session_id: id,
        ...(conversation.checkout_id !== 'primary' ? { checkout_id: conversation.checkout_id } : {}),
        ...permissionAuthorization('read_only', []), artifact_ids: [],
      });
      check();
      if (this.profiles.get(profile.id).revision !== profile.revision)
        fail('VERSION_CONFLICT', 'Source Agent changed during preparation.');
      const controls = profile.provider === 'claude' ? undefined : defaultNativeControls(profile.provider, 'read_only');
      this.ports.launch({
        id, project_id: conversation.project_id, grant_id: grant.id, agent_profile_id: profile.id,
        expected_profile_revision: profile.revision, prompt, idempotency_key: id,
        runtime_options: conversation.runtime_options, timeout_ms: 120_000,
        attachments: [], extension_ids: [], disabled_extension_ids: [],
        ...(controls ? { native_controls: controls } : {}),
      }, host);
      launched = true;
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) {
        cancel();
        check();
      }
      while (true) {
        check();
        const session = this.sessions.get(id);
        if (!activeStates.has(session.status)) {
          if (session.status !== 'succeeded') fail('HANDOFF_FAILED', 'Source Agent failed to generate a summary.');
          let output = this.assistantOutputs.read(id, session.status, '');
          for (let page = 1; output.rebuilding && page < 32; page++) output = this.assistantOutputs.read(id, session.status, '');
          if (output.rebuilding) fail('HANDOFF_FAILED', 'Source output was too long.');
          const message = output.messages.find(m => m.id === output.final_message_id) ??
            output.messages.filter(m => m.channel !== 'progress').at(-1);
          return message?.text ?? '';
        }
        await new Promise(resolve => setTimeout(resolve, 120));
      }
    } finally {
      signal.removeEventListener('abort', cancel);
      if (launched && signal.aborted) cancel();
      if (!launched) {
        for (const grant of host.config.grants.filter(g => g.session_id === id))
          await this.ports.abandonGrant(host, grant.id, id);
      }
    }
  }

  async prepareHandoff(input: unknown): Promise<ConversationPreparedHandoff> {
    const args = conversationProcedures['conversations.prepare_handoff'].parse(input);
    const conversation = this.get(args.conversation_id);
    const key = (id: string) => JSON.stringify([conversation.id, id]);
    const now = Date.now();
    for (const [ck, expiresAt] of this.cancelledHandoffPrepareIds) {
      if (expiresAt <= now) this.cancelledHandoffPrepareIds.delete(ck);
    }
    if (args.cancel_prepare_id) {
      const k = key(args.cancel_prepare_id);
      this.handoffPreviews.get(k)?.controller.abort();
      this.handoffPreviews.delete(k);
      if (this.cancelledHandoffPrepareIds.size >= 128) {
        const oldest = this.cancelledHandoffPrepareIds.keys().next().value;
        if (oldest !== undefined) this.cancelledHandoffPrepareIds.delete(oldest);
      }
      this.cancelledHandoffPrepareIds.set(k, now + 60_000);
      return this.ruleHandoff({ conversation_id: conversation.id, handoff_mode: 'clean' });
    }
    const deep = args.handoff_mode === 'cc_compact' && args.compact_strategy === 'llm';
    if (!deep) {
      const result = this.ruleHandoff(args);
      if (result.handoff_summary.recovery && args.compact_strategy === 'deterministic')
        await this.enrichRecovery(conversation, result.handoff_summary.recovery);
      return result;
    }
    this.assertWritable(this.row(conversation.id));
    if (conversation.active_session_id || this.pending.has(conversation.id) ||
        this.interjections.hasOutstanding(conversation.id) || this.branchMutations.has(conversation.id) ||
        this.openSwarmRouter?.isCoordinatorBusy?.(conversation.id))
      fail('BUSY', 'Wait for the conversation to become idle.');
    const prepareId = args.prepare_id ?? randomUUID();
    const k = key(prepareId);
    if (this.cancelledHandoffPrepareIds.delete(k)) {
      fail('CANCELLED', 'Handoff generation was cancelled before starting.');
    }
    if (this.handoffPreviews.has(k) || this.handoffPreviews.size >= 32)
      fail('BUSY', 'A handoff preview is already running or the preview limit was reached.');
    const stamp = this.handoffStamp(conversation, args.instructions);
    const controller = new AbortController();
    this.handoffPreviews.set(k, { controller, stamp });
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
    try {
      const { turns, recovery } = this.collectActiveContextAndRecovery(conversation.id);
      if (!turns.length) fail('CONVERSATION_CONTEXT_UNAVAILABLE', 'There are no messages to summarize.');
      const prompt = buildCcCompactPrompt({
        transcriptText: microcompactTranscriptTurns(turns), isNativeResume: false, instructions: args.instructions,
      });
      const [rawText] = await Promise.race([
        Promise.all([this.generateHandoff(conversation, prompt, signal), this.enrichRecovery(conversation, recovery)]),
        new Promise<never>((_, reject) => signal.addEventListener('abort', () =>
          reject(new Error('Handoff generation cancelled or timed out.')), { once: true })),
      ]);
      if (signal.aborted || this.handoffStamp(this.get(conversation.id), args.instructions) !== stamp)
        fail('VERSION_CONFLICT', 'Conversation changed during handoff generation.');
      const summary = buildConversationHandoffSummary({
        engine: 'crossnode_cc', rawText, recovery, customInstructions: args.instructions, generatedBy: 'llm',
      });
      if (summary.sections.length !== 9 || summary.raw_summary.length > 40_000)
        fail('HANDOFF_FAILED', 'Source Agent returned an incomplete or oversized summary.');
      const prepared: ConversationPreparedHandoff = {
        conversation_id: conversation.id, prepare_id: prepareId, handoff_mode: args.handoff_mode,
        recommended_mode: recommendHandoffMode(turns.length), turn_count: turns.length,
        summary: summary.raw_summary, handoff_summary: summary,
      };
      this.handoffPreviews.set(k, { controller, stamp, prepared });
      setTimeout(() => {
        if (this.handoffPreviews.get(k)?.controller === controller) this.handoffPreviews.delete(k);
      }, 15 * 60_000).unref();
      return prepared;
    } catch (error) {
      if (this.handoffPreviews.get(k)?.controller === controller) this.handoffPreviews.delete(k);
      throw error;
    }
  }

  private ruleHandoff(input: unknown): ConversationPreparedHandoff {
    const args = conversationProcedures['conversations.prepare_handoff'].parse(input);
    const conversation = this.get(args.conversation_id);
    const { turns, recovery } = this.collectActiveContextAndRecovery(conversation.id);
    const contentTurns = turns.filter((t) => t.user_text.trim() || t.assistant_text.trim());
    const recommended = recommendHandoffMode(contentTurns.length);
    const mode = args.handoff_mode;

    let handoffSummary: ConversationHandoffSummary;
    if (mode === 'clean') {
      handoffSummary = {
        engine: 'clean',
        raw_summary: '',
        sections: [],
        recovery: null,
        custom_instructions: args.instructions ?? null,
      };
    } else if (mode === 'replay_recent') {
      const replayText = buildReplayRecentSummary(contentTurns, {
        ...(args.instructions ? { instructions: args.instructions } : {}),
      });
      handoffSummary = buildConversationHandoffSummary({
        engine: 'replay_recent',
        rawText: replayText,
        recovery,
        customInstructions: args.instructions ?? null,
      });
    } else {
      const priorCc =
        contentTurns.length === 1 &&
        contentTurns[0]?.handoff_summary?.engine === 'crossnode_cc' &&
        !args.instructions
          ? contentTurns[0].handoff_summary
          : null;
      if (priorCc) {
        handoffSummary = {
          ...priorCc,
          recovery: priorCc.recovery ?? recovery,
        };
      } else {
        const built = buildDeterministicCcSummary({
          turns: contentTurns,
          recovery,
          ...(args.instructions ? { instructions: args.instructions } : {}),
        });
        handoffSummary = {
          engine: 'crossnode_cc',
          raw_summary: built.raw_summary,
          sections: built.sections,
          recovery,
          custom_instructions: args.instructions ?? null,
        };
      }
    }

    return {
      conversation_id: conversation.id,
      recommended_mode: recommended,
      handoff_mode: mode,
      turn_count: contentTurns.length,
      summary: handoffSummary.raw_summary,
      handoff_summary: handoffSummary,
    };
  }

  async switchAgent(input: unknown, onCommitted?: () => void): Promise<{ conversation: Conversation; turn: ConversationTurn }> {
    let recorded = false;
    try {
      const args = conversationProcedures['conversations.switch_agent'].parse(input);
      const requestHash = hash(
        canonical({
          operation: 'conversations.switch_agent',
          args,
        }),
      );
      const existing = this.db
        .prepare('SELECT * FROM conversation_turns WHERE id=? OR (conversation_id=? AND key=?)')
        .get(args.id, args.conversation_id, args.idempotency_key);
      if (existing) {
        if (
          String(existing.conversation_id) !== args.conversation_id ||
          String(existing.id) !== args.id ||
          String(existing.request_hash) !== requestHash
        ) {
          fail('IDEMPOTENCY_CONFLICT', 'Switch turn ID or idempotency key is already bound to another request.');
        }
        return {
          conversation: this.get(args.conversation_id),
          turn: this.getTurn(String(existing.id)),
        };
      }

      const conversation = this.get(args.conversation_id);
      const convRow = this.row(conversation.id);
      this.assertWritable(convRow);
      if (this.interjections.hasOutstanding(conversation.id)) {
        fail('BUSY', 'Queued input is waiting. Cancel or send it before switching the main Agent.');
      }
      if (conversation.revision !== args.expected_revision) {
        fail('VERSION_CONFLICT', 'Conversation settings changed. Reload before switching Agent.');
      }
      if (
        conversation.active_session_id ||
        this.pending.has(conversation.id) ||
        this.branchMutations.has(conversation.id)
      ) {
        fail('BUSY', 'This conversation already has a turn in progress. Wait or cancel before switching Agent.');
      }
      if (this.openSwarmRouter?.isCoordinatorBusy?.(conversation.id)) {
        fail('BUSY', 'Swarm 主控正在后台执行中，请等待本轮结束或先停止它。');
      }
      if (
        this.db
          .prepare('SELECT 1 FROM agent_sessions WHERE id=? OR key=?')
          .get(args.id, args.idempotency_key)
      ) {
        fail('IDEMPOTENCY_CONFLICT', 'This execution ID or key is already in use.');
      }

      const preCheckTarget = this.profiles.get(args.target_agent_profile_id);
      if (!preCheckTarget || preCheckTarget.archived_at) {
        fail('AGENT_PROFILE_ARCHIVED', 'The target Agent profile is archived or unavailable.');
      }
      const stamp = this.handoffStamp(conversation, args.instructions);
      await this.ports.validate(preCheckTarget);
      const deep = args.handoff_mode === 'cc_compact' && args.compact_strategy === 'llm';
      const previewKey = JSON.stringify([conversation.id, args.prepare_id]);
      const rules = !deep && args.handoff_mode !== 'clean'
        ? this.ruleHandoff({ conversation_id: conversation.id, handoff_mode: args.handoff_mode, instructions: args.instructions })
        : null;
      if (rules?.handoff_summary.recovery && args.handoff_mode === 'cc_compact' && !args.custom_summary)
        await this.enrichRecovery(conversation, rules.handoff_summary.recovery);

      this.db.exec('BEGIN IMMEDIATE');
      try {
        const postAwaitExisting = this.db
          .prepare('SELECT * FROM conversation_turns WHERE id=? OR (conversation_id=? AND key=?)')
          .get(args.id, args.conversation_id, args.idempotency_key);
        if (postAwaitExisting) {
          if (
            String(postAwaitExisting.conversation_id) !== args.conversation_id ||
            String(postAwaitExisting.id) !== args.id ||
            String(postAwaitExisting.request_hash) !== requestHash
          ) {
            fail(
              'IDEMPOTENCY_CONFLICT',
              'Switch turn ID or idempotency key is already bound to another request.',
            );
          }
          this.db.exec('COMMIT');
          return {
            conversation: this.get(args.conversation_id),
            turn: this.getTurn(String(postAwaitExisting.id)),
          };
        }

        const freshConversation = this.get(args.conversation_id);
        const freshConvRow = this.row(freshConversation.id);
        this.assertWritable(freshConvRow);
        if (this.interjections.hasOutstanding(freshConversation.id)) {
          fail('BUSY', 'Queued input is waiting. Cancel or send it before switching the main Agent.');
        }
        if (
          freshConversation.revision !== args.expected_revision ||
          Number(freshConvRow.revision) !== args.expected_revision
        ) {
          fail('VERSION_CONFLICT', 'Conversation settings changed. Reload before switching Agent.');
        }
        if (
          freshConversation.active_session_id ||
          this.pending.has(freshConversation.id) ||
          this.branchMutations.has(freshConversation.id)
        ) {
          fail(
            'BUSY',
            'This conversation already has a turn in progress. Wait or cancel before switching Agent.',
          );
        }
        if (this.openSwarmRouter?.isCoordinatorBusy?.(freshConversation.id)) {
          fail('BUSY', 'Swarm 主控正在后台执行中，请等待本轮结束或先停止它。');
        }
        if (
          this.db
            .prepare('SELECT 1 FROM agent_sessions WHERE id=? OR key=?')
            .get(args.id, args.idempotency_key)
        ) {
          fail('IDEMPOTENCY_CONFLICT', 'This execution ID or key is already in use.');
        }

        const targetProfile = this.profiles.get(args.target_agent_profile_id);
        if (!targetProfile || targetProfile.archived_at) {
          fail('AGENT_PROFILE_ARCHIVED', 'The target Agent profile is archived or unavailable.');
        }

        if (targetProfile.revision !== preCheckTarget.revision) {
          fail('VERSION_CONFLICT', 'Target Agent profile changed during validation. Reload and retry.');
        }
        const previousProfile = freshConversation.agent_profile;
        const fromEndpoint: ConversationAgentEndpointSummary = {
          agent_profile_id: freshConversation.agent_profile_id,
          name: previousProfile?.name ?? freshConversation.agent_profile_id,
          provider: previousProfile?.provider ?? targetProfile.provider,
          node_id: previousProfile?.node_id ?? targetProfile.node_id,
          model: freshConversation.runtime_options.model ?? previousProfile?.model ?? null,
          reasoning_effort: freshConversation.runtime_options.reasoning_effort ?? null,
        };

        const providerChanged = previousProfile?.provider !== targetProfile.provider;
        const profileChanged = freshConversation.agent_profile_id !== targetProfile.id;
        const resolvedNextModel =
          args.model !== undefined
            ? (args.model ?? undefined)
            : profileChanged
              ? (targetProfile.model ?? undefined)
              : freshConversation.runtime_options.model;
        const resolvedNextEffort =
          args.reasoning_effort !== undefined
            ? (args.reasoning_effort ?? undefined)
            : profileChanged
              ? undefined
              : freshConversation.runtime_options.reasoning_effort;

        const nextRuntimeOptions: InferenceOptions = {
          ...freshConversation.runtime_options,
        };
        if (profileChanged) {
          delete nextRuntimeOptions.model_provider;
          delete nextRuntimeOptions.subagent_policy;
        }
        if (resolvedNextModel !== undefined) nextRuntimeOptions.model = resolvedNextModel;
        else delete nextRuntimeOptions.model;
        if (resolvedNextEffort !== undefined) nextRuntimeOptions.reasoning_effort = resolvedNextEffort;
        else delete nextRuntimeOptions.reasoning_effort;

        const toEndpoint: ConversationAgentEndpointSummary = {
          agent_profile_id: targetProfile.id,
          name: targetProfile.name,
          provider: targetProfile.provider,
          node_id: targetProfile.node_id,
          model: nextRuntimeOptions.model ?? targetProfile.model ?? null,
          reasoning_effort: nextRuntimeOptions.reasoning_effort ?? null,
        };

        let handoffSummary: ConversationHandoffSummary;
        let customEdited = false;
        if (args.handoff_mode === 'clean') {
          handoffSummary = {
            engine: 'clean',
            raw_summary: '',
            sections: [],
            recovery: null,
            custom_instructions: args.instructions ?? null,
          };
        } else {
          const preview = deep ? this.handoffPreviews.get(previewKey) : undefined;
          const prepared = deep ? preview?.prepared : rules;
          if (!prepared || (deep && preview?.stamp !== stamp) ||
              this.handoffStamp(freshConversation, args.instructions) !== stamp)
            fail('VERSION_CONFLICT', 'Handoff preview is stale or missing. Generate it again.');
          customEdited = Boolean(
            args.custom_summary &&
              args.custom_summary.trim().length > 0 &&
              args.custom_summary.trim() !== prepared.handoff_summary.raw_summary.trim(),
          );
          if (customEdited && args.custom_summary) {
            handoffSummary = buildConversationHandoffSummary({
              engine: args.handoff_mode === 'cc_compact' ? 'crossnode_cc' : 'replay_recent',
              rawText: args.custom_summary,
              recovery: null,
              customInstructions: args.instructions ?? null,
            });
          } else {
            handoffSummary = prepared.handoff_summary;
          }
        }

        const agentHandoffMeta: ConversationAgentHandoffMeta = {
          from: fromEndpoint,
          to: toEndpoint,
          handoff_mode: args.handoff_mode,
          instructions: args.instructions ?? null,
          custom_edited: customEdited,
        };

        const nextSettings: ConversationSettings = {
          ...freshConversation.settings,
        };
        if (providerChanged) {
          const { permission_mode } = nextSettings.authorization;
          // Legacy grants carry individual modes. A broad native preset would expand them
          // when persistedSettings derives the grant for the next turn.
          if (permission_mode)
            nextSettings.native_controls = defaultNativeControls(targetProfile.provider, permission_mode);
          else delete nextSettings.native_controls;
        }

        const now = new Date().toISOString();
        const checkoutId = freshConvRow.checkout_id ? String(freshConvRow.checkout_id) : 'primary';
        const checkoutGeneration = Number(freshConvRow.checkout_generation ?? 1);
        const parentTurnId = this.activePathLastTurnId(freshConversation.id);
        const visibleLabel = `切换主 Agent：${fromEndpoint.name} → ${toEndpoint.name}`;

        this.branchStore.ensure(freshConversation.id);
        this.db
          .prepare(
            `INSERT INTO conversation_turns(
               id,conversation_id,key,request_hash,text,assistant_text,status,
               parent_session_id,context_reset,created_at,updated_at,
               attachments_json,settings_json,context_json,kind,handoff_json,
               checkout_id,checkout_generation
             ) VALUES(?,?,?,?,?,?,'succeeded',?,1,?,?,?,?,?,'agent_handoff',?,?,?)`,
          )
          .run(
            args.id,
            freshConversation.id,
            args.idempotency_key,
            requestHash,
            visibleLabel,
            handoffSummary.raw_summary,
            parentTurnId,
            now,
            now,
            '[]',
            JSON.stringify(this.persistedSettings(nextSettings)),
            JSON.stringify({ new_context: true, agent_handoff: agentHandoffMeta }),
            JSON.stringify({
              handoff_summary: handoffSummary,
              agent_handoff: agentHandoffMeta,
            }),
            checkoutId,
            checkoutGeneration,
          );
        this.branchStore.append(freshConversation.id, args.id);
        const updateRes = this.db
          .prepare(
            `UPDATE conversations
             SET agent_profile_id=?,expected_profile_revision=?,runtime_options_json=?,
                 settings_json=?,dsh_control_intent_override_json=?,revision=revision+1,updated_at=?
             WHERE id=? AND revision=?`,
          )
          .run(
            targetProfile.id,
            targetProfile.revision,
            JSON.stringify(nextRuntimeOptions),
            JSON.stringify(this.persistedSettings(nextSettings)),
            targetProfile.provider === 'dsh'
              ? (freshConvRow.dsh_control_intent_override_json ?? null)
              : null,
            now,
            freshConversation.id,
            args.expected_revision,
          );
        if (updateRes.changes !== 1) {
          fail('VERSION_CONFLICT', 'Conversation settings changed concurrently. Reload and retry.');
        }
        this.db.exec('COMMIT');
        recorded = true;
      } catch (txError) {
        try {
          this.db.exec('ROLLBACK');
        } catch {}
        throw txError;
      }

      if (deep) this.handoffPreviews.delete(previewKey);
      onCommitted?.();
      const updatedConversation = this.get(args.conversation_id);
      const insertedTurn = this.getTurn(args.id);
      this.ports.event?.('conversation.agent_switched', {
        project_id: updatedConversation.project_id,
        conversation_id: updatedConversation.id,
        revision: updatedConversation.revision,
      });
      return { conversation: updatedConversation, turn: insertedTurn };
    } catch (error) {
      if (!recorded) markRequestRejected(error);
      throw error;
    }
  }

  async compact(input: unknown, onCommitted?: () => void): Promise<{ conversation: Conversation; turn: ConversationTurn }> {
    let recorded = false;
    try {
      const args = conversationProcedures['conversations.compact'].parse(input);
      const previous = this.db
        .prepare('SELECT kind FROM conversation_turns WHERE id=? OR (conversation_id=? AND key=?)')
        .get(args.id, args.conversation_id, args.idempotency_key);
      let effectiveMode: 'native' | 'crossnode_cc' = args.mode === 'crossnode_cc' ? 'crossnode_cc' : 'native';
      let ccCompactOptions:
        | {
            requestedMode: CompactMode;
            instructions?: string;
            prompt: string;
            recovery: PostCompactRecoveryInfo;
            forceNewContext: boolean;
          }
        | undefined;

      if (!previous) {
        const conversation = this.get(args.conversation_id);
        this.assertWritable(this.row(conversation.id));
        this.assertInactive(this.row(conversation.id), false, 'compact');
        const provider = conversation.agent_profile?.provider ?? 'claude';
        const nativeCtx = this.latestNativeContext(conversation.id);
        const providerSupportsNativeCompact =
          provider === 'claude' || provider === 'codex' || provider === 'antigravity';
        effectiveMode = resolveEffectiveCompactMode({
          requestedMode: args.mode,
          provider,
          hasInstructions: Boolean(args.instructions),
          hasNativeContext: Boolean(nativeCtx),
          providerSupportsNativeCompact,
        });

        if (effectiveMode === 'native') {
          if (!nativeCtx) {
            fail(
              'CONVERSATION_CONTEXT_UNAVAILABLE',
              'Send a message before compacting this conversation.',
            );
          }
        } else {
          const { turns, recovery } = this.collectActiveContextAndRecovery(conversation.id);
          const contentTurns = turns.filter((t) => t.user_text.trim() || t.assistant_text.trim());
          if (contentTurns.length === 0 && !nativeCtx) {
            fail(
              'CONVERSATION_CONTEXT_UNAVAILABLE',
              'Send a message before compacting this conversation.',
            );
          }
          const stamp = this.handoffStamp(conversation, args.instructions);
          await this.enrichRecovery(conversation, recovery);
          if (this.handoffStamp(this.get(conversation.id), args.instructions) !== stamp)
            fail('VERSION_CONFLICT', 'Conversation changed while gathering recovery context.');
          const transcriptText = microcompactTranscriptTurns(contentTurns);
          const prompt = buildCcCompactPrompt({
            ...(args.instructions ? { instructions: args.instructions } : {}),
            transcriptText,
            isNativeResume: Boolean(nativeCtx),
          });
          ccCompactOptions = {
            requestedMode: args.mode,
            ...(args.instructions ? { instructions: args.instructions } : {}),
            prompt,
            recovery,
            forceNewContext: !nativeCtx,
          };
        }
      } else {
        const prevRow = this.db
          .prepare('SELECT compact_mode FROM conversation_turns WHERE id=? OR (conversation_id=? AND key=?)')
          .get(args.id, args.conversation_id, args.idempotency_key);
        if (prevRow?.compact_mode === 'crossnode_cc') {
          effectiveMode = 'crossnode_cc';
        }
      }

      const { instructions, mode: requestedMode, ...compactArgs } = args;
      const markRecorded = () => { recorded = true; };
      if (effectiveMode === 'crossnode_cc') {
        return await this.sendIntent(
          {
            ...compactArgs,
            ...(ccCompactOptions?.forceNewContext ? { new_context: true } : {}),
            text: instructions ? `CC 结构化压缩：${instructions}` : 'CC 9 段结构化压缩',
          },
          'system',
          markRecorded,
          undefined,
          undefined,
          undefined,
          undefined,
          ccCompactOptions ?? {
            requestedMode,
            ...(instructions ? { instructions } : {}),
            prompt: '',
            recovery: {
              recent_files: [],
              git_status_summary: null,
              pending_tasks: [],
              active_skills: [],
            },
            forceNewContext: false,
          },
        );
      }

      return await this.sendIntent(
        { ...compactArgs, text: instructions ? `压缩上下文：${instructions}` : '压缩上下文' },
        'system',
        markRecorded,
        undefined,
        'compact',
        undefined,
        instructions,
      );
    } catch (error) {
      if (!recorded) markRequestRejected(error);
      throw error;
    } finally {
      if (recorded) onCommitted?.();
    }
  }
  private async sendIntent(
    input: unknown,
    origin: 'user' | 'system',
    onRecorded: () => void,
    plan?: {
      requestHash: string;
      prefix: string[];
      source: string;
      branchTitle: string;
      forkSession?: string;
      forkBoundary?: 'after';
      materializedFork?: MaterializedFork;
      parentSession?: string;
      newContext: boolean;
      resendRequest: unknown;
    },
    control?: 'compact',
    queueInputId?: string,
    compactInstructions?: string,
    ccCompactOptions?: {
      requestedMode: CompactMode;
      instructions?: string;
      prompt: string;
      recovery: PostCompactRecoveryInfo;
      forceNewContext: boolean;
    },
    assertCurrent?: () => void,
  ): Promise<{ conversation: Conversation; turn: ConversationTurn }> {
    const args: Send = conversationProcedures['conversations.send'].parse(input),
      requestHash =
        plan?.requestHash ??
        hash(
          canonical(
            ccCompactOptions
              ? {
                  conversation_id: args.conversation_id,
                  id: args.id,
                  expected_revision: args.expected_revision,
                  idempotency_key: args.idempotency_key,
                  control: 'compact',
                  compact_mode: 'crossnode_cc',
                  requested_mode: ccCompactOptions.requestedMode,
                  ...(ccCompactOptions.instructions
                    ? { compactInstructions: ccCompactOptions.instructions }
                    : {}),
                }
              : control
                ? { args, control, ...(compactInstructions ? { compactInstructions } : {}) }
                : args,
          ),
        );
    const old = this.db
      .prepare('SELECT * FROM conversation_turns WHERE id=? OR (conversation_id=? AND key=?)')
      .get(args.id, args.conversation_id, args.idempotency_key);
    if (old) {
      if (
        old.conversation_id !== args.conversation_id ||
        old.id !== args.id ||
        old.request_hash !== requestHash
      )
        fail('IDEMPOTENCY_CONFLICT', 'Message ID or key is already bound to another intent.');
      return { conversation: this.get(args.conversation_id), turn: this.getTurn(String(old.id)) };
    }
    let conversation = this.get(args.conversation_id);
    this.assertWritable(this.row(conversation.id));
    if (!queueInputId && this.interjections.hasOutstanding(conversation.id))
      fail('BUSY', 'Queued input is waiting. Cancel or resume it before sending another turn.');
    if (conversation.revision !== args.expected_revision)
      fail('VERSION_CONFLICT', 'Conversation settings changed. Reload before sending.');
    if (
      conversation.active_session_id ||
      this.pending.has(conversation.id) ||
      (!plan && this.branchMutations.has(conversation.id))
    )
      fail('BUSY', 'This conversation already has a turn in progress.');
    // Checked before any turn row exists: a rejected send must not leave a context-reset turn
    // behind that blanks the context and speed readings.
    if (this.openSwarmRouter?.isCoordinatorBusy?.(conversation.id))
      fail('BUSY', 'Swarm 主控正在后台执行中，请等待本轮结束或先停止它。');
    const profile = conversation.agent_profile;
    if (!profile || profile.archived_at)
      fail('AGENT_PROFILE_ARCHIVED', 'The conversation Agent is no longer available.');
    if (Number(this.row(conversation.id).expected_profile_revision) !== profile.revision)
      this.db
        .prepare('UPDATE conversations SET expected_profile_revision=? WHERE id=?')
        .run(profile.revision, conversation.id);
    if (
      this.db
        .prepare('SELECT 1 FROM agent_sessions WHERE id=? OR key=?')
        .get(args.id, args.idempotency_key)
    )
      fail('IDEMPOTENCY_CONFLICT', 'This execution ID or key is already in use.');
    const host = this.ports.host(conversation.project_id);
    if (host.closed || host.maintenance) fail('BUSY', 'This project is closed or being backed up.');
    // Resolve before recording an intent or issuing any grant. A reference from a
    // different project must never acquire authority through a chat message.
    const artifactStore = new Artifacts(this.db);
    const attachments = args.attachments.map(({ artifact_id }) => ({
      ...artifactStore.get(artifact_id, conversation.project_id),
      artifact_id,
    }));
    validateSessionAttachments(attachments, imageLimitsForProvider(profile.provider));
    if (conversation.status === 'unknown' && !args.new_context && !plan) {
      if (queueInputId || control || args.native_goal || this.background.turn(args.id).background_resume ||
          this.db.prepare('SELECT 1 FROM conversation_approval_continuations WHERE target_turn_id=?').get(args.id))
        fail('SESSION_RECOVERY_PENDING', '上次运行已中断，等待你发送下一条消息后续接原上下文。');
      conversation = await this.recoverInterruptedContext(conversation, host);
    }
    const pendingHandoffRow =
      !plan && !control && !ccCompactOptions && !args.new_context
        ? this.pendingHandoffAnchor(conversation.id)
        : null;
    const inherited = plan?.parentSession ? this.session(plan.parentSession) : null;
    let parent = plan
      ? (inherited ?? null)
      : pendingHandoffRow
        ? null
        : conversation.last_session_id
          ? this.sessions.get(conversation.last_session_id)
          : null;
    let decoupledParentHandoffXml: string | null = null;
    if (
      !plan &&
      !control &&
      !ccCompactOptions &&
      !args.new_context &&
      parent &&
      !this.sessionMatchesConversationProfile(parent, conversation.id)
    ) {
      const autoPrepared = this.ruleHandoff({
        conversation_id: conversation.id,
        handoff_mode: 'cc_compact',
      });
      decoupledParentHandoffXml = buildCrossnodeHandoffXml({
        kind: 'agent_handoff',
        handoff_mode: 'cc_compact',
        handoff_summary: autoPrepared.handoff_summary,
      });
      parent = null;
    }
    if ((control === 'compact' || ccCompactOptions) && (!parent?.native_session_id || !resumable.has(parent.status)))
      parent = this.latestNativeContext(conversation.id);
    let resume: string | undefined;
    // Resume and attachment scope need only branch metadata, not prior replies or tool output.
    const sendPath = args.new_context ? [] : this.selectPathRows(conversation.id,
      `SELECT t.id,t.conversation_id,t.status,t.context_reset,t.parent_session_id,t.context_json,t.attachments_json
       FROM conversation_turns t`);
    let inheritedCompactions: string[] = [];
    let forkSession = plan?.forkSession;
    let forkBoundary = plan?.forkBoundary;
    let materializedFork = plan?.materializedFork;
    if (!args.new_context && !pendingHandoffRow && !forkSession && !materializedFork) {
      const materialized = this.forks.materialized(conversation.id);
      const forkPath =
        !plan && (conversation.native_fork_pending || materialized)
          ? sendPath
          : null;
      const pendingSource = forkPath ? this.pendingForkSource(conversation.id, forkPath) : null;
      const last = pendingSource ? forkPath?.at(-1) : undefined;
      // An edit of inherited history may already have recorded a before-input
      // cut. Retry that exact intent instead of deriving another cut from display history.
      const intendedContext = last?.conversation_id === conversation.id ? this.turnContext(last) : null;
      const intended = intendedContext?.fork_from;
      if (intended) {
        this.assertForkAvailable(intended.session_id, intended.boundary);
        forkSession = intended.session_id;
        forkBoundary = intended.boundary;
        parent = null;
      } else if (intendedContext?.materialized_fork) {
        materializedFork = intendedContext.materialized_fork;
        parent = null;
      } else {
        const source = pendingSource ?? parent;
        const owner = source && this.db.prepare('SELECT conversation_id FROM conversation_turns WHERE id=?').get(source.id);
        if (source && owner?.conversation_id !== conversation.id) {
          if (materialized && materialized.source_session_id === source.id) {
            materializedFork = materialized;
            parent = null;
          } else {
            this.assertForkAvailable(source.id, 'after');
            forkSession = source.id;
            forkBoundary = 'after';
            parent = null;
          }
        }
      }
    }
    if (!args.new_context && !plan && conversation.status === 'unknown')
      fail(
        'CONVERSATION_RESULT_UNKNOWN',
        'The last message result is unknown. Explicitly start a new context to continue.',
      );
    if (!plan && !args.new_context) {
      const latest = sendPath.at(-1);
      if (
        latest &&
        ['failed', 'cancelled'].includes(String(latest.status)) &&
        !this.session(String(latest.id))
      ) {
        const context = this.turnContext(latest);
        if (context?.fork_from) {
          forkSession = context.fork_from.session_id;
          forkBoundary = context.fork_from.boundary;
          this.assertForkAvailable(forkSession, forkBoundary);
        } else if (context?.materialized_fork) {
          materializedFork = context.materialized_fork;
          parent = null;
        } else if (context?.resume_from) parent = this.session(context.resume_from);
        else if (context?.new_context) {
          parent = null;
          args.new_context = true;
        }
      }
    }
    if (!args.new_context && !forkSession && !materializedFork && parent) {
      // A rejected/queued round can have no native ID while its known parent still
      // owns the chat context. Follow only explicit, same-chat, non-started links.
      for (
        let depth = 0;
        parent && !parent.native_session_id && parent.result?.model_started === false;
        depth++
      ) {
        if (depth >= 100)
          fail(
            'CONVERSATION_CONTEXT_UNAVAILABLE',
            'The native context chain needs explicit review.',
          );
        const saved = this.db
          .prepare('SELECT * FROM conversation_turns WHERE id=? AND conversation_id=?')
          .get(parent.id, conversation.id);
        if (!saved) fail('CONVERSATION_CONTEXT_UNAVAILABLE', '原生会话不属于当前会话。');
        const context = this.turnContext(saved);
        const nativeFork = context?.fork_from;
        if (nativeFork) {
          forkSession = nativeFork.session_id;
          forkBoundary = nativeFork.boundary;
          break;
        }
        if (context?.materialized_fork) {
          materializedFork = context.materialized_fork;
          break;
        }
        const prior = context?.resume_from;
        if (!prior) break;
        const owned = this.db
          .prepare('SELECT 1 FROM conversation_turns WHERE id=? AND conversation_id=?')
          .get(prior, conversation.id);
        if (!owned)
          fail(
            'CONVERSATION_CONTEXT_UNAVAILABLE',
            'The recorded native context is not owned by this conversation.',
          );
        parent = this.sessions.get(prior);
      }
      if (!parent)
        fail('CONVERSATION_CONTEXT_UNAVAILABLE', 'The previous native context is unavailable.');
      if (parent.status === 'unknown')
        fail(
          'CONVERSATION_RESULT_UNKNOWN',
          'The last execution result is unknown. Reconcile it or explicitly start a new context.',
        );
      if (!resumable.has(parent.status) || this.sessions.live.has(parent.id))
        fail('BUSY', 'The previous execution is still closing.');
      if (forkSession || materializedFork) {
        // A prior branch attempt failed before submission; the next explicit
        // message may recreate that native prefix, never replay its old prompt.
      } else if (parent.native_session_id) {
        const saved = this.db
          .prepare('SELECT runtime_directory FROM agent_sessions WHERE id=?')
          .get(parent.id);
        if (typeof saved?.runtime_directory !== 'string')
          fail(
            'CONVERSATION_CONTEXT_UNAVAILABLE',
            'The native runtime was not restored. Explicitly start a new context.',
          );
        const boundary = this.resumeBoundary(
          conversation.id,
          parent.id,
          new Set(plan?.prefix ?? this.branchStore.ids(conversation.id)),
        );
        resume = boundary.resumeSession;
        forkSession = boundary.forkSession;
        inheritedCompactions = boundary.compactionTurns ?? [];
      } else {
        const retained = this.retainedResumedContext(conversation.id, parent);
        if (retained) {
          const boundary = this.resumeBoundary(
            conversation.id,
            retained.id,
            new Set(plan?.prefix ?? this.branchStore.ids(conversation.id)),
          );
          resume = boundary.resumeSession;
          forkSession = boundary.forkSession;
          inheritedCompactions = boundary.compactionTurns ?? [];
        } else if (parent.result?.model_started !== false)
          fail(
            'CONVERSATION_CONTEXT_UNAVAILABLE',
            'The previous native context is unavailable. Explicitly start a new context to continue.',
          );
      }
    }
    const runtime = args.runtime_options ?? conversation.runtime_options;
    const expectedExtensionsHash = args.settings?.expected_extensions_hash;
    const settings = this.persistedSettings(
      args.settings ?? conversation.settings,
      conversation.project_id,
      profile.provider,
      conversation.settings,
    );
    const nativeDshPlan = !ccCompactOptions && profile.provider === 'dsh' && settings.work_mode === 'plan' &&
      await this.ports.nativePlanSupported?.(profile) === true;
    // Check before recording the turn, so an unusable extension set is a plain rejection
    // rather than a failed message. The launch resolves the same assignment again.
    this.ports.checkExtensions?.({
      project_id: conversation.project_id,
      session_id: args.id,
      provider: profile.provider,
      agent_profile_id: profile.id,
      ...(settings.extension_ids ? { extension_ids: settings.extension_ids } : {}),
      disabled_extension_ids: settings.disabled_extension_ids,
      ...(expectedExtensionsHash ? { expected_extensions_hash: expectedExtensionsHash } : {}),
    });
    const intentSource = !args.new_context && (resume ?? forkSession);
    const controlState = profile.provider === 'dsh' && intentSource
      ? this.nativeControlStateBefore(String(intentSource)) : undefined;
    const controlIntent = controlState?.intent;
    // Admit the actual persisted native permission, not a stale UI baseline.
    // Keep requested intent separate so unchanged settings do not reset SDK state.
    const leavingLegacyPlan = controlState?.legacy_plan_permissions === true && settings.work_mode !== 'plan';
    const effectiveControls = controlState && !leavingLegacyPlan && canonical(settings.native_controls) === canonical(controlIntent?.native_controls)
      ? controlState.native_controls ?? settings.native_controls : settings.native_controls;
    const controlRequested = controlIntent ? {mode:settings.work_mode ?? 'default',
      ...(settings.native_controls ? {native_controls:settings.native_controls} : {})} : undefined;
    const contextArtifactIds = new Set(settings.authorization.artifact_ids);
    if (!args.new_context) {
      const allowed = plan ? new Set(plan.prefix) : null;
      const history = allowed ? sendPath.filter((row) => allowed.has(String(row.id))) : sendPath;
      const reset = history.findLastIndex((row) => !!row.context_reset);
      for (const turn of history.slice(Math.max(0, reset)))
        for (const item of parse<ConversationTurn['attachments']>(turn.attachments_json, []))
          contextArtifactIds.add(item.artifact_id);
    }
    for (const item of args.attachments) contextArtifactIds.add(item.artifact_id);
    if (contextArtifactIds.size > 10000)
      fail(
        'ATTACHMENT_CONTEXT_LIMIT',
        'This context already contains 10000 attachments. Start a new context to attach more files.',
      );
    const now = new Date().toISOString(),
      pending = { cancelled: false, project_id: conversation.project_id };
    let launchPrompt: string | null = null;
    // Native history recovery and plan checks can yield before pending is set.
    assertCurrent?.();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Freeze the original local path identity before runtime registration;
      // a later native interjection must not materialize a different owner.
      const branchId = plan
        ? this.branchStore.fork(
            conversation.id,
            plan.source,
            plan.prefix,
            args.id,
            plan.branchTitle,
          )
        : this.branchStore.ensure(conversation.id);
      if (plan) this.fenceHistory(conversation.id);
      if (inheritedCompactions.length) {
        // Restore proven maintenance omitted by an old failed edit, at its actual
        // chronological position. This transition never alters the old turn records.
        const retained = this.branchStore.ids(conversation.id);
        this.insertCompactions(retained, inheritedCompactions, conversation.id);
        this.db.prepare('UPDATE conversation_branches SET path_json=? WHERE id=? AND conversation_id=?')
          .run(JSON.stringify(retained), branchId, conversation.id);
      }
      this.db
        .prepare(
          'INSERT INTO conversation_turns(id,conversation_id,key,request_hash,text,status,parent_session_id,context_reset,created_at,updated_at,attachments_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        )
        .run(
          args.id,
          conversation.id,
          args.idempotency_key,
          requestHash,
          args.text,
          'preparing',
          forkSession ?? materializedFork?.source_session_id ?? resume ?? null,
          args.new_context || pendingHandoffRow ? 1 : 0,
          now,
          now,
          JSON.stringify(attachments),
        );
      this.branchStore.append(conversation.id, args.id);
      const chatSidecarOf = this.row(conversation.id).sidecar_of;
      const basePreparedPrompt =
        ccCompactOptions?.prompt ||
        (this.ports.prepareTurnPrompt?.({
          conversation_id: conversation.id,
          turn_id: args.id,
          text: args.text,
          sidecar_of: chatSidecarOf == null ? null : String(chatSidecarOf),
          is_resume: Boolean(resume || forkSession || materializedFork),
          ...(control ? { control } : {}),
        }) ??
          null);
      if (pendingHandoffRow && !ccCompactOptions && !control) {
        const handoffXml = this.buildHandoffXmlFromAnchorRow(pendingHandoffRow, conversation);
        const bodyText = basePreparedPrompt || args.text || 'Please inspect the attached files.';
        launchPrompt = handoffXml ? `${handoffXml}\n\n${bodyText}` : basePreparedPrompt;
      } else if (decoupledParentHandoffXml && !ccCompactOptions && !control) {
        const bodyText = basePreparedPrompt || args.text || 'Please inspect the attached files.';
        launchPrompt = `${decoupledParentHandoffXml}\n\n${bodyText}`;
      } else {
        launchPrompt = basePreparedPrompt;
      }
      this.db
        .prepare('UPDATE conversation_turns SET settings_json=? WHERE id=?')
        .run(JSON.stringify(settings), args.id);
      if (control) {
        this.db
          .prepare('UPDATE conversation_turns SET kind=?,compact_mode=? WHERE id=?')
          .run(control, 'native', args.id);
      } else if (ccCompactOptions) {
        this.db
          .prepare('UPDATE conversation_turns SET kind=?,compact_mode=?,handoff_json=? WHERE id=?')
          .run(
            'compact',
            'crossnode_cc',
            JSON.stringify({
              recovery: ccCompactOptions.recovery,
              custom_instructions: ccCompactOptions.instructions ?? null,
              requested_mode: ccCompactOptions.requestedMode,
            }),
            args.id,
          );
      }
      this.db
        .prepare('UPDATE conversation_turns SET context_json=? WHERE id=?')
        .run(
          JSON.stringify(
            forkSession
              ? { fork_from: { session_id: forkSession, ...(forkBoundary ? { boundary: forkBoundary } : {}) } }
              : materializedFork
                ? { materialized_fork: materializedFork }
                : resume
                  ? { resume_from: resume }
                  : pendingHandoffRow
                    ? { new_context: true, handoff_from_turn_id: String(pendingHandoffRow.id) }
                    : { new_context: true },
          ),
          args.id,
        );
      if (plan)
        this.db
          .prepare('INSERT INTO conversation_resends VALUES(?,?,?,?,?,?,?)')
          .run(
            args.id,
            conversation.id,
            args.idempotency_key,
            requestHash,
            JSON.stringify(plan.resendRequest),
            branchId,
            now,
          );
      this.db
        .prepare(
          "UPDATE conversations SET runtime_options_json=?,settings_json=?,revision=revision+1,updated_at=? WHERE id=?",
        )
        .run(
          JSON.stringify(runtime),
          JSON.stringify(this.persistedSettings(settings)),
          now,
          conversation.id,
        );
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    onRecorded();
    this.background.cancel(
      conversation.id,
      args.new_context ? 'context_reset' : 'new_message',
      args.id,
    );
    this.cancelNativeTitleRetry(conversation.id);
    this.pending.set(conversation.id, pending);
    const previousGrants = new Set(host.config.grants.map((grant) => grant.id));
    let grantId: string | undefined;
    try {
      await this.ports.validate(profile);
      if (pending.cancelled) fail('CANCELLED', 'The message was cancelled before execution.');
      const isReadOnlyCompact = Boolean(control || ccCompactOptions);
      const scope = {
        ...settings.authorization,
        ...(profile.provider === 'claude' &&
        settings.native_controls &&
        settings.native_controls.permission_mode !== 'crossnode_read_only' &&
        settings.work_mode !== 'plan' &&
        !isReadOnlyCompact
          ? {
              native_permissions: {
                provider: 'claude',
                mode: settings.native_controls.permission_mode,
              },
            }
          : {}),
        ...(isReadOnlyCompact || (settings.work_mode === 'plan' && !nativeDshPlan)
          ? permissionAuthorization('read_only', [])
          : {}),
        artifact_ids: [...contextArtifactIds],
      };
      const convCheckoutId = conversation.checkout_id || 'primary';
      const convCheckoutGen = conversation.checkout_generation || 1;
      const grant = await this.ports.issueGrant({
        project_id: conversation.project_id,
        session_id: args.id,
        ...(convCheckoutId !== 'primary' ? { checkout_id: convCheckoutId } : {}),
        ...scope,
      });
      grantId = grant.id;
      this.db
        .prepare('UPDATE conversation_turns SET grant_id=?,checkout_id=?,checkout_generation=? WHERE id=?')
        .run(grantId, convCheckoutId, convCheckoutGen, args.id);
      if (pending.cancelled) fail('CANCELLED', 'The message was cancelled before execution.');
      const current = this.profiles.get(profile.id);
      if (current.archived_at)
        fail('AGENT_PROFILE_ARCHIVED', 'The conversation Agent is no longer available.');
      if (current.revision !== profile.revision)
        this.db
          .prepare('UPDATE conversations SET expected_profile_revision=? WHERE id=?')
          .run(current.revision, conversation.id);
      const titleRow = this.row(conversation.id);
      const requestThreadTitle = profile.provider === 'codex' && origin === 'user' && !args.native_goal &&
        titleRow.title_source === 'default' && titleRow.sidecar_of == null;
      // Claude's restricted bridge is selected by omitting native controls. The
      // crossnode_read_only placeholder is rejected by native permission validation.
      const launchControls = ccCompactOptions
        ? profile.provider === 'claude' ? undefined : defaultNativeControls(profile.provider, 'read_only')
        : effectiveControls;
      const launchWorkMode = ccCompactOptions ? 'default' : settings.work_mode;
      const session = this.ports.launch(
        {
          id: args.id,
          project_id: conversation.project_id,
          grant_id: grant.id,
          agent_profile_id: profile.id,
          expected_profile_revision: current.revision,
          prompt: withInterleavedCommentary(launchPrompt || args.text || 'Please inspect the attached files.',
            !isReadOnlyCompact && (this.ports.progressCommentary?.() ?? false)),
          ...(launchWorkMode ? { work_mode: launchWorkMode } : {}),
          ...(launchControls ? { native_controls: launchControls } : {}),
          ...(!ccCompactOptions && nativeDshPlan ? {dsh_native_plan:true} : {}),
          ...(!ccCompactOptions && controlIntent ? {dsh_control_intent:controlIntent} : {}),
          ...(!ccCompactOptions && controlRequested ? {dsh_control_requested:controlRequested} : {}),
          ...(args.native_goal ? { native_goal: args.native_goal } : {}),
          ...(args.native_goal_id ? { native_goal_id: args.native_goal_id } : {}),
          ...(args.native_goal_action ? {native_goal_action:args.native_goal_action} : {}),
          ...(control ? { control } : {}),
          ...(compactInstructions ? { compact_instructions: compactInstructions } : {}),
          runtime_options: runtime,
          idempotency_key: args.idempotency_key,
          timeout_ms: settings.timeout_ms,
          idle_warning_ms: settings.idle_warning_ms,
          attachments: args.attachments,
          ...(resume ? { resume_from: resume } : {}),
          ...(forkSession ? { fork_from: { session_id: forkSession, ...(forkBoundary ? { boundary: forkBoundary } : {}) } } : {}),
          ...(materializedFork ? { materialized_fork: materializedFork } : {}),
          ...(settings.extension_ids ? { extension_ids: settings.extension_ids } : {}),
          disabled_extension_ids: settings.disabled_extension_ids,
          ...(expectedExtensionsHash
            ? { expected_extensions_hash: expectedExtensionsHash }
            : {}),
        },
        host,
        requestThreadTitle,
      );
      this.db
        .prepare('UPDATE conversation_turns SET status=?,updated_at=? WHERE id=?')
        .run(session.status, new Date().toISOString(), args.id);
    } catch (error) {
      const accepted = this.session(args.id),
        safe = publicError(error);
      if (!accepted) {
        this.ports.onTurnPrelaunchFailed?.(args.id);
        const owned = new Set(
          host.config.grants
            .filter((grant) => grant.session_id === args.id && !previousGrants.has(grant.id))
            .map((grant) => grant.id),
        );
        if (grantId) owned.add(grantId);
        for (const grant of owned) await this.ports.abandonGrant(host, grant, args.id);
        this.db
          .prepare('UPDATE conversation_turns SET status=?,error_json=?,updated_at=? WHERE id=?')
          .run(
            pending.cancelled ? 'cancelled' : 'failed',
            JSON.stringify({ code: safe.code, message: safe.message }),
            new Date().toISOString(),
            args.id,
          );
      } else {
        this.db.prepare('UPDATE conversation_turns SET error_json=?,updated_at=? WHERE id=?').run(
          JSON.stringify({
            code: 'SEND_RESULT_UNCONFIRMED',
            message: 'Execution was accepted; use this same message ID to check its result.',
          }),
          new Date().toISOString(),
          args.id,
        );
      }
    } finally {
      this.pending.delete(conversation.id);
    }
    return { conversation: this.get(conversation.id), turn: this.getTurn(args.id) };
  }
  /** Resume only an owner-decided exact operation whose original known turn has ended. */
  reconcileBackgroundCommands(): Promise<void> {
    return this.background.reconcile();
  }
  reconcileApprovals(): Promise<void> {
    if (this.approvalReconciliation) return this.approvalReconciliation;
    const pending = this.reconcileApprovalTurns();
    this.approvalReconciliation = pending;
    void pending
      .finally(() => {
        if (this.approvalReconciliation === pending) this.approvalReconciliation = undefined;
      })
      .catch(() => {});
    return pending;
  }
  private async reconcileApprovalTurns() {
    const latest = this.db
      .prepare(
        `WITH latest AS MATERIALIZED (
        SELECT c.id AS conversation_id,c.project_id,
          CASE WHEN h.branch_id IS NOT NULL
            THEN json_extract(b.path_json,'$[#-1]')
            ELSE (SELECT id FROM conversation_turns WHERE conversation_id=c.id ORDER BY sequence DESC LIMIT 1)
          END AS latest_turn_id,
          COALESCE(r.through_sequence,0) AS min_seq
        FROM conversations c
        LEFT JOIN conversation_branch_heads h ON h.conversation_id=c.id
        LEFT JOIN conversation_branches b ON b.id=h.branch_id
        LEFT JOIN conversation_auto_resume_boundaries r ON r.conversation_id=c.id
        WHERE c.deleted_at IS NULL AND c.archived_at IS NULL AND c.sidecar_of IS NULL
      )
      SELECT t.id,t.conversation_id,latest.project_id,t.sequence,t.grant_id
      FROM latest
      CROSS JOIN conversation_turns t
      WHERE t.id=latest.latest_turn_id AND t.conversation_id=latest.conversation_id
        AND t.grant_id IS NOT NULL AND t.sequence>latest.min_seq
      ORDER BY t.sequence DESC`,
      )
      .all();
    const projectHosts = new Map<string, Host | null>();
    const projectHasApprovals = new Map<string, boolean>();
    const openProjectHost = (projectId: string): Host | null => {
      if (projectHosts.has(projectId)) return projectHosts.get(projectId)!;
      let resolved: Host | null = null;
      try {
        const candidate = this.ports.host(projectId);
        if (!candidate.closed && !candidate.maintenance)
          resolved = candidate;
      } catch {
        resolved = null;
      }
      projectHosts.set(projectId, resolved);
      return resolved;
    };
    for (const row of latest) {
      const turnId = String(row.id);
      const conversationId = String(row.conversation_id);
      const projectId = String(row.project_id);
      let checkedAutoResume = false;
      if (!this.background.isObserved(turnId)) {
        if (this.canAutoResume?.(conversationId) === false) continue;
        checkedAutoResume = true;
        this.background.capture(turnId);
      }
      if (this.background.ownsSource(turnId)) continue;
      const host = openProjectHost(projectId);
      if (!host) continue;
      let hasApprovals = projectHasApprovals.get(projectId);
      if (hasApprovals === undefined) {
        hasApprovals =
          typeof host.store.hasDecidedApprovals === 'function'
            ? host.store.hasDecidedApprovals()
            : true;
        projectHasApprovals.set(projectId, hasApprovals);
      }
      if (!hasApprovals) continue;
      const receipts = host.store
        .approvalOutcomes(String(row.grant_id))
        .filter((receipt) => receipt.tool !== 'agent_native_approval');
      if (
        !receipts.length ||
        receipts.some(
          (r) =>
            !['approved', 'denied'].includes(r.approval_state) ||
            !['succeeded', 'failed', 'denied'].includes(r.operation_status),
        )
      )
        continue;
      if (!checkedAutoResume && this.canAutoResume?.(conversationId) === false) continue;
      const conversation = this.get(conversationId),
        source = this.session(turnId);
      if (this.pathRows(conversation.id, true).at(-1)?.id !== turnId) continue;
      // A prior conversation may have awaited a launch since the query above.
      // Recheck lifecycle metadata before processing another selected history row.
      const boundary = this.db
        .prepare(
          'SELECT through_sequence FROM conversation_auto_resume_boundaries WHERE conversation_id=?',
        )
        .get(conversation.id);
      if (conversation.deleted || conversation.archived || Number(row.sequence) <= Number(boundary?.through_sequence ?? 0))
        continue;
      const technicalStop =
        source?.status === 'cancelled' && source.result?.stop_reason === 'host_closed';
      if (
        !source ||
        (!['succeeded', 'failed'].includes(source.status) && !technicalStop) ||
        (source.status === 'failed' && isUsageLimitError(source.result?.error)) ||
        this.usageLimitContinue?.isHolding(conversation.id) ||
        conversation.active_session_id ||
        conversation.status === 'unknown' ||
        this.pending.has(conversation.id) ||
        this.sessions.live.has(source.id)
      )
        continue;
      if (host.closed || host.maintenance) continue;
      const reason = host.store.revocationReason(String(row.grant_id));
      if (
        reason &&
        !['session_finished', 'session_lost', 'host_closed'].includes(reason) &&
        !(
          reason === 'legacy_unknown' &&
          receipts.every(
            (r) =>
              r.approval_state === 'denied' ||
              host.store.approvalEnvelope(r.operation_id)?.origin === 'owner_revalidated',
          )
        )
      )
        continue;
      const latestDecision = Math.max(...receipts.map((r) => Date.parse(r.decided_at ?? '')));
      // A successful live tool return has already been consumed by the original Agent.
      // Failed/technically closed rounds instead receive one bounded continuation.
      if (
        source.status === 'succeeded' &&
        Number.isFinite(latestDecision) &&
        Date.parse(source.updated_at) >= latestDecision
      )
        continue;
      const existing = this.db
        .prepare('SELECT * FROM conversation_approval_continuations WHERE source_session_id=?')
        .get(source.id);
      if (existing && existing.state !== 'preparing') continue;
      const resumeId = 'approval-turn-' + hash(source.id).slice(7, 47);
      const runtime = this.db
        .prepare('SELECT runtime_directory FROM agent_sessions WHERE id=?')
        .get(source.id);
      // Historical reply bodies can be large. Read only the selected source
      // after confirming that a new continuation really needs its task text.
      if (!existing) this.flushLiveProjection(String(row.id));
      const sourceText = existing ? null : this.db.prepare(
        'SELECT text,assistant_text,attachments_json FROM conversation_turns WHERE id=?',
      ).get(row.id)!;
      const request: Send = existing
        ? JSON.parse(String(existing.request_json))
        : conversationProcedures['conversations.send'].parse({
            conversation_id: conversation.id,
            id: resumeId,
            expected_revision: conversation.revision,
            idempotency_key: resumeId,
            new_context:
              !source.native_session_id || typeof runtime?.runtime_directory !== 'string',
            attachments: parse<ConversationTurn['attachments']>(sourceText!.attachments_json, []).map(
              ({ artifact_id }) => ({ artifact_id }),
            ),
            text:
              'System continuation after the owner approval decision. Continue this existing request from its confirmed operation outcomes without repeating the same operation. If an action was denied, adjust the approach and explain the final result directly to the owner.\n\nOriginal request:\n' +
              String(sourceText!.text).slice(0, 20000) +
              '\n\nPrevious visible reply:\n' +
              String(sourceText!.assistant_text).slice(0, 10000) +
              '\n\nConfirmed operation receipts:\n' +
              JSON.stringify(
                receipts.map((r) => ({
                  operation_id: r.operation_id,
                  approval_state: r.approval_state,
                  operation_status: r.operation_status,
                  result: JSON.stringify(r.result ?? null).slice(0, 4000),
                })),
              ).slice(0, 16000),
          });
      if (!existing)
        this.db
          .prepare('INSERT INTO conversation_approval_continuations VALUES(?,?,?,?,?,?,NULL,?)')
          .run(
            source.id,
            conversation.id,
            resumeId,
            JSON.stringify(request),
            'preparing',
            JSON.stringify(
              receipts.map((r) => ({
                operation_id: r.operation_id,
                approval_state: r.approval_state,
                operation_status: r.operation_status,
              })),
            ),
            new Date().toISOString(),
          );
      try {
        await this.send(request, undefined, 'system');
        this.db
          .prepare(
            "UPDATE conversation_approval_continuations SET state='recorded',error_json=NULL WHERE source_session_id=?",
          )
          .run(source.id);
      } catch (error) {
        const safe = publicError(error);
        const retry =
          safe.code === 'BUSY' &&
          !this.db.prepare('SELECT 1 FROM conversation_turns WHERE id=?').get(request.id);
        this.db
          .prepare(
            'UPDATE conversation_approval_continuations SET state=?,error_json=? WHERE source_session_id=?',
          )
          .run(retry ? 'preparing' : 'not_started', JSON.stringify(safe), source.id);
      }
    }
  }
  cancel(id: string, options: { nativeInterrupt?: boolean } = {}): Conversation {
    this.assertNotDeleted(this.row(id));
    this.fenceHistory(id);
    this.background.cancel(id, 'owner_stopped');
    this.usageLimitContinue.cancelOnOwnerStop(id);
    this.interjections.pause(id, 'OWNER_STOPPED');
    const conversation = this.get(id),
      pending = this.pending.get(id);
    if (pending) pending.cancelled = true;
    const source = this.pathRows(id).at(-1);
    if (source?.grant_id) {
      try {
        void this.ports
          .host(conversation.project_id)
          .revokeGrant(String(source.grant_id), 'session_cancelled')
          .catch(() => {});
      } catch {}
    }
    if (
      conversation.active_session_id &&
      (this.sessions.live.has(conversation.active_session_id) ||
        this.sessions.hasPendingDurableTurn?.(conversation.active_session_id))
    )
      void this.sessions
        .cancel(conversation.active_session_id, 'session_cancelled', options)
        .catch(() => {});
    else if (pending && conversation.active_session_id)
      this.db
        .prepare('UPDATE conversation_turns SET status=?,updated_at=? WHERE id=?')
        .run('cancelling', new Date().toISOString(), conversation.active_session_id);
    return this.get(id);
  }
  interruptActiveTurnForInterjection(id: string, sessionId: string): void {
    const conversation = this.get(id);
    if (conversation.active_session_id !== sessionId) return;
    this.fenceHistory(id);
    this.background.cancel(id, 'owner_interjected');
    this.usageLimitContinue.cancelOnOwnerStop(id);
    const pending = this.pending.get(id);
    if (pending) pending.cancelled = true;
    const isLive = this.sessions.live.has(sessionId);
    const revokeGrantIfNeeded = () => {
      const source = this.pathRows(id).at(-1);
      if (source?.grant_id && String(source.id) === sessionId) {
        try {
          void this.ports
            .host(conversation.project_id)
            .revokeGrant(String(source.grant_id), 'session_cancelled')
            .catch(() => {});
        } catch {}
      }
    };
    if (isLive || this.sessions.hasPendingDurableTurn?.(sessionId)) {
      // sessions.cancel() already revokes the live session's grant synchronously.
      if (!isLive) revokeGrantIfNeeded();
      void this.sessions
        .cancel(sessionId, 'session_cancelled', { nativeInterrupt: true })
        .catch(() => {});
    } else if (pending) {
      revokeGrantIfNeeded();
      this.db
        .prepare('UPDATE conversation_turns SET status=?,updated_at=? WHERE id=?')
        .run('cancelling', new Date().toISOString(), sessionId);
    }
  }
  private nativeControlState(rows: Row[]): DshNativeControlState | undefined {
    for (let index = rows.length - 1; index >= 0; index--) {
      const row = rows[index];
      if (row.dsh_control_state_json) {
        const parsed = dshNativeControlStateSchema.safeParse(JSON.parse(String(row.dsh_control_state_json)));
        if (parsed.success) return parsed.data;
      }
      if (row.context_reset) break;
    }
    return undefined;
  }
  private nativeControlPending(row: Row, rows: Row[], state: DshNativeControlState, settings: ConversationSettings) {
    const override = parse<{native_session_id:string;through_sequence:number;intent:DshNativeControlState['intent'];fields?:string[]} | null>(
      row.dsh_control_intent_override_json,null);
    const observed = rows.findLast(turn => !!turn.dsh_control_state_json);
    if (!override || override.native_session_id !== state.native_session_id || !observed || Number(observed.sequence)>override.through_sequence)
      return {mode:false,native_controls:false};
    const fields=override.fields ?? [
      ...(override.intent.mode!==state.intent.mode?['mode']:[]),
      ...(canonical(override.intent.native_controls)!==canonical(state.intent.native_controls)?['native_controls']:[]),
    ];
    return {mode:fields.includes('mode') && (settings.work_mode ?? 'default')!==state.mode,
      native_controls:fields.includes('native_controls') && canonical(settings.native_controls)!==canonical(state.native_controls)};
  }
  private nativeControlStateBefore(sessionId: string): DshNativeControlState | undefined {
    const source = this.db.prepare('SELECT conversation_id,sequence,context_reset,dsh_control_state_json FROM conversation_turns WHERE id=?').get(sessionId);
    if (!source) return undefined;
    const rows = this.pathRows(String(source.conversation_id), true);
    const index = rows.findIndex(row => row.id === sessionId);
    const result = this.nativeControlState(index < 0 ? [source] : rows.slice(0, index + 1));
    if (!result || result.native_session_id !== this.session(sessionId)?.native_session_id) return undefined;
    const override = parse<{native_session_id:string;through_sequence:number;intent:DshNativeControlState['intent']} | null>(
      this.row(String(source.conversation_id)).dsh_control_intent_override_json,null);
    return override && override.native_session_id === result.native_session_id && Number(source.sequence) <= override.through_sequence
      ? {...result,intent:override.intent} : result;
  }
  private observeNativeControlState(row: Row, sessionId: string, value: Record<string, any>) {
    if (value.native?.method !== 'crossnode/nativeControlState') return;
    const parsed = dshNativeControlStateSchema.safeParse(value.native.params);
    if (!parsed.success || this.pathRows(String(row.conversation_id)).at(-1)?.id !== sessionId) return;
    const session = this.session(sessionId);
    if (session?.provider !== 'dsh' || session.native_session_id !== parsed.data.native_session_id) return;
    const encoded = JSON.stringify(parsed.data);
    if (row.dsh_control_state_json === encoded) return;
    this.db.prepare('UPDATE conversation_turns SET dsh_control_state_json=? WHERE id=?').run(encoded, sessionId);
    const conversation = this.row(String(row.conversation_id));
    this.ports.event?.('conversation.native_control_state', {project_id:String(conversation.project_id),
      conversation_id:String(row.conversation_id), revision:Number(conversation.revision)});
  }
  observe(sessionId: string, kind: string, payload: unknown) {
    const isStreamingDelta =
      (kind === 'message.delta' || kind === 'stream.event' || kind === 'reasoning.delta') &&
      this.sessions.live.has(sessionId);
    if (isStreamingDelta) {
      let entry = this.liveProjections.get(sessionId);
      if (!entry) {
        const row = (this.selectTurnStmt ??= this.db.prepare(
          'SELECT * FROM conversation_turns WHERE id=?',
        )).get(sessionId);
        if (!row) return;
        const provider = (this.selectProviderStmt ??= this.db.prepare(
          'SELECT provider FROM agent_sessions WHERE id=?',
        )).get(sessionId)?.provider;
        const value = payload as Record<string, any>;
        const now = new Date().toISOString();
        if (!provider) {
          this.timings.observe(sessionId, kind, value, false, now);
          (this.touchConversationStmt ??= this.db.prepare(
            'UPDATE conversations SET updated_at=? WHERE id=? AND deleted_at IS NULL AND archived_at IS NULL',
          )).run(now, String(row.conversation_id));
          return;
        }
        entry = {
          conversationId: String(row.conversation_id),
          provider: provider as AgentProvider,
          isCcCompact: row.kind === 'compact' && row.compact_mode === 'crossnode_cc',
          projection: parse<ConversationOutputProjection | null>(row.projection_json, null),
          lastSavedText: String(row.assistant_text ?? ''),
          lastSavedTruncated: !!row.output_truncated,
          lastSavedJson: row.projection_json == null ? null : String(row.projection_json),
          dirty: false,
          lastFlushedAt: 0,
          lastConversationTouchAt: 0,
          flushTimer: null,
        };
        this.liveProjections.set(sessionId, entry);
      }
      const value = payload as Record<string, any>;
      const hadVisibleText = (entry.projection?.text.length ?? entry.lastSavedText.length) > 0;
      const projected = projectConversationOutput(entry.provider, entry.projection, {
        ...value,
        kind,
      });
      entry.projection = projected;
      entry.dirty = true;
      const visibleText = projected.text.length > 0;
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      if ((!hadVisibleText && visibleText) || nowMs - entry.lastFlushedAt >= LIVE_PROJECTION_FLUSH_MS) {
        this.flushLiveProjection(sessionId, nowMs, now);
      } else if (!entry.flushTimer) {
        entry.flushTimer = setTimeout(() => {
          try {
            this.flushLiveProjection(sessionId);
          } catch {
            // DB may already be closed during shutdown.
          }
        }, LIVE_PROJECTION_FLUSH_MS);
        entry.flushTimer.unref?.();
      }
      this.timings.observe(sessionId, kind, value, visibleText, now);
      if (nowMs - entry.lastConversationTouchAt >= LIVE_CONVERSATION_TOUCH_MS) {
        entry.lastConversationTouchAt = nowMs;
        (this.touchConversationStmt ??= this.db.prepare(
          'UPDATE conversations SET updated_at=? WHERE id=? AND deleted_at IS NULL AND archived_at IS NULL',
        )).run(now, entry.conversationId);
      }
      return;
    }

    if (this.liveProjections.has(sessionId)) {
      this.flushLiveProjection(sessionId);
    }
    const row = (this.selectTurnStmt ??= this.db.prepare(
      'SELECT * FROM conversation_turns WHERE id=?',
    )).get(sessionId);
    if (!row) {
      this.clearLiveProjection(sessionId);
      return;
    }
    if (kind === 'session.cleaned_up') this.interjections.schedule(String(row.conversation_id));
    const value = payload as Record<string, any>;
    if (kind === 'native.event') this.observeNativeControlState(row, sessionId, value);
    const now = new Date().toISOString();
    if (kind.startsWith('session.')) {
      // A lifecycle update needs only the persisted status. Keep the full
      // reader for legacy compact results whose stored status was unknown.
      const current=this.db.prepare('SELECT status FROM agent_sessions WHERE id=?').get(sessionId);
      const status=current?.status==='unknown' ? this.session(sessionId)?.status : current?.status;
      this.db.prepare('UPDATE conversation_turns SET status=?,updated_at=? WHERE id=?')
        .run(status ?? String(row.status), now, sessionId);
    }
    if (kind === 'session.failed') {
      const failure =
        value.error && typeof value.error === 'object'
          ? value.error
          : {
              code: 'SESSION_FAILED',
              message: 'The Agent session failed before producing a result.',
            };
      this.db.prepare('UPDATE conversation_turns SET error_json=?,updated_at=? WHERE id=?').run(
        JSON.stringify({
          code: String(failure.code ?? 'SESSION_FAILED'),
          message: String(failure.message ?? 'The Agent session failed.'),
          ...(failure.usage_limit && typeof failure.usage_limit === 'object'
            ? { usage_limit: failure.usage_limit }
            : {}),
        }),
        now,
        sessionId,
      );
    }
    if (kind === 'title') {
      const title = normalizeNativeTitle(value.title);
      if (title && typeof value.native_session_id === 'string')
        this.db
          .prepare(
            'UPDATE conversation_turns SET native_title=?,native_title_session_id=?,native_title_source=? WHERE id=?',
          )
          .run(title, value.native_session_id, value.native_title_source ?? null, sessionId);
    }
    if (kind === 'title' || kind === 'session.started' || kind === 'turn.finished')
      this.applyNativeTitle(sessionId);
    // Output projection is deliberately separate from raw native/audit events.
    const visibleText = this.projectOutput(row, kind, value);
    this.timings.observe(sessionId, kind, value, visibleText, now);
    (this.touchConversationStmt ??= this.db.prepare(
      'UPDATE conversations SET updated_at=? WHERE id=? AND deleted_at IS NULL AND archived_at IS NULL',
    )).run(now, String(row.conversation_id));
    const liveEntry = this.liveProjections.get(sessionId);
    if (liveEntry) {
      if (TERMINAL_SESSION_EVENTS.has(kind)) {
        this.clearLiveProjection(sessionId);
      } else {
        liveEntry.lastConversationTouchAt = Date.now();
      }
    }
    if (kind === 'session.failed' && this.session(sessionId)?.result?.model_started === false)
      this.ports.onTurnPrelaunchFailed?.(sessionId);
    if (kind === 'session.started')
      this.usageLimitContinue.observeTurnStarted(String(row.conversation_id));
    if (kind === 'session.failed')
      this.usageLimitContinue.observeTurnFailed(String(row.conversation_id), sessionId);
    if (kind === 'session.succeeded' && row.kind === 'compact' && row.compact_mode === 'crossnode_cc') {
      this.finalizeCcCompactTurn(sessionId);
    }
    if (kind === 'session.succeeded' || kind === 'session.failed')
      this.background.capture(sessionId);
    if (kind === 'session.succeeded')
      this.maybeNativeTitle(String(row.conversation_id), sessionId);
  }
  private anchorInterjection(sessionId: string, id: string, nativeId: string | null) {
    this.flushLiveProjection(sessionId);
    const row = this.db
      .prepare(
        'SELECT t.projection_json,t.assistant_text,s.provider FROM conversation_turns t LEFT JOIN agent_sessions s ON s.id=t.id WHERE t.id=?',
      )
      .get(sessionId);
    if (!row) return;
    // Claude reports the precise read point in-band; Codex reports the queued
    // user message after the steer is accepted. The delivery receipt for both
    // can arrive before the model actually consumes the message.
    if (['claude', 'codex'].includes(String(row.provider ?? ''))) return;
    const state = parse<Record<string, any>>(row.projection_json, {
      text: String(row.assistant_text ?? ''),
      truncated: false,
      characters: String(row.assistant_text ?? '').length,
    });
    const text = String(state.text ?? row.assistant_text ?? '');
    const anchorId = nativeId ?? id;
    const anchors = (Array.isArray(state.input_anchors) ? state.input_anchors : []).filter(
      (anchor: { id?: string }) => anchor.id !== anchorId,
    );
    anchors.push({ id: anchorId, offset: text.length });
    state.input_anchors = anchors.slice(-64);
    const encoded = JSON.stringify(state);
    this.db
      .prepare('UPDATE conversation_turns SET projection_json=? WHERE id=?')
      .run(encoded, sessionId);
    const liveEntry = this.liveProjections.get(sessionId);
    if (liveEntry) {
      liveEntry.projection = state as ConversationOutputProjection;
      liveEntry.lastSavedJson = encoded;
      liveEntry.dirty = false;
    }
  }
  private maybeNativeTitle(conversationId: string, sessionId: string) {
    if (this.nativeTitleStopped || !this.ports.nativeMetadata) return;
    if (this.nativeTitleRetries.get(conversationId)?.sessionId === sessionId) return;
    this.cancelNativeTitleRetry(conversationId);
    const row = this.row(conversationId), session = this.session(sessionId);
    const provider = this.profile(row)?.provider;
    if (row.deleted_at || row.archived_at || row.title_source === 'manual' ||
        session?.status !== 'succeeded' || !session.native_session_id ||
        this.pathRows(conversationId).at(-1)?.id !== sessionId || (provider !== 'claude' && provider !== 'codex' && provider !== 'minimax' && provider !== 'zcode' && provider !== 'grok')) return;
    const job = { sessionId, nativeId: session.native_session_id, revision: Number(row.revision),
      attempts: 0, retry: row.title_source !== 'native' };
    // Keep the exhausted decision until a new turn, so duplicate completion
    // events cannot start another retry budget for the same input.
    this.nativeTitleRetries.set(conversationId, job);
    void this.readNativeTitleWithRetry(conversationId, job);
  }
  private cancelNativeTitleRetry(conversationId: string) {
    const job = this.nativeTitleRetries.get(conversationId);
    if (job?.timer) clearTimeout(job.timer);
    this.nativeTitleRetries.delete(conversationId);
  }
  private nativeTitleRetryCurrent(conversationId: string, job: {sessionId:string;nativeId:string;revision:number}) {
    if (this.nativeTitleStopped || this.nativeTitleRetries.get(conversationId) !== job) return false;
    const row = this.db.prepare('SELECT * FROM conversations WHERE id=?').get(conversationId);
    return !!row && !row.deleted_at && !row.archived_at && row.title_source !== 'manual' &&
      Number(row.revision) === job.revision && !this.pending.has(conversationId) && !this.branchMutations.has(conversationId) &&
      this.pathRows(conversationId).at(-1)?.id === job.sessionId &&
      this.session(job.sessionId)?.status === 'succeeded' && this.session(job.sessionId)?.native_session_id === job.nativeId;
  }
  private async readNativeTitleWithRetry(conversationId: string, job: {
    sessionId:string;nativeId:string;revision:number;attempts:number;retry:boolean;timer?:ReturnType<typeof setTimeout>;
  }) {
    try {
      if (!this.nativeTitleRetryCurrent(conversationId, job)) return;
      const result = await this.syncNativeTitle(conversationId, job.sessionId,
        () => this.nativeTitleRetryCurrent(conversationId, job));
      if (result !== false || !job.retry || !this.nativeTitleRetryCurrent(conversationId, job)) return;
      const delay = [2000, 5000, 10000][job.attempts++];
      if (delay === undefined) return;
      job.timer = setTimeout(() => { job.timer = undefined; void this.readNativeTitleWithRetry(conversationId, job); }, delay);
      job.timer.unref();
    } catch { /* Optional metadata cannot fail or resume the conversation. */ }
  }
  private async syncNativeTitle(conversationId: string, sessionId?: string, isCurrent?:()=>boolean):Promise<boolean|undefined> {
    if (this.nativeTitleStopped || !this.ports.nativeMetadata) return;
    if (this.nativeTitleInFlight.has(conversationId)) return false;
    const row = this.row(conversationId);
    if (row.deleted_at || row.archived_at || row.title_source === 'manual') return;
    const latest = this.pathRows(conversationId).at(-1);
    if (!latest || (sessionId && latest.id !== sessionId)) return;
    sessionId = String(latest.id);
    const session = this.session(sessionId);
    if (session?.status !== 'succeeded' || !session.native_session_id) return;
    const profile = this.profile(row);
    if (!profile || profile.archived_at || (profile.provider !== 'claude' && profile.provider !== 'codex' && profile.provider !== 'minimax' && profile.provider !== 'zcode' && profile.provider !== 'grok')) return;
    if (latest.native_title && latest.native_title_session_id === session.native_session_id) return true;
    this.nativeTitleInFlight.add(conversationId);
    const observation: {version: number; conversation_id: string; native_lookup: string; native_read_ms?: number;
      native_source?: 'user' | 'provider'; generated_task_started: boolean; outcome: string} = {
      version: 1, conversation_id: conversationId, native_lookup: 'unavailable',
      generated_task_started: false, outcome: 'no_native_title',
    };
    try {
      const started = performance.now();
      let readFailed = false;
      const metadata = await this.ports.nativeMetadata(conversationId, sessionId).catch(() => {
        readFailed = true; return undefined;
      });
      observation.native_read_ms = Math.max(0, Math.round(performance.now() - started));
      observation.native_lookup = readFailed ? 'read_error' : !metadata ? 'unavailable'
        : !metadata.title ? 'no_title' : 'context_mismatch';
      const current = this.db.prepare('SELECT * FROM conversations WHERE id=?').get(conversationId);
      const newest = current ? this.pathRows(conversationId).at(-1) : undefined;
      if (this.nativeTitleStopped || isCurrent && !isCurrent() || !current || current.deleted_at || current.archived_at || current.title_source === 'manual'
        || current.revision !== row.revision || newest?.id !== sessionId) {
        observation.outcome = 'superseded'; return;
      }
      const rawTitle = metadata?.title?.value;
      const normalizedRawTitle = normalizeNativeTitle(rawTitle);
      const latestTurnText = normalizeNativeTitle(latest.text);
      const leakedPromptTitle =
        hasCrossnodePromptContext(rawTitle) ||
        (profile.provider === 'claude' && metadata?.title?.source === 'provider' &&
          !!latestTurnText &&
          normalizedRawTitle === latestTurnText);
      const title = leakedPromptTitle ? null : normalizedRawTitle;
      if (metadata?.native_session_id && metadata.native_session_id !== this.session(sessionId)?.native_session_id) return;
      if (!title || !metadata?.native_session_id) {
        if (leakedPromptTitle) observation.native_lookup = 'no_title';
        return false;
      }
      this.db.prepare('UPDATE conversation_turns SET native_title=?,native_title_session_id=?,native_title_source=? WHERE id=?')
        .run(title, metadata.native_session_id, metadata.title!.source, sessionId);
      this.applyNativeTitle(sessionId);
      observation.native_lookup = 'matched'; observation.native_source = metadata.title!.source;
      observation.outcome = 'native_applied';
      return true;
    } finally {
      this.nativeTitleInFlight.delete(conversationId);
      try {
        this.db.prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
          .run('conversation.title_observation', JSON.stringify(observation), new Date().toISOString());
      } catch { /* Diagnostics do not affect native title authority. */ }
    }
  }
  private applyNativeTitle(id: string) {
    const row = this.db.prepare('SELECT * FROM conversation_turns WHERE id=?').get(id);
    if (!row?.native_title) return;
    const newest = this.pathRows(String(row.conversation_id)).at(-1);
    const session = this.session(id);
    if (
      newest?.id !== id ||
      !session?.native_session_id ||
      session.native_session_id !== row.native_title_session_id
    )
      return;
    const applied = this.db
      .prepare(
        "UPDATE conversations SET title=?,title_source='native',revision=revision+1 WHERE id=? AND deleted_at IS NULL AND archived_at IS NULL AND title_source<>'manual' AND (title<>? OR title_source<>'native')",
      )
      .run(row.native_title, row.conversation_id, row.native_title);
    if (applied.changes) {
      const job = this.nativeTitleRetries.get(String(row.conversation_id));
      if (job?.timer) { clearTimeout(job.timer); job.timer = undefined; }
      if (job) job.retry = false;
      const current = this.db.prepare('SELECT project_id,revision FROM conversations WHERE id=?').get(row.conversation_id);
      if (current) {
        this.ports.event?.('conversation.updated', {
          conversation_id: String(row.conversation_id),
          project_id: String(current.project_id),
          revision: Number(current.revision),
        });
      }
    }
  }
  private flushLiveProjection(sessionId: string, nowMs = Date.now(), now = new Date(nowMs).toISOString()) {
    const entry = this.liveProjections.get(sessionId);
    if (!entry) return;
    if (entry.flushTimer) {
      clearTimeout(entry.flushTimer);
      entry.flushTimer = null;
    }
    if (!entry.dirty || !entry.projection) return;
    entry.dirty = false;
    const encoded = JSON.stringify(entry.projection);
    const visibleText = entry.isCcCompact
      ? formatCcCompactSummary(stripStreamingNextStepsSuffix(entry.projection.text))
      : stripStreamingNextStepsSuffix(entry.projection.text);
    if (
      visibleText !== entry.lastSavedText ||
      entry.projection.truncated !== entry.lastSavedTruncated ||
      encoded !== entry.lastSavedJson
    ) {
      try {
        (this.updateTurnOutputStmt ??= this.db.prepare(
          'UPDATE conversation_turns SET assistant_text=?,projection_json=?,output_truncated=?,updated_at=? WHERE id=?',
        )).run(
          visibleText,
          encoded,
          entry.projection.truncated ? 1 : 0,
          now,
          sessionId,
        );
        entry.lastSavedText = visibleText;
        entry.lastSavedTruncated = entry.projection.truncated;
        entry.lastSavedJson = encoded;
      } catch {
        // DB may already be closed during shutdown.
      }
    }
    entry.lastFlushedAt = nowMs;
  }
  private clearLiveProjection(sessionId: string) {
    const entry = this.liveProjections.get(sessionId);
    if (!entry) return;
    this.flushLiveProjection(sessionId);
    if (entry.flushTimer) {
      clearTimeout(entry.flushTimer);
      entry.flushTimer = null;
    }
    this.liveProjections.delete(sessionId);
  }
  private flushAllLiveProjections() {
    for (const sessionId of [...this.liveProjections.keys()]) {
      this.clearLiveProjection(sessionId);
    }
  }
  private projectOutput(row: Row, kind: string, payload: Record<string, any>) {
    // Avoid constructing the complete session (extensions/scheduler/runtime snapshot) for every token.
    const provider = (this.selectProviderStmt ??= this.db.prepare(
      'SELECT provider FROM agent_sessions WHERE id=?',
    )).get(row.id)?.provider;
    if (!provider) return false;
    const previous = parse<ConversationOutputProjection | null>(row.projection_json, null);
    const rawProjected = projectConversationOutput(provider as AgentProvider, previous, {
      ...payload,
      kind,
    });
    const isCcCompact = row.kind === 'compact' && row.compact_mode === 'crossnode_cc';
    const visibleText = isCcCompact
      ? formatCcCompactSummary(extractNextStepsFromText(rawProjected.text).text)
      : kind.startsWith('session.') ? extractNextStepsFromText(rawProjected.text).text
      : stripStreamingNextStepsSuffix(rawProjected.text);
    const encoded = JSON.stringify(rawProjected);
    if (
      visibleText !== row.assistant_text ||
      rawProjected.truncated !== !!row.output_truncated ||
      encoded !== row.projection_json
    ) {
      (this.updateTurnOutputStmt ??= this.db.prepare(
        'UPDATE conversation_turns SET assistant_text=?,projection_json=?,output_truncated=?,updated_at=? WHERE id=?',
      )).run(
        visibleText,
        encoded,
        rawProjected.truncated ? 1 : 0,
        new Date().toISOString(),
        row.id,
      );
      const entry = this.liveProjections.get(String(row.id));
      if (entry) {
        entry.projection = rawProjected;
        entry.lastSavedText = visibleText;
        entry.lastSavedTruncated = rawProjected.truncated;
        entry.lastSavedJson = encoded;
        entry.dirty = false;
        entry.lastFlushedAt = Date.now();
      }
    }
    return visibleText.length > 0;
  }
  stopPending() {
    this.flushAllLiveProjections();
    this.stopping = true;
    this.nativeTitleStopped = true;
    for (const id of this.nativeTitleRetries.keys()) this.cancelNativeTitleRetry(id);
    this.background.stop();
    void this.usageLimitContinue.close();
    this.interjections.stop();
    for (const pending of this.pending.values()) pending.cancelled = true;
  }
}
