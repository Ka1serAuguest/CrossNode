import { NextStepsStream } from '../../contracts/src/next-steps.ts';
import {
  nativeControlsSchema,
  resolveNativeControls,
  nativeBridgePermission,
  nativeRequiresFullAccess,
} from '../../agent-host/src/native-controls.ts';
import { turnPermissionContext } from '../../contracts/src/permissions.ts';
import { providerSubagentPolicyContext } from '../../agent-host/src/subagent-policy.ts';
import { swarmRuntimeControlsSchema } from '../../agent-host/src/swarm-controls.ts';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {executionRuntimeRoot} from '../../agent-host/src/runtime-layout.ts';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { performance } from 'node:perf_hooks';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { ClientChannel, SFTPWrapper } from 'ssh2';
import { z } from 'zod';
import { dshControlIntentSchema } from '../../agent-host/src/dsh-control-state.ts';
import {
  readRemoteBundleBytes,
  resolveLocalRunnerSpawn,
} from '../../platform/src/protected-runtime.ts';
import { dshPlanAdmission } from './dsh-plan-admission.ts';
import { fail, id, publicError } from '../../contracts/src/index.ts';
import { canonical, hash } from '../../p0-host/src/hash.ts';
import type { Host } from '../../p0-host/src/host.ts';
import type { CheckoutLeases } from './checkout-leases.ts';
import { PRIMARY_CHECKOUT_ID } from './checkout-status-cache.ts';
import { localAgentExecution, observeMacRuntime } from './local-agent-execution.ts';
import { claudeNativeInputError, normalizeClaudeEvent } from '../../agent-host/src/claude.ts';
import { normalizeAntigravityEvent } from '../../agent-host/src/antigravity-events.ts';
import { normalizeMinimaxEvent } from '../../agent-host/src/minimax-events.ts';
import { normalizeZcodeEvent } from '../../agent-host/src/zcode-events.ts';
import { normalizeGrokEvent } from '../../agent-host/src/grok-events.ts';
import { nativeTitleEvent } from '../../agent-host/src/native-title.ts';
import {readAntigravityPromptAnchor,readClaudePromptAnchor,readCodexPromptAnchor,readMinimaxPromptAnchor,readZcodePromptAnchor,readGrokPromptAnchor,retainedRuntimeContext,runtimeContextReceiptSchema} from '../../agent-host/src/runtime-context-receipt.ts';
import { normalizeCodexEvent } from '../../agent-host/src/codex.ts';
import {codexNativeGoalStateSchema,codexNativeGoalResultSchema} from '../../contracts/src/codex-native-goal.ts';
import { sessionTimeoutSchema } from '../../agent-host/src/session-time-limit.ts';
import { agentProviderSchema } from '../../agent-host/src/profile.ts';
import { agentProfileSchema } from '../../agent-host/src/profile.ts';
import {
  inferenceOptionsSchema,
  InferenceOptionsStore,
} from '../../agent-host/src/inference-options.ts';
import type { InferenceOptions } from '../../agent-host/src/inference-options.ts';
import { agentEnvironment } from '../../agent-host/src/runtime-settings.ts';
import { nativeAgentEnvironment } from '../../agent-host/src/native-config.ts';
import { dshNativeResolutionOptions } from '../../agent-host/src/dsh-native.ts';
import type { AgentProfiles } from './agent-profiles.ts';
import { previewAgentProfile, sameRuntimeAfterCodexUpdate } from './agent-runtime.ts';
import { providerSupportsPlatform } from './provider-capabilities.ts';
import { buildResumeCompatibility, compareRuntimeCompatibility, explicitDshProviderChange } from './runtime-compatibility.ts';
import { readRuntimeResumeEvidence } from './runtime-compatibility-reader.ts';
import type { AgentRuntimeSnapshot } from './agent-runtime.ts';
import { normalizeDshEvent, releaseDshLease } from '../../agent-host/src/dsh.ts';
import { canInlineMedia, type InlineMedia, imageLimitsForProvider } from '../../agent-host/src/image-input.ts';
import { sanitizeToolEvent } from '../../mcp-bridge/src/content.ts';
import { Artifacts } from './artifacts.ts';
import { AssistantOutputStore } from './assistant-output-store.ts';
import { snapshotReplyImages } from './reply-image-snapshots.ts';
import { SessionImageOutputs } from './session-image-output.ts';
import type {AssistantOutputImage} from '../../contracts/src/assistant-output.ts';
import {
  nativeSessionImage,
  sessionAttachmentContext,
  validateSessionAttachments,
} from './session-attachments.ts';
import { hasExtensionChanges, type ExtensionChanges, type ManagedExtensions } from './extensions.ts';
import type { ExtensionSnapshot } from '../../extensions/src/contracts.ts';
import { Nodes, durableNodeRuntimeMatches, remoteCommand, shellQuote, nodeRuntimeHash, nodeRuntimeMatches, publicNodeConfig } from './nodes.ts';
import { windowsSessionDirectoryCommands } from './windows-session-directory.ts';
import { buildWindowsAclCommand } from './windows-acl.ts';
import { ExecutionScheduler, type SchedulingHolder } from './execution-scheduler.ts';
import {
  activityHint,
  hostSessionActivity,
  lifecycleSessionActivity,
  nativeSessionActivity,
  sameActivity,
  recordedSessionActivity,
  advanceNativeActivity,
} from './session-activity.ts';
import { dshFailureCause } from '../../contracts/src/dsh-failure.ts';
import type { ActivityHint, SessionActivity, NativeActivityState } from './session-activity.ts';
import { ApprovalAwareClock } from './approval-clock.ts';
import { ConversationRuntimes, verifyLocalRuntimeStopped, verifyRemoteRuntimeStopped } from './conversation-runtimes.ts';
import type { RetainedDurableRuntime } from './conversation-runtimes.ts';
import { classifySessionInterruption, deriveNativeRecoveryEffects, evaluateSessionRecovery } from './session-recovery.ts';
import type { InterruptedSessionRecovery, RecoveryOperation } from './session-recovery.ts';
import { RemoteRuntimeFileError } from './remote-runtime-files.ts';
import { runtimeFailure, runtimeFailurePhase } from '../../agent-host/src/runtime-failure.ts';
import { RemoteRuntimeBundles } from './remote-runtime-bundles.ts';
import { readRuntimeTransportDiagnostic } from './runtime-transport-loss.ts';
import { conversationForkSourceAllowed, sessionForkAnchor } from './session-fork.ts';
import { isOriginalBranchMaterialization } from './conversation-branches.ts';
import type { NativeForkSpec } from '../../agent-host/src/native-fork.ts';
import { compactReceiptSchema, compactReceiptDashboardUpdate } from '../../agent-host/src/compact-receipt.ts';
const root = fileURLToPath(new URL('../../../', import.meta.url));

const compactJobSchema = z.object({
  session_id:id,node_id:id,node_runtime_hash:z.string().regex(/^sha256:[a-f0-9]{64}$/),
  runtime_directory:z.string().min(1),native_session_id:z.string().min(1).max(200),
  lease_sha256:z.string().regex(/^[a-f0-9]{64}$/),created_at:z.string().datetime(),
}).strict();
export type SessionCompactJob = z.infer<typeof compactJobSchema>;
const durableCursorSchema=z.object({seq:z.number().int().nonnegative().safe(),offset:z.number().int().nonnegative().safe()}).strict();
export type SessionDurableCursor=z.infer<typeof durableCursorSchema>;
const durableTurnSchema=z.object({
  session_id:id,conversation_id:id,project_id:id,node_id:id,
  node_runtime_hash:z.string().regex(/^sha256:[a-f0-9]{64}$/),runtime_directory:z.string().min(1),
  lease_sha256:z.string().regex(/^[a-f0-9]{64}$/),runner:z.string().min(1),mcpScript:z.string().min(1),
  control_script:z.string().min(1).optional(),control_version:z.string().regex(/^[a-f0-9]{64}$/).optional(),
  native_session_id:z.string().min(1).max(200).optional(),created_at:z.string().datetime(),
  expected_prompt_sha256:z.string().regex(/^sha256:[a-f0-9]{64}$/).optional(),
}).strict();
export type SessionDurableTurn=z.infer<typeof durableTurnSchema>;

/** Compute an isolated per-conversation DSH home inside the conversation's runtime directory. */
export function conversationDshHomePath(
  runtimeDirectory: string,
  nodeId: string,
  remotePlatform?: 'linux' | 'windows',
): string {
  if (nodeId === 'local') return path.join(runtimeDirectory, 'dsh-home');
  if (remotePlatform === 'windows') {
    return runtimeDirectory.includes('\\') && !runtimeDirectory.includes('/')
      ? path.win32.join(runtimeDirectory, 'dsh-home')
      : runtimeDirectory.replace(/[\\/]+$/, '') + '/dsh-home';
  }
  return path.posix.join(runtimeDirectory, 'dsh-home');
}

function sameDshHomePath(
  left: string | undefined,
  right: string,
  nodeId: string,
  remotePlatform?: 'linux' | 'windows',
): boolean {
  if (!left) return false;
  if ((nodeId === 'local' && process.platform === 'win32') || (nodeId !== 'local' && remotePlatform === 'windows'))
    return path.win32.normalize(left).toLowerCase() === path.win32.normalize(right).toLowerCase();
  return path.posix.normalize(left) === path.posix.normalize(right);
}

function withConversationDshHome(
  snapshot: AgentRuntimeSnapshot,
  home: string,
): AgentRuntimeSnapshot {
  if (snapshot.provider !== 'dsh' || !snapshot.runtime.dsh) return snapshot;
  if (snapshot.runtime.dsh.home === home) return snapshot;
  const nextRuntime: AgentRuntimeSnapshot['runtime'] = {
    ...snapshot.runtime,
    dsh: { ...snapshot.runtime.dsh, home },
  };
  const nextBinding = {
    provider: snapshot.provider,
    node_id: snapshot.node_id,
    node_runtime_hash: snapshot.node_runtime_hash,
    executable: snapshot.executable,
    executable_args: snapshot.executable_args,
    model: snapshot.model,
    runtime: nextRuntime,
  };
  const updated: AgentRuntimeSnapshot = {
    ...snapshot,
    runtime: nextRuntime,
    runtime_hash: hash(canonical(nextBinding)),
  };
  updated.resume_compatibility = buildResumeCompatibility(updated);
  return updated;
}

/** Persisted candidates only. The runtime separately proves lease ownership and process absence. */
export function localDshRecoveryDirectories(db: DatabaseSync, home: string): string[] {
  const normalize = (value: unknown): string | null => {
    if (typeof value !== 'string' || !path.isAbsolute(value)) return null;
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const expected = normalize(home);
  if (!expected) return [];
  const seen = new Set<string>(), directories: string[] = [];
  const rows = db.prepare(`SELECT runtime_directory,agent_profile_json FROM agent_sessions
    WHERE provider='dsh' AND node_id='local' AND runtime_directory IS NOT NULL AND agent_profile_json IS NOT NULL
    ORDER BY created_at DESC,id DESC`).all();
  for (const row of rows) {
    try {
      const snapshot = JSON.parse(String(row.agent_profile_json));
      const effectiveHome = snapshot?.runtime?.swarm?.ephemeral_dsh_home ?? snapshot?.runtime?.dsh?.home;
      if (snapshot?.provider !== 'dsh' || snapshot.node_id !== 'local' ||
          normalize(effectiveHome) !== expected) continue;
      const directory = normalize(row.runtime_directory);
      if (!directory || seen.has(directory)) continue;
      seen.add(directory);
      directories.push(String(row.runtime_directory));
    } catch { /* A damaged or unbound snapshot cannot nominate a lease owner. */ }
  }
  return directories;
}

export interface PreparedSessionRecovery {
  session_id: string;
  result_json: string | null;
  updated_at: string;
  evidence_hash: string;
  recovery: InterruptedSessionRecovery;
  stopped_reason: string;
}
function compatibilityChanges(fields: string[]) {
  return (
    [
      ...new Set(
        fields.map((field) => {
          if (field === 'compatibility') return '会话版本或校验信息';
          if (field === 'runtime.native_config.config_sha256') return 'Codex 配置版本';
          if (/connection|environment|native_config/.test(field)) return '模型通道或账号配置';
          if (/node/.test(field)) return '运行节点';
          if (/executable/.test(field)) return 'Agent 程序位置';
          if (/profile_id|provider/.test(field)) return 'Agent 档案';
          if (/inference|model|reasoning/.test(field)) return '模型参数';
          return '运行设置';
        }),
      ),
    ].join('、') || '运行配置'
  );
}
export const sessionSchema = z
  .object({
    id,
    project_id: id,
    node_id: id,
    grant_id: id,
    provider: agentProviderSchema,
    prompt: z.string().min(1).max(100000),
    work_mode: z.enum(['default', 'plan']).optional(),
    dsh_native_plan: z.boolean().optional(),
    native_controls: nativeControlsSchema.optional(),
    dsh_control_intent: dshControlIntentSchema.optional(),
    dsh_control_requested: dshControlIntentSchema.optional(),
    native_goal: z.string().trim().min(1).max(20000).optional(),
    native_goal_id: z.string().min(1).max(200).optional(),
    native_goal_action: z.literal('resume').optional(),
    control: z.literal('compact').optional(),
    compact_instructions: z.string().trim().min(1).max(4000).optional(),
    model: z.string().min(1).max(200).optional(),
    attachments: z
      .array(z.object({ artifact_id: id }).strict())
      .max(1500)
      .refine((items) => new Set(items.map((item) => item.artifact_id)).size === items.length, {
        message: 'Each session attachment may be listed only once.',
      })
      .optional(),
    resume_from: id.optional(),
    fork_from: z.object({ session_id: id, boundary: z.literal('after').optional() }).strict().optional(),
    materialized_fork: z
      .object({
        source_session_id: id,
        native_session_id: z
          .string()
          .min(1)
          .max(200)
          .refine((value) => !/[\x00-\x1f\x7f]/.test(value)),
        runtime_directory: z.string().min(1).max(2048),
      })
      .strict()
      .optional(),
    local_executable: z.string().optional(),
    local_executable_args: z.array(z.string()).max(10).default([]),
    timeout_ms: sessionTimeoutSchema,
    auto_renew_grant: z.boolean().optional(),
    idle_warning_ms: z
      .number()
      .int()
      .min(1000)
      .max(Number.MAX_SAFE_INTEGER)
      .nullable()
      .default(900000),
    idempotency_key: id,
    extension_ids: z.array(id).optional(),
    disabled_extension_ids: z.array(id).optional(),
    expected_extensions_hash: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .optional(),
    swarm_controls: swarmRuntimeControlsSchema.optional(),
    scheduling_priority: z.enum(['P0', 'P1', 'P2', 'P3']).optional(),
    swarm_id: id.optional(),
    swarm_max_active_workers: z.number().int().min(1).max(64).optional(),
  })
  .strict();
export type SessionInput = z.infer<typeof sessionSchema> & { request_thread_title?: true };
export const profileSessionSchema = sessionSchema
  .omit({
    node_id: true,
    provider: true,
    model: true,
    local_executable: true,
    local_executable_args: true,
  })
  .extend({
    agent_profile_id: id,
    expected_profile_revision: z.number().int().positive(),
    runtime_options: inferenceOptionsSchema.optional(),
  })
  .strict();
export const sessionRequestSchema = z.union([profileSessionSchema, sessionSchema]);
interface Live {
  status: string;
  activity: SessionActivity;
  nativeActivity: ActivityHint;
  imageTransferActivity?: ActivityHint;
  hostActivity: ActivityHint | null;
  responseEnded: boolean;
  queueAbort: AbortController;
  cancelled: boolean;
  stop?: () => void;
  done: Promise<void>;
  resolve: () => void;
  host: Host;
  node_id: string;
  grant_id: string;
  runtimeDirectory: string;
  last_activity_at: string;
  localProcessAlive?: () => boolean;
  activityTick: number;
  lastHostEvent: number;
  inactivity_warning: boolean;
  waiting_for_approval: boolean;
  waiting_for_input: boolean;
  active_tool: boolean;
  stop_reason: string | null;
  resumeInferenceChange?: boolean;
  resumeProviderChange?: boolean;
  durableCompactDisconnected?: boolean;
  lastHostActivityCheckAt?: number;
}
/** Owner statuses that prove the worker which held a checkout write lease has stopped. */
const LEASE_WORKER_STOPPED = new Set(['succeeded', 'failed', 'cancelled']);
export const CHECKOUT_LEASE_SWEEP_MS = 2000;

export type SchedulingBlocker = {
  owner_kind: string;
  owner_id: string;
  checkout_id: string | null;
  lease_state: 'active' | 'draining' | null;
  drain_reason: string | null;
  since: string | null;
  session_status: string | null;
  conversation_id: string | null;
  conversation_title: string | null;
  /** True when only an explicit owner reconciliation can release the lease (worker outcome unknown). */
  needs_owner_reconcile: boolean;
};

/**
 * Whether a turn must hold the checkout's exclusive write lease for its whole
 * duration. The primary directory is shared like a normal editor workspace:
 * several conversations may write concurrently and stale writes are rejected
 * by their content preconditions. An isolated worktree, or a project that opts
 * into `exclusive`, keeps the turn-long lease.
 */
export function requiresExclusiveCheckoutLease(input: {
  writer: boolean;
  checkout_id: string;
  primary_write_policy?: 'parallel' | 'exclusive' | undefined;
}): boolean {
  if (!input.writer) return false;
  if (input.checkout_id !== PRIMARY_CHECKOUT_ID) return true;
  return (input.primary_write_policy ?? 'parallel') === 'exclusive';
}

export type CheckoutPeer = {
  session_id: string;
  conversation_id: string | null;
  conversation_title: string | null;
};

// Shared recovery projections deliberately exclude pinned extension payloads.
const sessionIdentityColumns = 'id,project_id,node_id,provider,node_runtime_hash,runtime_directory,agent_profile_json,status,native_session_id';
const sessionRecoveryColumns = sessionIdentityColumns + ',grant_id,request_hash,request_json,result_json,updated_at,created_at,node_snapshot_json,last_activity_at,inference_options_json';

export class Sessions {
  checkoutLeases?: CheckoutLeases;
  conversationTitle?: (conversationId: string) => string | null;
  /**
   * Project setting for the primary directory. `parallel` (the default when
   * unset) admits writing turns without a turn-long exclusive lease.
   */
  primaryWritePolicy?: (projectId: string) => 'parallel' | 'exclusive';
  /** Hosts of leases that ended their turn while the checkout was not yet quiescent. */
  private drainingLeaseHosts = new Map<string, Host>();
  private leaseSweepTimer: ReturnType<typeof setInterval> | undefined;
  private durableNotifications:Array<{id:string;kind:string;payload:unknown}>|undefined;
  readonly presentationTime = {messages:0,detail:0,lists:0};
  readonly sendAdmission = new Map<string, {
    conversation:string; receivedAt:number; started:number; ready:number; admitted:number;
  }>();
  private readonly eventListeners = new Map<string, Set<() => void>>();
  /** Wake live readers only after the event and conversation projection are durable. */
  subscribe(id: string, listener: () => void): () => void {
    let listeners = this.eventListeners.get(id);
    if (!listeners) this.eventListeners.set(id, (listeners = new Set()));
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.eventListeners.delete(id);
    };
  }
  onEvent?: (sessionId: string, kind: string, payload: unknown) => void;
  onDashboard?: (sessionId: string, payload: unknown) => void;
  /** Wake read-only restart recovery when the owner requests an exact saved runtime stop. */
  onDurableCancellationRequested?: (record: SessionDurableTurn) => void;
  onDurableConnectionChanged?: (sessionId: string, connected: boolean) => void;
  conversationForSession?: (sessionId: string) => string | null;
  swarmForkAllowed?: (targetSessionId: string, sourceSessionId: string) => boolean;
  knownSubagents?: (
    projectId: string,
    rootNativeId: string,
    scope: { conversation_id?: string | null; team_id?: string | null },
  ) => import('../../contracts/src/native-subagents.ts').SeededSubagent[];
  prepareNode?: (nodeId: string, signal: AbortSignal) => Promise<void>;
  externalRuntimeBusy: (nodeId: string, provider: string) => boolean = () => false;
  assertNewSession?: () => void;
  db: DatabaseSync;
  nodes: Nodes;
  profiles?: AgentProfiles;
  extensions?: ManagedExtensions;
  onSessionClosed?: (sessionId: string) => Promise<void>;
  private attachmentReader?: Artifacts;
  memoryPromptContext?: (input: {
    project_id: string;
    agent_profile_id?: string | null;
    read_only?: boolean;
    swarm_role?: 'none' | 'coordinator' | 'worker';
  }) => string;
  live = new Map<string, Live>();
  inferenceOptions: InferenceOptionsStore;
  scheduler: ExecutionScheduler;
  readonly conversationRuntimes: ConversationRuntimes;
  private remoteBundles = new RemoteRuntimeBundles();
  private durableConnections = new Map<string, {connected: boolean; synchronized?: boolean}>();
  private recoveredActivities = new Map<string, NativeActivityState>();
  private recoveredImages=new Map<string,{record:string;host:Pick<Host,'config'>;root:string;receiver:SessionImageOutputs;signal:AbortSignal}>();
  private recoveredSlots = new Map<string, () => void>();
  private insertEventStmt?: StatementSync;
  private releaseRecoveredSlot(sessionId: string) {
    const release = this.recoveredSlots.get(sessionId);
    if (!release) return;
    this.recoveredSlots.delete(sessionId);
    release();
  }
  constructor(db: DatabaseSync, nodes: Nodes, profiles?: AgentProfiles) {
    this.inferenceOptions = new InferenceOptionsStore(db);
    this.scheduler = new ExecutionScheduler(db);
    this.db = db;
    this.nodes = nodes;
    this.conversationRuntimes = new ConversationRuntimes(nodes);
    this.conversationRuntimes.onDashboard = (id, value) => {
      try {
        this.onDashboard?.(id, value);
      } catch {
        /* Telemetry must not break execution. */
      }
    };
    this.conversationRuntimes.onNativeTitle = (id, payload) => {
      try {
        this.recordLateNativeTitle(id, payload);
      } catch {
        /* Late title metadata must not disrupt runtime state. */
      }
    };
    this.profiles = profiles;
    db.exec("CREATE TABLE IF NOT EXISTS session_compact_jobs(session_id TEXT PRIMARY KEY,node_id TEXT NOT NULL,node_runtime_hash TEXT NOT NULL,runtime_directory TEXT NOT NULL,native_session_id TEXT NOT NULL,lease_sha256 TEXT NOT NULL,created_at TEXT NOT NULL,binding_json TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending',reconciled_at TEXT,receipt_hash TEXT)");
    db.exec("CREATE TABLE IF NOT EXISTS session_durable_turns(session_id TEXT PRIMARY KEY,node_id TEXT NOT NULL,record_json TEXT NOT NULL,binding_json TEXT NOT NULL,cursor_seq INTEGER NOT NULL,cursor_offset INTEGER NOT NULL,state TEXT NOT NULL DEFAULT 'pending',detached_by_restart INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL)");
    this.conversationRuntimes.onDurableTurnRegistered=(record,cursor)=>this.registerDurableTurn(record,cursor);
    this.conversationRuntimes.onDurableFrame=(sessionId,cursor,apply)=>this.commitDurableFrame(sessionId,cursor,apply);
    this.conversationRuntimes.onDurableConnection=(sessionId,connected,synchronized)=>this.durableConnection(sessionId,connected,synchronized);
    this.conversationRuntimes.retainedDurableRuntime=(conversationId,nodeId,directory)=>this.retainedDurableRuntime(conversationId,nodeId,directory);
    this.conversationRuntimes.onDurableRuntimeRetired=record=>this.markDurableRuntimeRetired(record);
    this.conversationRuntimes.onOwnedDurableRuntimeStopped=record=>{this.markOwnedDurableRuntimeStopped(record);};
    this.conversationRuntimes.onCompactJobRegistered = (record:SessionCompactJob) => { this.registerCompactJob(record); };
    this.conversationRuntimes.referencedDurableRecords = (nodeId?: string) => {
      const rows = nodeId
        ? this.db.prepare("SELECT session_id,node_id,record_json FROM session_durable_turns WHERE state<>'retired' AND node_id=?").all(nodeId)
        : this.db.prepare("SELECT session_id,node_id,record_json FROM session_durable_turns WHERE state<>'retired'").all();
      const records: Array<{ node_id: string; session_id?: string; runner?: string; mcpScript?: string; control_script?: string; control_version?: string }> = [];
      for (const row of rows) {
        try {
          const parsed = JSON.parse(String(row.record_json));
          records.push({
            node_id: String(row.node_id),
            session_id: String(row.session_id),
            runner: typeof parsed?.runner === 'string' ? parsed.runner : undefined,
            mcpScript: typeof parsed?.mcpScript === 'string' ? parsed.mcpScript : undefined,
            control_script: typeof parsed?.control_script === 'string' ? parsed.control_script : undefined,
            control_version: typeof parsed?.control_version === 'string' ? parsed.control_version : undefined,
          });
        } catch { /* Ignore corrupted legacy rows without blocking active protection. */ }
      }
      return records;
    };
    db.exec(`CREATE TABLE IF NOT EXISTS agent_sessions(id TEXT PRIMARY KEY,project_id TEXT NOT NULL,node_id TEXT NOT NULL,grant_id TEXT NOT NULL,provider TEXT NOT NULL,key TEXT UNIQUE NOT NULL,request_hash TEXT NOT NULL,request_json TEXT NOT NULL,status TEXT NOT NULL,native_session_id TEXT,result_json TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,session_id TEXT NOT NULL,kind TEXT NOT NULL,payload_json TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS session_events_session_seq ON session_events(session_id,seq);
      CREATE INDEX IF NOT EXISTS session_events_session_kind_time ON session_events(session_id,kind,created_at);
      CREATE INDEX IF NOT EXISTS agent_sessions_created_id ON agent_sessions(created_at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS agent_sessions_project_created_id ON agent_sessions(project_id,created_at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS agent_sessions_grant_created ON agent_sessions(grant_id,created_at DESC);
      CREATE INDEX IF NOT EXISTS agent_sessions_project_grant ON agent_sessions(project_id,grant_id);
      CREATE INDEX IF NOT EXISTS agent_sessions_status ON agent_sessions(status);
      CREATE INDEX IF NOT EXISTS agent_sessions_provider_node_created ON agent_sessions(provider,node_id,created_at DESC,id DESC);`);
    db.exec(`CREATE TABLE IF NOT EXISTS session_resume_compatibility(
      session_id TEXT PRIMARY KEY, runtime_hash TEXT NOT NULL, evidence_json TEXT NOT NULL);`);
    if (
      !db
        .prepare('PRAGMA table_info(agent_sessions)')
        .all()
        .some((r) => r.name === 'runtime_directory')
    )
      db.exec('ALTER TABLE agent_sessions ADD COLUMN runtime_directory TEXT');
    const columns = new Set(
      db
        .prepare('PRAGMA table_info(agent_sessions)')
        .all()
        .map((r) => r.name),
    );
    for (const column of [
      'node_runtime_hash',
      'node_snapshot_json',
      'agent_profile_json',
      'extension_snapshot_json',
      'extension_catalog_json',
      'extension_changes_json',
      'last_activity_at',
      'inference_options_json',
    ])
      if (!columns.has(column))
        db.exec('ALTER TABLE agent_sessions ADD COLUMN ' + column + ' TEXT');
    // A new context has a new runtime directory, while the controlled DSH home
    // can still carry an older worker's lease. Supply persisted owners, not the
    // newest attempt alone; the runtime verifies the exact lease before release.
    this.conversationRuntimes.localDshRecoveryDirectories = home => localDshRecoveryDirectories(this.db, home);
    // Existing sessions receive the pre-edit configuration as their historical binding.
    for (const row of db
      .prepare(
        "SELECT id,node_id FROM agent_sessions WHERE node_id<>'local' AND node_snapshot_json IS NULL",
      )
      .all()) {
      const stored = db
        .prepare('SELECT config_json FROM nodes WHERE id=?')
        .get(String(row.node_id));
      if (!stored) continue;
      const config = nodes.config(String(row.node_id));
      db.prepare(
        'UPDATE agent_sessions SET node_runtime_hash=?,node_snapshot_json=? WHERE id=?',
      ).run(nodeRuntimeHash(config), JSON.stringify(publicNodeConfig(config)), String(row.id));
    }
    nodes.isInUse = (nodeId) => [...this.live.values()].some((state) => state.node_id === nodeId);
    for (const row of db
      .prepare(
        "SELECT id,project_id,node_id,provider,status,native_session_id,runtime_directory,agent_profile_json,created_at FROM agent_sessions WHERE status IN ('accepted','preparing','running','cancelling')",
      )
      .all()) {
      if(this.db.prepare("SELECT 1 FROM session_durable_turns WHERE session_id=? AND state IN ('pending','cancel_requested')").get(String(row.id))){
        this.db.prepare("UPDATE session_durable_turns SET detached_by_restart=1,state=CASE WHEN ?='cancelling' THEN 'cancel_requested' ELSE state END,updated_at=? WHERE session_id=?").run(row.status,new Date().toISOString(),String(row.id));
        this.durableConnection(String(row.id),false);
        const profile = row.agent_profile_json
          ? (JSON.parse(String(row.agent_profile_json)) as {
              profile_id?: string;
              runtime?: {
                dsh?: { home?: string };
                swarm?: { role?: 'coordinator' | 'worker'; ephemeral_dsh_home?: string };
              };
            })
          : null;
        const provider = String(row.provider);
        const runtimeDirectory = String(row.runtime_directory ?? row.id);
        const runtime =
          provider === 'dsh'
            ? 'dsh:' +
              (profile?.runtime?.swarm?.ephemeral_dsh_home ??
                profile?.runtime?.dsh?.home ??
                profile?.profile_id ??
                runtimeDirectory)
            : provider + ':' + runtimeDirectory;
        const swarmRole = profile?.runtime?.swarm?.role;
        const release = this.scheduler.trackRecovered({
          id: String(row.id),
          project_id: String(row.project_id),
          node_id: String(row.node_id),
          provider,
          runtime,
          ...(swarmRole === 'coordinator'
            ? { priority: 'P1' as const }
            : swarmRole === 'worker'
              ? { priority: 'P3' as const, is_swarm_worker: true }
              : {}),
          admitted_at: String(row.created_at),
          since: String(row.created_at),
        });
        this.recoveredSlots.set(String(row.id), release);
        continue;
      }
      this.finish(String(row.id), 'unknown', {
        ...(row.status === 'accepted' && !row.native_session_id ? { model_started: false } : {}),
        interrupted_by_restart: true,
        error: {
          code: 'STATE_UNKNOWN',
          message: 'Coordinator restarted. No automatic model replay was attempted.',
        },
      });
    }
    db.prepare(
      `UPDATE session_durable_turns
       SET state='interrupted', updated_at=?
       WHERE state IN ('pending','cancel_requested')
         AND EXISTS (
           SELECT 1 FROM agent_sessions s
           WHERE s.id = session_durable_turns.session_id
             AND s.status NOT IN ('accepted','preparing','running','cancelling')
         )`,
    ).run(new Date().toISOString());
    nodes.onDisconnect = (nodeId) => {
      const preserveDurableCompacts=!this.nodes.poolStatus(nodeId).manually_stopped;
      void this.conversationRuntimes.closeNode(nodeId,{preserveDurableCompacts,preserveDurableRuntimes:preserveDurableCompacts});
      for (const [sessionId, state] of this.live)
        if (state.node_id === nodeId) {
          if(preserveDurableCompacts&&this.conversationRuntimes.isDurableSession(sessionId)&&
             this.db.prepare("SELECT 1 FROM session_durable_turns WHERE session_id=? AND state IN ('pending','cancel_requested')").get(sessionId)){
            // The original lease and grant continue unchanged. A transport gap
            // is not owner cancellation and grants no new authority.
            this.durableConnection(sessionId,false);
            continue;
          }
          if(preserveDurableCompacts && this.conversationRuntimes.isDurableCompact(sessionId) &&
              this.db.prepare("SELECT 1 FROM session_compact_jobs WHERE session_id=? AND state='pending'").get(sessionId)){
            state.durableCompactDisconnected=true;
            state.host.store.revoke(state.grant_id,'session_lost');
            state.host.endSessionAuthority(state.grant_id,sessionId,'session_lost');
            this.event(sessionId,'session.compact_transport_disconnected',{
              original_context_preserved:true,replay_previous_prompt:false,tool_authorization_revoked:true,
            });
            continue;
          }
          const queued =
            this.get(sessionId).status === 'accepted' &&
            this.scheduler.session(sessionId)?.state !== 'admitted';
          state.stop_reason = 'disconnected';
          state.queueAbort.abort();
          state.host.store.revoke(state.grant_id, 'session_lost');
          void this.onSessionClosed?.(sessionId);
          void this.extensions?.closeSession(sessionId);
          this.finish(sessionId, queued ? 'failed' : 'unknown', {
            error: {
              code: 'DISCONNECTED',
              message: 'Remote session connection was lost. Its local capability was revoked.',
            },
            stop_reason: state.stop_reason,
            ...(queued ? { model_started: false } : {}),
          });
          state.host.endSessionAuthority(state.grant_id, sessionId, 'session_lost');
          state.stop?.();
        }
    };
  }

  private durableBinding(record:SessionDurableTurn){
    const row=this.db.prepare(`SELECT ${sessionRecoveryColumns} FROM agent_sessions WHERE id=?`).get(record.session_id);
    if(!row||row.node_id==='local'||row.node_id!==record.node_id||row.project_id!==record.project_id||
       row.node_runtime_hash!==record.node_runtime_hash||row.runtime_directory!==record.runtime_directory)
      fail('SCOPE_DENIED','Durable runtime does not belong to this accepted turn.');
    const request=JSON.parse(String(row.request_json));
    if((request.control&&request.control!=='compact')||request.control&&request.fork_from||request.fork_from&&record.native_session_id)
      fail('SCOPE_DENIED','Durable turn context is invalid.');
    if(!durableNodeRuntimeMatches(this.nodes,record.node_id,record.node_runtime_hash))
      fail('NODE_CONFIG_CHANGED','Durable runtime node changed.');
    const remoteRoot=this.nodes.config(record.node_id).remote_root;
    if(!record.runtime_directory.startsWith(remoteRoot+'/')||record.runtime_directory.split('/').includes('..'))
      fail('SCOPE_DENIED','Durable runtime directory changed.');
    const parent=request.resume_from?this.db.prepare('SELECT id,native_session_id,status,project_id,provider,node_id,node_runtime_hash FROM agent_sessions WHERE id=?').get(request.resume_from):undefined;
    if(request.control==='compact'){
      if(typeof request.resume_from!=='string'||!parent?.native_session_id||
         parent.project_id!==row.project_id||parent.provider!==row.provider||parent.node_id!==row.node_id||
         (parent.node_runtime_hash!==row.node_runtime_hash&&!durableNodeRuntimeMatches(this.nodes,String(parent.node_id),typeof parent.node_runtime_hash==='string'?parent.node_runtime_hash:null))||
         !['succeeded','failed','cancelled'].includes(String(parent.status))||
         record.native_session_id!==String(parent.native_session_id))
        fail('SCOPE_DENIED','Durable turn context is invalid.');
    }
    if(record.native_session_id&&parent?.native_session_id&&record.native_session_id!==parent.native_session_id)
      fail('SCOPE_DENIED','Durable runtime native context changed.');
    let owner:Record<string,unknown>|null=null;
    if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_turns'").get()){
      const turn=this.db.prepare('SELECT * FROM conversation_turns WHERE id=?').get(record.session_id);
      if(turn){
        const conversation=this.db.prepare('SELECT * FROM conversations WHERE id=?').get(record.conversation_id);
        const profile=row.agent_profile_json?JSON.parse(String(row.agent_profile_json)):null;
        if(turn.conversation_id!==record.conversation_id||turn.grant_id!==row.grant_id||!conversation||
           conversation.deleted_at||conversation.archived_at||conversation.project_id!==row.project_id||
           profile&&conversation.agent_profile_id!==profile.profile_id)
          fail('SCOPE_DENIED','Durable conversation owner changed.');
        const isCcCompactTurn = turn.kind === 'compact' && turn.compact_mode === 'crossnode_cc';
        if((isCcCompactTurn && request.control !== undefined) ||
           (request.control==='compact')!==(turn.kind==='compact' && !isCcCompactTurn)||(request.control==='compact'&&!!turn.context_reset))
          fail('SCOPE_DENIED','Durable turn context is invalid.');
        const hasBranches=this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_branch_heads'").get();
        const branch=hasBranches?this.db.prepare('SELECT b.id,b.path_json FROM conversation_branch_heads h JOIN conversation_branches b ON b.id=h.branch_id AND b.conversation_id=h.conversation_id WHERE h.conversation_id=?').get(record.conversation_id):undefined;
        const ids:string[]=branch?JSON.parse(String(branch.path_json)):this.db.prepare('SELECT id FROM conversation_turns WHERE conversation_id=? ORDER BY sequence').all(record.conversation_id).map(item=>String(item.id));
        if(ids.at(-1)!==record.session_id)fail('VERSION_CONFLICT','A newer turn or different branch owns this runtime.');
        const convCheckoutId = conversation.checkout_id ? String(conversation.checkout_id) : PRIMARY_CHECKOUT_ID;
        const convCheckoutGen = Number(conversation.checkout_generation ?? 1);
        const turnCheckoutId = turn.checkout_id ? String(turn.checkout_id) : PRIMARY_CHECKOUT_ID;
        const turnCheckoutGen = Number(turn.checkout_generation ?? 1);
        if (convCheckoutId !== turnCheckoutId || convCheckoutGen !== turnCheckoutGen) {
          fail('VERSION_CONFLICT', 'Durable conversation checkout binding changed.');
        }
        owner={
          conversation_id:conversation.id,
          agent_profile_id:conversation.agent_profile_id,
          branch_id:branch?.id??null,
          turn_context:turn.context_json,
          context_reset:turn.context_reset,
          ...(request.control?{control:request.control}:{}),
          ...(convCheckoutId !== PRIMARY_CHECKOUT_ID || convCheckoutGen > 1
            ? { checkout_id: convCheckoutId, checkout_generation: convCheckoutGen }
            : {}),
        };
      }
    }
    return {row,binding:canonical({project_id:row.project_id,node_id:row.node_id,node_runtime_hash:row.node_runtime_hash,
      grant_id:row.grant_id,request_hash:row.request_hash,runtime_directory:row.runtime_directory,
      profile_hash:hash(String(row.agent_profile_json)),parent_native_session_id:parent?.native_session_id??null,owner})};
  }
  private assertDurableBinding(record: SessionDurableTurn, saved: unknown, current: string): void {
    if (saved === current) return;
    // Old Hosts registered unbranched turns with a null owner branch. Only the
    // exact deterministic original path may acquire a concrete identity later.
    // Every other owner, grant, request, context and node field stays immutable.
    const before = JSON.parse(String(saved)), after = JSON.parse(current);
    if (!before?.owner || before.owner.branch_id !== null || typeof after?.owner?.branch_id !== 'string' ||
        canonical({...before,owner:{...before.owner,branch_id:after.owner.branch_id}}) !== current ||
        !isOriginalBranchMaterialization(this.db,record.conversation_id,after.owner.branch_id,record.session_id))
      fail('VERSION_CONFLICT','Durable turn owner changed.');
  }
  registerDurableTurn(input:unknown,cursorInput:SessionDurableCursor):SessionDurableCursor {
    const record=durableTurnSchema.parse(input),cursor=durableCursorSchema.parse(cursorInput);
    this.db.exec('SAVEPOINT durable_binding');
    try {
      const facts=this.durableBinding(record),existing=this.db.prepare('SELECT * FROM session_durable_turns WHERE session_id=?').get(record.session_id);
      if(existing){
        if(existing.record_json!==canonical(record))
          fail('VERSION_CONFLICT','Durable turn identity is immutable.');
        this.assertDurableBinding(record,existing.binding_json,facts.binding);
        if(existing.binding_json!==facts.binding)
          this.db.prepare('UPDATE session_durable_turns SET binding_json=? WHERE session_id=?').run(facts.binding,record.session_id);
        this.db.exec('RELEASE durable_binding');
        return {seq:Number(existing.cursor_seq),offset:Number(existing.cursor_offset)};
      }
      if(!['accepted','preparing','running'].includes(String(facts.row.status)))fail('SESSION_NOT_RECOVERABLE','Durable turn is no longer active.');
      this.db.prepare('INSERT INTO session_durable_turns(session_id,node_id,record_json,binding_json,cursor_seq,cursor_offset,updated_at) VALUES(?,?,?,?,?,?,?)')
        .run(record.session_id,record.node_id,canonical(record),facts.binding,cursor.seq,cursor.offset,new Date().toISOString());
      this.db.exec('RELEASE durable_binding');
      return cursor;
    } catch(error) { this.db.exec('ROLLBACK TO durable_binding');this.db.exec('RELEASE durable_binding');throw error; }
  }
  durableCursor(sessionId:string):SessionDurableCursor {
    const row=this.db.prepare('SELECT cursor_seq,cursor_offset FROM session_durable_turns WHERE session_id=?').get(sessionId);
    if(!row)fail('NOT_FOUND','Durable turn was not registered.');
    return {seq:Number(row.cursor_seq),offset:Number(row.cursor_offset)};
  }
  pendingDurableTurns(nodeId?:string):SessionDurableTurn[]{
    const rows=nodeId?this.db.prepare("SELECT record_json FROM session_durable_turns WHERE state IN ('pending','cancel_requested') AND node_id=? ORDER BY updated_at").all(nodeId)
      :this.db.prepare("SELECT record_json FROM session_durable_turns WHERE state IN ('pending','cancel_requested') ORDER BY updated_at").all();
    return rows.map(row=>durableTurnSchema.parse(JSON.parse(String(row.record_json))));
  }

  /** An ended turn can still own a resident cloud CLI after a Host restart.
   * Select the latest owner of the directory, never an older settled turn
   * behind a live/uncertain owner. Retirement restores no execution authority. */
  async prepareHistoryDirectory(conversationId:string,projectId:string,nodeId:string,sessionId:string) {
    const last = this.db.prepare(`SELECT s.runtime_directory FROM agent_sessions s JOIN conversation_turns t ON t.id=s.id
      WHERE t.conversation_id=? AND s.id=? AND s.project_id=? AND s.node_id=?`).get(conversationId,sessionId,projectId,nodeId);
    if (typeof last?.runtime_directory !== 'string') return false;
    const owner = this.retainedDurableRuntime(conversationId,nodeId,last.runtime_directory);
    if (!owner) return true;
    return this.conversationRuntimes.inspectHistoryOwner(owner,()=>this.markOwnedDurableRuntimeStopped(owner.record));
  }

  /** Select only the successful, visible Codex head. Never speculate across a
   * fork, maintenance turn, goal, checkout change or hidden later edit. The
   * regular send path resolves its own boundary independently. */
  codexStandbyTarget(conversationId:string,projectId:string,profile:AgentRuntimeSnapshot,source:string) {
    if (profile.provider!=='codex' || profile.runtime.swarm || this.live.has(source)) return;
    const row=this.db.prepare(`SELECT s.native_session_id,s.runtime_directory,s.node_runtime_hash,
      s.agent_profile_json,t.sequence FROM conversation_turns t JOIN agent_sessions s ON t.id=s.id
      JOIN conversations c ON t.conversation_id=c.id
      WHERE t.id=? AND t.conversation_id=? AND t.kind='message' AND s.project_id=? AND c.project_id=s.project_id
      AND s.status='succeeded' AND s.provider='codex' AND s.node_id=? AND c.agent_profile_id=?
      AND c.deleted_at IS NULL AND c.archived_at IS NULL AND c.sidecar_of IS NULL
      AND COALESCE(c.checkout_id,'primary')=COALESCE(t.checkout_id,'primary')
      AND COALESCE(c.checkout_generation,1)=COALESCE(t.checkout_generation,1)
      AND json_extract(s.request_json,'$.native_goal') IS NULL AND json_extract(s.request_json,'$.control') IS NULL
      AND NOT EXISTS(SELECT 1 FROM conversation_goals g WHERE g.conversation_id=c.id AND g.status='active')
      AND NOT EXISTS(SELECT 1 FROM conversation_turns newer JOIN agent_sessions a ON newer.id=a.id
        WHERE newer.conversation_id=c.id AND newer.sequence>t.sequence AND a.native_session_id=s.native_session_id)
      AND NOT EXISTS(SELECT 1 FROM session_durable_turns d WHERE d.session_id=s.id AND d.state<>'retired')`)
      .get(source,conversationId,projectId,profile.node_id,profile.profile_id);
    if (!row || !row.agent_profile_json || typeof row.native_session_id!=='string' ||
        !/^[A-Za-z0-9_-]{1,200}$/.test(row.native_session_id) || typeof row.runtime_directory!=='string' ||
        (row.node_runtime_hash??null)!==profile.node_runtime_hash) return;
    if (profile.node_id!=='local') {
      const saved=this.db.prepare("SELECT record_json,binding_json FROM session_durable_turns WHERE session_id=? AND state='retired'").get(source);
      if(!saved)return;
      const record=durableTurnSchema.parse(JSON.parse(String(saved.record_json)));
      if(record.conversation_id!==conversationId || record.session_id!==source || record.runtime_directory!==row.runtime_directory)return;
      this.assertDurableBinding(record,saved.binding_json,this.durableBinding(record).binding);
      if(this.retainedDurableRuntime(conversationId,profile.node_id,record.runtime_directory))return;
    }
    const prior=JSON.parse(String(row.agent_profile_json));
    if(prior.profile_id!==profile.profile_id || prior.profile_revision!==profile.profile_revision ||
       prior.runtime_hash!==profile.runtime_hash) return;
    return {source,native:row.native_session_id,directory:row.runtime_directory};
  }

  /** Only an exact, retired head may be reused for speculative Claude startup.
   * The native cwd is also the runtime directory and cannot be substituted. */
  claudeHistoryTarget(conversationId:string,projectId:string,profile:AgentRuntimeSnapshot,sessionId:string) {
    if (profile.provider!=='claude' || profile.node_id==='local') return;
    const saved=this.db.prepare("SELECT record_json,binding_json FROM session_durable_turns WHERE session_id=? AND state='retired'").get(sessionId);
    if (!saved) return;
    const record=durableTurnSchema.parse(JSON.parse(String(saved.record_json)));
    if (record.session_id!==sessionId || record.conversation_id!==conversationId ||
        record.project_id!==projectId || record.node_id!==profile.node_id) return;
    const {row,binding}=this.durableBinding(record);
    this.assertDurableBinding(record,saved.binding_json,binding);
    const previous=JSON.parse(String(row.agent_profile_json));
    const request=JSON.parse(String(row.request_json));
    if (row.status!=='succeeded' || row.provider!=='claude' || previous?.profile_id!==profile.profile_id ||
        !previous?.runtime_hash || previous.runtime_hash!==profile.runtime_hash || request.control || request.fork_from ||
        request.materialized_fork || request.native_goal || typeof row.native_session_id!=='string' ||
        !row.native_session_id || row.native_session_id.length>200 || previous.runtime?.swarm ||
        this.retainedDurableRuntime(conversationId,profile.node_id,record.runtime_directory) ||
        [...this.live.values()].some(s=>s.runtimeDirectory===record.runtime_directory)) return;
    return {source:sessionId,native:row.native_session_id,directory:record.runtime_directory};
  }

  retainedDurableRuntime(conversationId:string,nodeId:string,directory:string):RetainedDurableRuntime|undefined {
    const stored=this.db.prepare(`SELECT d.*,s.project_id,s.provider,s.status AS session_status,s.node_runtime_hash,s.native_session_id,
      s.runtime_directory,s.agent_profile_json FROM session_durable_turns d
      JOIN agent_sessions s ON s.id=d.session_id WHERE s.node_id=? AND s.runtime_directory=?
      ORDER BY s.created_at DESC,d.rowid DESC LIMIT 1`).get(nodeId,directory);
    if(!stored)return;
    const record=durableTurnSchema.parse(JSON.parse(String(stored.record_json)));
    if(record.conversation_id!==conversationId||record.node_id!==nodeId||record.runtime_directory!==directory||record.project_id!==stored.project_id)
      fail('SCOPE_DENIED','The saved runtime belongs to another conversation or project.');
    const config=this.nodes.config(nodeId);
    if(record.node_runtime_hash!==stored.node_runtime_hash||!durableNodeRuntimeMatches(this.nodes,nodeId,record.node_runtime_hash,config))
      fail('NODE_CONFIG_CHANGED','The saved runtime node identity changed.');
    if(!directory.startsWith(config.remote_root+'/')||directory.split('/').includes('..'))
      fail('SCOPE_DENIED','The saved runtime directory changed.');
    if(stored.state==='retired')return;
    if(stored.state!=='settled'||!['succeeded','failed','cancelled'].includes(String(stored.session_status)))
      fail('RUNTIME_RECOVERY_PENDING','原云端任务尚未确认结束，正在保留原上下文。请等待同步后续聊。');
    const snapshot=stored.agent_profile_json?JSON.parse(String(stored.agent_profile_json)):null;
    if(snapshot?.provider&&snapshot.provider!==stored.provider)
      fail('SCOPE_DENIED','The saved runtime provider changed.');
    if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_turns'").get()){
      const turn=this.db.prepare('SELECT conversation_id FROM conversation_turns WHERE id=?').get(record.session_id);
      const conversation=this.db.prepare('SELECT project_id FROM conversations WHERE id=?').get(conversationId);
      const swarmTurn=
        !turn&&this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='swarm_member_sessions'").get()
          ? this.db.prepare(
              `SELECT sms.conversation_id, sw.project_id
               FROM swarm_member_sessions sms
               JOIN swarms sw ON sw.id = sms.swarm_id
               WHERE sms.session_id = ?`,
            ).get(record.session_id)
          : undefined;
      const ownerMatches=
        (!!turn&&turn.conversation_id===conversationId&&!!conversation&&conversation.project_id===record.project_id)||
        (!!swarmTurn&&swarmTurn.conversation_id===conversationId&&swarmTurn.project_id===record.project_id);
      if(!ownerMatches)
        fail('SCOPE_DENIED','The saved runtime conversation owner changed.');
    }
    return {record,cursor:{seq:Number(stored.cursor_seq),offset:Number(stored.cursor_offset)},provider:String(stored.provider),
      ...(typeof stored.native_session_id==='string'?{nativeSessionId:stored.native_session_id}:{})};
  }

  markDurableRuntimeRetired(input:unknown):void {
    const record=durableTurnSchema.parse(input);
    const candidate=this.retainedDurableRuntime(record.conversation_id,record.node_id,record.runtime_directory);
    if(!candidate)return;
    if(canonical(candidate.record)!==canonical(record))fail('VERSION_CONFLICT','The saved runtime owner changed during retirement.');
    this.db.prepare("UPDATE session_durable_turns SET state='retired',updated_at=? WHERE session_id=? AND state='settled'")
      .run(new Date().toISOString(),record.session_id);
  }
  /** Called only after an owned durable transport proves process termination.
   * Late shutdown receipts cannot settle an active or replacement owner. */
  markOwnedDurableRuntimeStopped(input:unknown):boolean {
    const record=durableTurnSchema.parse(input);
    const latest=this.db.prepare(`SELECT d.record_json,d.state,s.status,s.project_id,s.node_runtime_hash
      FROM session_durable_turns d JOIN agent_sessions s ON s.id=d.session_id
      WHERE s.node_id=? AND s.runtime_directory=? ORDER BY s.created_at DESC,d.rowid DESC LIMIT 1`)
      .get(record.node_id,record.runtime_directory);
    if(!latest||latest.state!=='settled'||!['succeeded','failed','cancelled'].includes(String(latest.status))||
       latest.project_id!==record.project_id||latest.node_runtime_hash!==record.node_runtime_hash||
       canonical(JSON.parse(String(latest.record_json)))!==canonical(record))return false;
    // Keep the existing project, conversation and node binding checks before
    // touching the persistent marker. This grants no execution authority.
    const candidate=this.retainedDurableRuntime(record.conversation_id,record.node_id,record.runtime_directory);
    if(!candidate||canonical(candidate.record)!==canonical(record))return false;
    return this.db.prepare("UPDATE session_durable_turns SET state='retired',updated_at=? WHERE session_id=? AND state='settled'")
      .run(new Date().toISOString(),record.session_id).changes>0;
  }
  durableCancellationPending(sessionId:string):boolean {
    return !!this.db.prepare("SELECT 1 FROM session_durable_turns WHERE session_id=? AND state='cancel_requested'").get(sessionId);
  }
  hasPendingDurableTurn(sessionId:string):boolean {
    return !!this.db.prepare("SELECT 1 FROM session_durable_turns WHERE session_id=? AND state IN ('pending','cancel_requested')").get(sessionId);
  }
  durableTurnDetachedByRestart(sessionId:string):boolean {
    return !!this.db.prepare("SELECT 1 FROM session_durable_turns WHERE session_id=? AND state IN ('pending','cancel_requested') AND detached_by_restart=1").get(sessionId);
  }
  /** Lists stale `settled` durable runtimes on a remote node (one latest record per directory)
   * that are safe candidates for background idle retirement after restarts or idle periods. */
  staleSettledDurableRuntimes(
    nodeId: string,
    options: {
      keepRecentMain?: number;
      mainMinAgeMs?: number;
      sidecarMinAgeMs?: number;
      isSidecar?: (conversationId: string) => boolean;
      limit?: number;
      nowMs?: number;
    } = {},
  ): RetainedDurableRuntime[] {
    if (nodeId === 'local') return [];
    const keepRecentMain = Math.max(0, options.keepRecentMain ?? 2);
    const mainMinAgeMs = Math.max(0, options.mainMinAgeMs ?? 15 * 60 * 1000);
    const sidecarMinAgeMs = Math.max(0, options.sidecarMinAgeMs ?? 3 * 60 * 1000);
    const limit = Math.max(1, options.limit ?? 12);
    const nowMs = options.nowMs ?? Date.now();
    const rows = this.db
      .prepare(
        `SELECT s.runtime_directory, d.session_id, d.state, d.updated_at, d.record_json, s.status AS session_status
         FROM session_durable_turns d
         JOIN agent_sessions s ON s.id = d.session_id
         WHERE s.node_id = ? AND s.runtime_directory IS NOT NULL
         ORDER BY s.created_at DESC, d.rowid DESC`,
      )
      .all(nodeId);
    const seenDirs = new Set<string>();
    const mainFresh: Array<{ candidate: RetainedDurableRuntime; updatedMs: number }> = [];
    const stale: RetainedDurableRuntime[] = [];
    for (const row of rows) {
      const dir = String(row.runtime_directory);
      if (seenDirs.has(dir)) continue;
      seenDirs.add(dir);
      if (String(row.state) !== 'settled') continue;
      if (!['succeeded', 'failed', 'cancelled'].includes(String(row.session_status))) continue;
      const sessionId = String(row.session_id);
      if (this.live.has(sessionId) || this.recoveredSlots.has(sessionId)) continue;
      let record: SessionDurableTurn;
      try {
        record = durableTurnSchema.parse(JSON.parse(String(row.record_json)));
      } catch {
        continue;
      }
      let candidate: RetainedDurableRuntime | undefined;
      try {
        candidate = this.retainedDurableRuntime(record.conversation_id, nodeId, dir);
      } catch {
        continue;
      }
      if (!candidate) continue;
      const updatedMs = Date.parse(String(row.updated_at)) || 0;
      const ageMs = Math.max(0, nowMs - updatedMs);
      const isSidecar = options.isSidecar?.(record.conversation_id) === true;
      if (isSidecar) {
        if (ageMs >= sidecarMinAgeMs) stale.push(candidate);
      } else if (ageMs >= mainMinAgeMs) {
        stale.push(candidate);
      } else {
        mainFresh.push({ candidate, updatedMs });
      }
    }
    if (mainFresh.length > keepRecentMain) {
      mainFresh.sort((a, b) => b.updatedMs - a.updatedMs);
      for (const extra of mainFresh.slice(keepRecentMain)) stale.push(extra.candidate);
    }
    return stale.slice(0, limit);
  }
  commitDurableFrame(sessionId:string,cursorInput:SessionDurableCursor,apply:()=>void):boolean {
    const cursor=durableCursorSchema.parse(cursorInput);
    if(this.durableNotifications)fail('BUSY','Durable journal commit is already active.');
    let transaction=false;const notifications:Array<{id:string;kind:string;payload:unknown}>=[];
    try{
      this.db.exec('SAVEPOINT durable_frame');transaction=true;
      const stored=this.db.prepare('SELECT * FROM session_durable_turns WHERE session_id=?').get(sessionId);
      if(!stored)fail('NOT_FOUND','Durable turn was not registered.');
      if(cursor.seq<=Number(stored.cursor_seq)){
        if(cursor.seq===Number(stored.cursor_seq)&&cursor.offset!==Number(stored.cursor_offset))fail('RUNTIME_PROTOCOL_ERROR','Durable journal offset changed.');
        this.db.exec('RELEASE durable_frame');transaction=false;return false;
      }
      if(cursor.seq!==Number(stored.cursor_seq)+1||cursor.offset<=Number(stored.cursor_offset))
        fail('RUNTIME_JOURNAL_GAP','Durable runtime output is not contiguous.');
      const record=durableTurnSchema.parse(JSON.parse(String(stored.record_json))),facts=this.durableBinding(record);
      this.assertDurableBinding(record,stored.binding_json,facts.binding);
      this.durableNotifications=notifications;
      apply();
      this.db.prepare('UPDATE session_durable_turns SET binding_json=?,cursor_seq=?,cursor_offset=?,updated_at=? WHERE session_id=?')
        .run(facts.binding,cursor.seq,cursor.offset,new Date().toISOString(),sessionId);
      this.db.exec('RELEASE durable_frame');transaction=false;
    }catch(error){if(transaction){this.db.exec('ROLLBACK TO durable_frame');this.db.exec('RELEASE durable_frame');}throw error;}
    finally{this.durableNotifications=undefined;}
    for(const notice of notifications)for(const listener of this.eventListeners.get(notice.id)??[])try{listener();}catch{/* Durable data and projections are already committed. */}
    return true;
  }
  private durableConnectionActivity(sessionId: string): ActivityHint | undefined {
    const connection = this.durableConnections.get(sessionId);
    if (connection?.connected === false) return activityHint('recovering_runtime', 'lifecycle');
    if (connection?.synchronized === false) return activityHint('syncing_runtime', 'lifecycle');
  }
  private persistedActivity(sessionId: string): SessionActivity | undefined {
    const row = this.db.prepare("SELECT payload_json,created_at FROM session_events WHERE session_id=? AND kind='session.activity' ORDER BY seq DESC LIMIT 1").get(sessionId);
    if (!row) return;
    const raw = JSON.parse(String(row.payload_json)), hint = recordedSessionActivity(raw);
    if (hint) return {...hint, updated_at: String(row.created_at)};
  }
  private restoredDurableActivity(sessionId: string): NativeActivityState {
    const cached = this.recoveredActivities.get(sessionId);
    if (cached) return cached;
    const saved = this.db.prepare(`SELECT seq,payload_json FROM session_events WHERE session_id=? AND kind='session.activity'
      AND json_extract(payload_json,'$.phase') NOT IN ('recovering_runtime','syncing_runtime','transferring_images') ORDER BY seq DESC LIMIT 1`).get(sessionId);
    let native = saved ? recordedSessionActivity(JSON.parse(String(saved.payload_json))) : undefined;
    const provider = String(this.db.prepare('SELECT provider FROM agent_sessions WHERE id=?').get(sessionId)?.provider ?? '');
    // A Host can restart while replay is projected behind a connection label.
    // Recover the latest underlying fact from already committed source events,
    // rather than replaying the user prompt or resetting the native context.
    for (const row of this.db.prepare(`SELECT payload_json FROM session_events WHERE session_id=? AND seq>?
      AND json_extract(payload_json,'$.native') IS NOT NULL ORDER BY seq DESC`).iterate(sessionId, Number(saved?.seq ?? 0))) {
      const value = JSON.parse(String(row.payload_json)), source = value.native;
      if (source?.method === 'crossnode/imageTransferProgress') continue;
      const hint = nativeSessionActivity(provider, String(value.kind ?? ''), source);
      if (hint && !['recovering_runtime','syncing_runtime'].includes(hint.phase)) {
        native = advanceNativeActivity({native: native ?? activityHint('waiting_model')}, hint, source?.method).native;
        break;
      }
    }
    const imageRow = this.db.prepare(`SELECT payload_json FROM session_events WHERE session_id=?
      AND json_extract(payload_json,'$.native.method')='crossnode/imageTransferProgress' ORDER BY seq DESC LIMIT 1`).get(sessionId);
    let current: NativeActivityState = {native: native ?? activityHint('waiting_model')};
    if (imageRow) {
      const source = JSON.parse(String(imageRow.payload_json)).native, hint = nativeSessionActivity(provider, '', source);
      if (hint) current = advanceNativeActivity(current, hint, source.method);
    }
    return current;
  }
  durableConnection(sessionId:string,connected:boolean,synchronized?:boolean){
    const stored=this.db.prepare("SELECT 1 FROM session_durable_turns WHERE session_id=? AND state='pending'").get(sessionId);
    if(!stored)return;
    const state=this.live.get(sessionId);
    const previous = this.durableConnections.get(sessionId);
    this.durableConnections.set(sessionId, {connected, ...(connected && synchronized !== undefined ? {synchronized} : {})});
    if(state)this.refreshActivity(sessionId,state);
    else {
      const current = this.restoredDurableActivity(sessionId);
      this.recoveredActivities.set(sessionId, current);
      const hint = this.durableConnectionActivity(sessionId) ?? current.image ?? current.native;
      const last = this.persistedActivity(sessionId);
      if (!last || !sameActivity(last, hint)) this.event(sessionId,'session.activity',{...hint,updated_at:new Date().toISOString()});
    }
    if(previous?.connected!==connected)this.event(sessionId,connected?'session.runtime_reconnected':'session.runtime_disconnected',{
      original_context_preserved:true,replay_previous_prompt:false,tool_authorization_restored:false,
    });
    try {
      this.onDurableConnectionChanged?.(sessionId, connected);
    } catch {
      /* Observers must not break durable connection tracking. */
    }
  }
  /** Use saved native evidence for the same failed input in live and replay
   * paths. Adding a reason here does not decide status or authorize any action. */
  private normalizeOwnedClaudeEvent(sessionId: string, native: Record<string, any>) {
    const retiredFailure=native.method==='crossnode/nativeResult'&&native.params?.provider==='claude'&&native.params.status==='failed';
    const errors = retiredFailure || (native.type === 'result' && native.is_error === true)
      ? this.db.prepare(`SELECT payload_json FROM session_events WHERE session_id=? AND kind='native.event'
          AND (
            (json_extract(payload_json,'$.native.type')='assistant'
             AND json_extract(payload_json,'$.native.error') IS NOT NULL
             AND COALESCE(json_extract(payload_json,'$.native.is_api_error_message'),1)<>0)
            OR json_extract(payload_json,'$.native.type')='rate_limit_event'
            OR (json_extract(payload_json,'$.native.type')='system'
                AND json_extract(payload_json,'$.native.subtype')='api_retry')
          ) ORDER BY seq DESC LIMIT 64`)
        .all(sessionId).map(row=>JSON.parse(String(row.payload_json)).native)
      : [];
    if (retiredFailure) {
      const context=this.db.prepare('SELECT native_session_id FROM agent_sessions WHERE id=?').get(sessionId)?.native_session_id;
      const error=claudeNativeInputError(context,native.params.user_message_uuids,errors);
      return {...normalizeClaudeEvent(native),...(error?{error}:{})};
    }
    return normalizeClaudeEvent(native, errors);
  }

  private savedClaudeFailureReason(sessionId: string): {code:string;message:string} | undefined {
    const terminal=this.db.prepare(`SELECT payload_json FROM session_events WHERE session_id=? AND (
      (kind='turn.finished' AND json_extract(payload_json,'$.native.type')='result' AND json_extract(payload_json,'$.native.is_error')=1)
      OR (kind='native.event' AND json_extract(payload_json,'$.native.method')='crossnode/nativeResult'
        AND json_extract(payload_json,'$.native.params.status')='failed')) ORDER BY seq DESC LIMIT 1`).get(sessionId);
    const native=terminal?JSON.parse(String(terminal.payload_json)).native:null;
    if (!native) return;
    return this.normalizeOwnedClaudeEvent(sessionId,native).error;
  }

  /** Older rows keep their original status and audit error. Read the native
   * failed terminal only when the caller needs a missing presentation reason. */
  claudeFailureReason(sessionId: string): {code:string;message:string} | undefined {
    const row=this.db.prepare('SELECT provider,status FROM agent_sessions WHERE id=?').get(sessionId);
    if (row?.provider!=='claude' || row.status!=='failed') return;
    return this.savedClaudeFailureReason(sessionId);
  }

  /** Presentation-only repair of older Codex errors; never changes execution
   * status, prompts, grants or the original native event. */
  codexFailureReason(sessionId:string):{code:string;message:string}|undefined {
    const row=this.db.prepare('SELECT provider,status,native_session_id FROM agent_sessions WHERE id=?').get(sessionId);
    if(row?.provider!=='codex'||!['failed','cancelled'].includes(String(row.status))||!row.native_session_id)return;
    const saved=this.db.prepare(`SELECT payload_json FROM session_events WHERE session_id=?
      AND json_extract(payload_json,'$.native.method')='turn/completed'
      AND json_extract(payload_json,'$.native.params.threadId')=? ORDER BY seq DESC LIMIT 1`).get(sessionId,String(row.native_session_id));
    const native=saved?JSON.parse(String(saved.payload_json)).native:null;
    if(!['failed','interrupted'].includes(native?.params?.turn?.status))return;
    const normalized=normalizeCodexEvent(native);
    return 'error' in normalized?normalized.error:undefined;
  }

  private savedRuntimeFailureReason(sessionId: string, provider: SessionInput['provider']): {code:string;message:string} | undefined {
    const saved = this.db.prepare(`SELECT payload_json FROM session_events WHERE session_id=?
      AND json_extract(payload_json,'$.native.type')='crossnode.error' ORDER BY seq DESC LIMIT 1`).get(sessionId);
    const native = saved ? JSON.parse(String(saved.payload_json)).native : null;
    if (!native || typeof native !== 'object') return;
    if (native.diagnostic_version === 1 && ['PERSISTENT_RUNTIME_FAILED', 'DSH_SESSION_FAILED', 'CODEX_SESSION_FAILED'].includes(String(native.code))) {
      const diagnostic = runtimeFailure(
        { code: native.underlying_code, reason: native.reason, stage: native.fork_stage,
          sdk_method: native.sdk_method, rpc_code: native.rpc_code,
          exit_code: native.exit_code, exit_signal: native.exit_signal,
          prompt_receipt_confirmed: native.prompt_receipt_confirmed },
        { code: native.code as 'PERSISTENT_RUNTIME_FAILED' | 'DSH_SESSION_FAILED' | 'CODEX_SESSION_FAILED',
          provider, phase: runtimeFailurePhase('preparing_agent', { method: 'crossnode/runtimeProgress', params: { phase: native.phase } }) },
      );
      return { code: diagnostic.underlying_code ?? diagnostic.code, message: diagnostic.message };
    }
    if (['RUNTIME_COMMAND_UNREADABLE', 'INVALID_RUNTIME_COMMAND'].includes(String(native.code))) {
      return {
        code: String(native.code),
        message: native.code === 'RUNTIME_COMMAND_UNREADABLE'
          ? 'The execution user could not read the runtime command. No model request was submitted.'
          : 'The runtime rejected the command before submitting a model request.',
      };
    }
  }

  private recordLateNativeTitle(sessionId: string, payload: { title: string; native_session_id: string; native_title_source?: 'provider' }): void {
    const row = this.db.prepare('SELECT provider,native_session_id FROM agent_sessions WHERE id=?').get(sessionId);
    if (!row || (row.provider !== 'antigravity' && row.provider !== 'codex' && row.provider !== 'minimax' && row.provider !== 'zcode' && row.provider !== 'grok') || !row.native_session_id || row.native_session_id !== payload.native_session_id) return;
    const event = nativeTitleEvent(payload.title, payload.native_session_id, payload.native_title_source ?? 'provider');
    if (!event) return;
    this.event(sessionId, 'title', event);
  }

  /** A native goal is one Host-owned execution containing multiple Codex
   * turns. Only the final owned goal receipt may finish its Host interval. */
  private codexSessionEvent(request:Pick<SessionInput,'native_goal'|'native_goal_id'>,native:Record<string,any>) {
    const normalized=normalizeCodexEvent(native);
    if(!request.native_goal)return normalized;
    if(native.method==='turn/completed')return {...normalized,kind:'native.goal.turn.finished',codex_goal_id:request.native_goal_id};
    if(native.method==='crossnode/nativeGoalState'){
      const parsed=codexNativeGoalStateSchema.safeParse(native.params);
      if(!parsed.success||parsed.data.goal_id!==request.native_goal_id)
        fail('NATIVE_SESSION_MISMATCH','The native goal state belongs to another owner request.');
      return {kind:'native.event',native_type:native.method,native_session_id:parsed.data.native_session_id,codex_goal_id:parsed.data.goal_id};
    }
    if(native.method==='crossnode/nativeGoalResult'){
      const parsed=codexNativeGoalResultSchema.safeParse(native.params);
      if(!parsed.success||parsed.data.goal_id!==request.native_goal_id)
        fail('NATIVE_SESSION_MISMATCH','The native goal result belongs to another owner request.');
      return {kind:'turn.finished',status:parsed.data.status,native_session_id:parsed.data.native_session_id,
        codex_goal_id:parsed.data.goal_id,...(parsed.data.error?{error:parsed.data.error}:{})};
    }
    return {...normalized,codex_goal_id:request.native_goal_id};
  }

  private async snapshotSessionReplyImages(
    sessionId: string,
    host: Pick<Host, 'config'>,
    root: string,
  ): Promise<void> {
    try {
      const output = new AssistantOutputStore(this.db).read(sessionId, 'running', '', false);
      const texts = output.messages.map((m) => m.text).filter(Boolean);
      if (!texts.length) return;
      const snapshots = await snapshotReplyImages({
        host,
        root,
        artifacts: new Artifacts(this.db),
        texts,
      });
      if (snapshots.length > 0) {
        this.event(sessionId, 'reply_images.snapshotted', { snapshots });
      }
    } catch {
      // Best-effort snapshot must never break session completion.
    }
  }

  prepareDurableImages(recordInput:unknown,host:Pick<Host,'config'>,signal:AbortSignal):void {
    const record=durableTurnSchema.parse(recordInput),identity=canonical(record);
    signal.throwIfAborted();
    if(host.config.workspace.id!==record.project_id)fail('SCOPE_DENIED','The image recovery Host belongs to another project.');
    const saved=this.db.prepare('SELECT record_json,binding_json FROM session_durable_turns WHERE session_id=?').get(record.session_id);
    if(saved?.record_json!==identity)fail('VERSION_CONFLICT','The image recovery owner changed.');
    this.assertDurableBinding(record,saved.binding_json,this.durableBinding(record).binding);
    const previous=this.recoveredImages.get(record.session_id);
    if(previous&&previous.record===identity&&!previous.signal.aborted)return;
    const images=new Map<string,AssistantOutputImage>();
    for(const row of this.db.prepare("SELECT payload_json FROM session_events WHERE session_id=? AND kind='image.updated' ORDER BY seq").all(record.session_id)){
      const image=JSON.parse(String(row.payload_json)).image;if(image?.id)images.set(image.id,image);
    }
    const owned={record:identity,host,root:host.config.workspace.root,signal,receiver:undefined as unknown as SessionImageOutputs};
    owned.receiver=new SessionImageOutputs({host,artifacts:new Artifacts(this.db),nodes:this.nodes,nodeId:record.node_id,
      directory:record.runtime_directory,signal,initialImages:[...images.values()],preserveOnAbort:true,retryTransportErrors:true,publish:image=>{
        signal.throwIfAborted();
        if(this.recoveredImages.get(record.session_id)!==owned)fail('CANCELLED','The image recovery observer changed.');
        this.event(record.session_id,'image.updated',{image});
      }});
    this.recoveredImages.set(record.session_id,owned);
    // Source events are the durable inbox. A crash after cursor commit but
    // before the asynchronous transfer cannot silently lose the image.
    for(const row of this.db.prepare("SELECT payload_json FROM session_events WHERE session_id=? AND json_extract(payload_json,'$.native.method')='crossnode/imageOutput' ORDER BY seq").all(record.session_id))
      owned.receiver.accept(JSON.parse(String(row.payload_json)).native.params);
  }
  async finishDurableImages(recordInput:unknown,status:'completed'|'failed'|'cancelled'|'unknown'):Promise<void> {
    const record=durableTurnSchema.parse(recordInput),owned=this.recoveredImages.get(record.session_id);
    if(!owned)return;
    if(owned.record!==canonical(record))fail('VERSION_CONFLICT','The image recovery owner changed.');
    try{
      await owned.receiver.finish(status);
      owned.signal.throwIfAborted();
      await this.snapshotSessionReplyImages(record.session_id,owned.host,owned.root);
    }
    finally{if(this.recoveredImages.get(record.session_id)===owned)this.recoveredImages.delete(record.session_id);}
  }

  /** Host restart recovery only reads existing output. It never grants tools,
   * starts an Agent, resubmits input, or fabricates a successful terminal frame. */
  reconcileDurableFrame(recordInput:unknown,frame:Record<string,any>,cursor:SessionDurableCursor,reconcileControl?:()=>void):boolean {
    const record=durableTurnSchema.parse(recordInput);
    let nextActivity: NativeActivityState | undefined;
    const applied = this.commitDurableFrame(record.session_id,cursor,()=>{
      const registered=this.db.prepare('SELECT record_json FROM session_durable_turns WHERE session_id=?').get(record.session_id);
      if(registered?.record_json!==canonical(record))fail('VERSION_CONFLICT','Durable runtime identity changed.');
      reconcileControl?.();
      if(frame.id!==record.session_id)return;
      const row=this.db.prepare('SELECT provider,request_json,native_session_id,status,result_json FROM agent_sessions WHERE id=?').get(record.session_id)!;
      if(frame.type==='crossnode.runtime.event'&&frame.event&&typeof frame.event==='object'){
        const native=frame.event;
        if(row.provider==='codex'&&native.method==='turn/completed'){
          const saved=this.db.prepare("SELECT payload_json FROM session_events WHERE session_id=? AND kind='session.context_confirmed' ORDER BY seq DESC LIMIT 1").get(record.session_id);
          const payload=saved?JSON.parse(String(saved.payload_json)):null;
          const accepted=readCodexPromptAnchor(payload?.native)??retainedRuntimeContext(payload?.native,'codex');
          if(accepted&&'turn_id'in accepted&&(native.params?.threadId!==accepted.native_session_id||native.params?.turn?.id!==accepted.turn_id))
            fail('NATIVE_SESSION_MISMATCH','The recovered Codex result belongs to another accepted turn.');
        }
        const anchor=row.provider==='claude'?readClaudePromptAnchor(native):row.provider==='codex'?readCodexPromptAnchor(native):row.provider==='antigravity'?readAntigravityPromptAnchor(native):row.provider==='minimax'?readMinimaxPromptAnchor(native):row.provider==='zcode'?readZcodePromptAnchor(native):row.provider==='grok'?readGrokPromptAnchor(native):undefined;
        const retained=['claude','codex','antigravity','minimax','zcode','grok'].includes(String(row.provider))?retainedRuntimeContext(native,row.provider as 'claude'|'codex'|'antigravity'|'minimax'|'zcode'|'grok'):undefined;
        if(retained&&(retained.command_id!==record.session_id||retained.lease_sha256!==record.lease_sha256))
          fail('NATIVE_SESSION_MISMATCH','The retained native context belongs to another runtime.');
        const context=anchor??retained;
        if(context&&record.expected_prompt_sha256&&context.prompt_sha256!==record.expected_prompt_sha256)
          fail('NATIVE_SESSION_MISMATCH','The native context anchor belongs to another input.');
        const event=context?{kind:'session.context_confirmed',native_session_id:context.native_session_id}:
          row.provider==='codex'?this.codexSessionEvent(JSON.parse(String(row.request_json)),native):row.provider==='dsh'?normalizeDshEvent(native):row.provider==='antigravity'?normalizeAntigravityEvent(native):row.provider==='minimax'?normalizeMinimaxEvent(native):row.provider==='zcode'?normalizeZcodeEvent(native):row.provider==='grok'?normalizeGrokEvent(native):this.normalizeOwnedClaudeEvent(record.session_id,native);
        if(event.kind!=='title'&&'native_session_id'in event&&event.native_session_id){
          if((record.native_session_id&&record.native_session_id!==event.native_session_id)||
             (row.native_session_id&&row.native_session_id!==event.native_session_id))fail('NATIVE_SESSION_MISMATCH','Durable runtime returned another native context.');
          this.db.prepare('UPDATE agent_sessions SET native_session_id=? WHERE id=?').run(event.native_session_id,record.session_id);
        }
        this.event(record.session_id,event.kind,sanitizeToolEvent({...event,native}));
        const hint=nativeSessionActivity(String(row.provider),event.kind,native);
        if(hint){
          nextActivity=advanceNativeActivity(this.restoredDurableActivity(record.session_id),hint,native.method);
          const projected=this.durableConnectionActivity(record.session_id)??nextActivity.image??nextActivity.native;
          const last=this.persistedActivity(record.session_id);
          if(!last||!sameActivity(last,projected))this.event(record.session_id,'session.activity',{...projected,updated_at:new Date().toISOString()});
        }
      }else if(frame.type==='crossnode.runtime.native_title'){
        if((row.provider==='antigravity'||row.provider==='codex'||row.provider==='minimax'||row.provider==='zcode'||row.provider==='grok')&&typeof frame.native_session_id==='string'&&typeof frame.title==='string'&&
           (!row.native_session_id||row.native_session_id===frame.native_session_id)){
          const title=nativeTitleEvent(frame.title,frame.native_session_id,'provider');
          if(title)this.event(record.session_id,'title',title);
        }
      }else if(frame.type==='crossnode.runtime.done'){
        const terminal=this.db.prepare("SELECT payload_json FROM session_events WHERE session_id=? AND kind='turn.finished' ORDER BY seq DESC LIMIT 1").get(record.session_id);
        const final=terminal?JSON.parse(String(terminal.payload_json)):null;
        const live=this.live.get(record.session_id),original=row.result_json?JSON.parse(String(row.result_json)):null;
        const cancelled=live?.cancelled||row.status==='cancelled'||this.db.prepare("SELECT 1 FROM session_durable_turns WHERE session_id=? AND state='cancel_requested'").get(record.session_id);
        const status=cancelled?'cancelled':frame.status==='completed'&&final?.status==='completed'?'succeeded':frame.status==='failed'?'failed':frame.status==='cancelled'?'cancelled':'unknown';
        const nativeFailure=status==='failed'
          ? final?.error??(row.provider==='claude'?this.savedClaudeFailureReason(record.session_id):row.provider==='codex'?this.codexFailureReason(record.session_id):undefined)??this.savedRuntimeFailureReason(record.session_id,String(row.provider) as SessionInput['provider']) : undefined;
        if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_background_observed_sessions'").get())
          this.db.prepare('INSERT OR IGNORE INTO conversation_background_observed_sessions(source_session_id) VALUES(?)').run(record.session_id);
        this.finish(record.session_id,status,{exit_code:status==='succeeded'?0:status==='unknown'?null:1,
          ...(nativeFailure?{error:nativeFailure}:{}),
          final_event:final?Object.fromEntries(Object.entries(final).filter(([key])=>key!=='native')):null,
          model_started:frame.model_started,durable_recovery:{version:1,source:'owned_runtime_journal',original_result:original,
            replay_previous_prompt:false,tool_authorization_restored:false,recovered_after_restart:true}});
        this.db.prepare("UPDATE session_durable_turns SET state='settled',updated_at=? WHERE session_id=?").run(new Date().toISOString(),record.session_id);
      }
    });
    if(applied&&frame.type==='crossnode.runtime.done'){
      this.releaseRecoveredSlot(record.session_id);
    }
    if(applied&&nextActivity)this.recoveredActivities.set(record.session_id,nextActivity);
    if(applied&&frame.type==='crossnode.runtime.dashboard'&&frame.id===record.session_id&&
       Buffer.byteLength(JSON.stringify(frame))<=32768){
      try{this.onDashboard?.(record.session_id,frame.update);}catch{/* Optional telemetry. */}
    }
    if(applied&&frame.type==='crossnode.runtime.event'&&frame.id===record.session_id&&frame.event?.method==='crossnode/imageOutput'){
      const images=this.recoveredImages.get(record.session_id);
      if(images&&!images.signal.aborted&&images.record===canonical(record))images.receiver.accept(frame.event.params);
    }
    if(applied&&frame.type==='crossnode.runtime.done'){
      this.recoveredActivities.delete(record.session_id);this.durableConnections.delete(record.session_id);
    }
    return applied;
  }

  /** Retain only the identity observed by the original worker before its owned
   * shutdown. This does not advance the journal cursor or settle any tools. */
  retainStoppedDurableContext(recordInput:unknown,contextInput:unknown):boolean {
    const record=durableTurnSchema.parse(recordInput);
    if(!record.expected_prompt_sha256)return false;
    const receipt=runtimeContextReceiptSchema.parse(contextInput);
    const stored=this.db.prepare('SELECT * FROM session_durable_turns WHERE session_id=?').get(record.session_id);
    if(!stored||stored.record_json!==canonical(record)||stored.state!=='cancel_requested')
      fail('SESSION_NOT_RECOVERABLE','No saved owner cancellation is pending.');
    const facts=this.durableBinding(record),row=facts.row;
    this.assertDurableBinding(record,stored.binding_json,facts.binding);
    const request=JSON.parse(String(row.request_json));
    const prior=request.resume_from?this.db.prepare('SELECT native_session_id FROM agent_sessions WHERE id=?').get(request.resume_from)?.native_session_id:undefined;
    const source=request.fork_from?this.db.prepare('SELECT native_session_id FROM agent_sessions WHERE id=?').get(request.fork_from.session_id)?.native_session_id:undefined;
    if(!['claude','codex','antigravity','minimax','zcode','grok'].includes(String(row.provider))||('provider'in receipt?receipt.provider:'claude')!==row.provider||receipt.command_id!==record.session_id||receipt.lease_sha256!==record.lease_sha256||
        receipt.prompt_sha256!==record.expected_prompt_sha256||
        row.native_session_id&&row.native_session_id!==receipt.native_session_id||
        record.native_session_id&&record.native_session_id!==receipt.native_session_id||
        prior&&prior!==receipt.native_session_id||source&&source===receipt.native_session_id)
      fail('NATIVE_SESSION_MISMATCH','The stopped runtime context conflicts with this turn.');
    if(row.native_session_id===receipt.native_session_id&&stored.binding_json===facts.binding)return true;
    if(this.durableNotifications)fail('BUSY','Durable journal commit is already active.');
    const notifications:Array<{id:string;kind:string;payload:unknown}>=[];
    this.db.exec('SAVEPOINT durable_context');this.durableNotifications=notifications;
    try {
      this.db.prepare('UPDATE session_durable_turns SET binding_json=? WHERE session_id=?').run(facts.binding,record.session_id);
      if(row.native_session_id!==receipt.native_session_id){
        this.db.prepare('UPDATE agent_sessions SET native_session_id=? WHERE id=?').run(receipt.native_session_id,record.session_id);
        this.event(record.session_id,'session.context_confirmed',{native_session_id:receipt.native_session_id,
          native:{method:'crossnode/runtimeContextRetained',params:{provider:row.provider,source:'owned_terminal_prompt_anchor',receipt}}});
      }
      this.db.exec('RELEASE durable_context');
    }catch(error){this.db.exec('ROLLBACK TO durable_context');this.db.exec('RELEASE durable_context');throw error;}
    finally{this.durableNotifications=undefined;}
    for(const notice of notifications)for(const listener of this.eventListeners.get(notice.id)??[])try{listener();}catch{/* Identity is already committed. */}
    return true;
  }

  /** Called only after the owned cancellation helper proved process shutdown
   * and its observer drained the saved journal. Cancellation never asserts
   * that already accepted project operations were rolled back or completed. */
  confirmDurableCancellation(recordInput:unknown):void {
    const record=durableTurnSchema.parse(recordInput);
    const stored=this.db.prepare('SELECT * FROM session_durable_turns WHERE session_id=?').get(record.session_id);
    if(!stored||stored.record_json!==canonical(record)||stored.state!=='cancel_requested')
      fail('SESSION_NOT_RECOVERABLE','No saved owner cancellation is pending.');
    const facts=this.durableBinding(record);
    this.assertDurableBinding(record,stored.binding_json,facts.binding);
    if(this.durableNotifications)fail('BUSY','Durable journal commit is already active.');
    const notifications:Array<{id:string;kind:string;payload:unknown}>=[];
    this.db.exec('SAVEPOINT durable_cancel');this.durableNotifications=notifications;
    try{
      const original=facts.row.result_json?JSON.parse(String(facts.row.result_json)):null;
      this.finish(record.session_id,'cancelled',{cancelled:true,stop_reason:'cancelled',runtime_stop_confirmed:true,
        model_completion_confirmed:false,original_result:original,replay_previous_prompt:false,
        tool_authorization_restored:false,project_operation_outcomes_confirmed:false});
      this.db.prepare("UPDATE session_durable_turns SET state='settled',binding_json=?,updated_at=? WHERE session_id=?")
        .run(facts.binding,new Date().toISOString(),record.session_id);
      this.db.exec('RELEASE durable_cancel');
    }catch(error){this.db.exec('ROLLBACK TO durable_cancel');this.db.exec('RELEASE durable_cancel');throw error;}
    finally{this.durableNotifications=undefined;}
    this.releaseRecoveredSlot(record.session_id);
    for(const notice of notifications)for(const listener of this.eventListeners.get(notice.id)??[])try{listener();}catch{/* The confirmed stop and projections are already committed. */}
  }

  /** The remote observer drained this exact journal and a separate owned
   * process probe proved shutdown. Keep the incomplete task unknown so the
   * existing recovery policy still checks effects before allowing continuation. */
  markDurableRuntimeInterrupted(recordInput:unknown,stoppedReason:string):void {
    if(stoppedReason!=='OWNED_RUNTIME_STOPPED')fail('RUNTIME_RECOVERY_PENDING','The saved runtime stop is not confirmed.');
    this.interruptDurableTurn(recordInput, stoppedReason, true);
  }

  /** Stop reconnecting to a missing target without claiming process termination.
   * A later explicit continuation still has to verify ownership and effects. */
  markDurableObservationLost(recordInput:unknown,reason:string):void {
    if (!['RUNNER_MISSING','ENOENT','NOT_FOUND','RUNTIME_TERMINATED'].includes(reason))
      fail('RUNTIME_RECOVERY_PENDING','The saved runtime may still be reachable.');
    this.interruptDurableTurn(recordInput, reason, false);
  }

  private interruptDurableTurn(recordInput:unknown,reason:string,confirmed:boolean):void {
    const record=durableTurnSchema.parse(recordInput);
    if (this.live.has(record.session_id)) fail('BUSY','A live session owns this runtime.');
    const stored=this.db.prepare('SELECT * FROM session_durable_turns WHERE session_id=?').get(record.session_id);
    if(!stored||stored.record_json!==canonical(record)||stored.state!=='pending')
      fail('SESSION_NOT_RECOVERABLE','This saved runtime is no longer pending.');
    const facts=this.durableBinding(record);
    this.assertDurableBinding(record,stored.binding_json,facts.binding);
    if(this.durableNotifications)fail('BUSY','Durable journal commit is already active.');
    const notifications:Array<{id:string;kind:string;payload:unknown}>=[];
    this.db.exec('SAVEPOINT durable_interruption');this.durableNotifications=notifications;
    try{
      const original=facts.row.result_json?JSON.parse(String(facts.row.result_json)):null;
      this.finish(record.session_id,'unknown',{
        error:{code:'RUNTIME_TRANSPORT_LOST',message:confirmed
          ? 'The owned Agent stopped before a complete turn result was confirmed. Its original context is preserved.'
          : 'The saved runtime is unavailable. Check the original node before continuing. The turn outcome is unknown.'},
        interrupted_by_restart:Number(stored.detached_by_restart)===1,runtime_stop_confirmed:confirmed,
        ...(confirmed ? {stopped_reason:reason} : {observation_failure:reason}),
        model_completion_confirmed:false,replay_previous_prompt:false,tool_authorization_restored:false,
        durable_recovery:{version:1,source:'owned_runtime_journal',original_result:original,worker_stop_confirmed:confirmed},
      });
      this.db.prepare("UPDATE session_durable_turns SET state='interrupted',binding_json=?,updated_at=? WHERE session_id=?")
        .run(facts.binding,new Date().toISOString(),record.session_id);
      this.db.exec('RELEASE durable_interruption');
    }catch(error){this.db.exec('ROLLBACK TO durable_interruption');this.db.exec('RELEASE durable_interruption');throw error;}
    finally{this.durableNotifications=undefined;}
    this.recoveredActivities.delete(record.session_id);
    this.durableConnections.delete(record.session_id);
    this.releaseRecoveredSlot(record.session_id);
    for(const notice of notifications)for(const listener of this.eventListeners.get(notice.id)??[])try{listener();}catch{/* Incomplete task evidence and projections are already committed. */}
  }

  private compactJobBinding(sessionId:string) {
    const row=this.db.prepare(`SELECT ${sessionRecoveryColumns} FROM agent_sessions WHERE id=?`).get(sessionId);
    if(!row||row.provider!=='claude'||row.node_id==='local')fail('SCOPE_DENIED','Compact job needs its owned remote Claude session.');
    const request=JSON.parse(String(row.request_json));
    const parent=request.resume_from?this.db.prepare(`SELECT ${sessionIdentityColumns} FROM agent_sessions WHERE id=?`).get(request.resume_from):undefined;
    if(request.control!=='compact'||request.fork_from||!parent||!parent.native_session_id||
       parent.project_id!==row.project_id||parent.provider!==row.provider||parent.node_id!==row.node_id||
       parent.node_runtime_hash!==row.node_runtime_hash||
       !['succeeded','failed','cancelled'].includes(String(parent.status)))
      fail('SCOPE_DENIED','Compact job must retain its accepted native parent.');
    if(row.native_session_id&&row.native_session_id!==parent.native_session_id)
      fail('SCOPE_DENIED','Compact native identity changed.');
    if(!row.agent_profile_json||!parent.agent_profile_json||
       !compareRuntimeCompatibility(JSON.parse(String(parent.agent_profile_json)),JSON.parse(String(row.agent_profile_json)),{allowInferenceChange:true}).compatible)
      fail('AGENT_PROFILE_CHANGED','Compact profile changed.');
    if(nodeRuntimeHash(this.nodes.config(String(row.node_id)))!==row.node_runtime_hash)
      fail('NODE_CONFIG_CHANGED','Compact node identity changed.');
    let conversation:Record<string,unknown>|null=null;
    if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_turns'").get()){
      const turn=this.db.prepare('SELECT * FROM conversation_turns WHERE id=?').get(sessionId);
      if(turn){
        const owner=this.db.prepare('SELECT * FROM conversations WHERE id=?').get(turn.conversation_id as string);
        const profile=JSON.parse(String(row.agent_profile_json)),context=JSON.parse(String(turn.context_json??'{}'));
        if(!owner||owner.deleted_at||owner.archived_at||owner.project_id!==row.project_id||
           owner.agent_profile_id!==profile.profile_id||turn.kind!=='compact'||turn.context_reset||
           turn.grant_id!==row.grant_id||context.resume_from!==parent.id||context.fork_from||context.new_context)
          fail('SCOPE_DENIED','Compact conversation owner changed.');
        const hasBranches=this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_branch_heads'").get();
        const branch=hasBranches?this.db.prepare('SELECT b.id,b.path_json FROM conversation_branch_heads h JOIN conversation_branches b ON b.id=h.branch_id AND b.conversation_id=h.conversation_id WHERE h.conversation_id=?').get(turn.conversation_id as string):undefined;
        const ids:string[]=branch?JSON.parse(String(branch.path_json)):this.db.prepare('SELECT id FROM conversation_turns WHERE conversation_id=? ORDER BY sequence').all(turn.conversation_id as string).map(item=>String(item.id));
        if(ids.at(-1)!==sessionId||ids.indexOf(String(parent.id))<0)
          fail('VERSION_CONFLICT','A newer turn or a different branch owns this conversation.');
        conversation={id:owner.id,revision:owner.revision,profile:owner.agent_profile_id,
          runtime_options:owner.runtime_options_json,settings:owner.settings_json,
          branch_id:branch?.id??null,path:ids};
      }
    }
    return {row,parent,identity:{project_id:row.project_id,node_id:row.node_id,node_runtime_hash:row.node_runtime_hash,
      grant_id:row.grant_id,request_hash:row.request_hash,runtime_directory:row.runtime_directory,
      profile_hash:hash(String(row.agent_profile_json)),parent_id:parent.id,native_session_id:parent.native_session_id,
      parent_profile_hash:hash(String(parent.agent_profile_json)),conversation}};
  }
  registerCompactJob(input:unknown):SessionCompactJob {
    const record=compactJobSchema.parse(input),existing=this.db.prepare('SELECT * FROM session_compact_jobs WHERE session_id=?').get(record.session_id);
    if(existing){
      if(!Object.entries(record).every(([key,value])=>existing[key]===value))
        fail('VERSION_CONFLICT','Compact job identity is immutable.');
      return record;
    }
    const facts=this.compactJobBinding(record.session_id);
    const root=this.nodes.config(record.node_id).remote_root;
    if(record.node_id!==facts.row.node_id||record.node_runtime_hash!==facts.row.node_runtime_hash||
       record.native_session_id!==facts.parent.native_session_id||
       !record.runtime_directory.startsWith(root+'/')||record.runtime_directory.split('/').includes('..'))
      fail('SCOPE_DENIED','Compact job does not match its owned session.');
    const binding=canonical(facts.identity);
    this.db.prepare('INSERT INTO session_compact_jobs(session_id,node_id,node_runtime_hash,runtime_directory,native_session_id,lease_sha256,created_at,binding_json) VALUES(?,?,?,?,?,?,?,?)')
      .run(record.session_id,record.node_id,record.node_runtime_hash,record.runtime_directory,record.native_session_id,record.lease_sha256,record.created_at,binding);
    return record;
  }
  pendingCompactJobs(nodeId?:string):SessionCompactJob[] {
    const rows=nodeId?this.db.prepare("SELECT j.* FROM session_compact_jobs j JOIN agent_sessions s ON s.id=j.session_id WHERE j.state='pending' AND s.status NOT IN ('succeeded','cancelled') AND j.node_id=? ORDER BY j.created_at").all(nodeId)
      :this.db.prepare("SELECT j.* FROM session_compact_jobs j JOIN agent_sessions s ON s.id=j.session_id WHERE j.state='pending' AND s.status NOT IN ('succeeded','cancelled') ORDER BY j.created_at").all();
    return rows.map(row=>compactJobSchema.parse(Object.fromEntries(Object.keys(compactJobSchema.shape).map(key=>[key,row[key]]))));
  }
  reconcileCompactJobReceipt(sessionId:string,input:unknown,expectedLeaseSha256:string):{
    state:'reconciled'|'already_reconciled'|'blocked';reason?:string;
  } {
    const parsed=compactReceiptSchema.safeParse(input);
    if(!parsed.success)return {state:'blocked',reason:'INVALID_COMPACT_RECEIPT'};
    const receipt=parsed.data,receiptHash=hash(canonical(receipt)),notifications:Array<{kind:string;payload:unknown}>=[];
    let transaction=false;
    try {
      this.db.exec('BEGIN IMMEDIATE');transaction=true;
      const job=this.db.prepare('SELECT * FROM session_compact_jobs WHERE session_id=?').get(sessionId);
      if(!job||receipt.session_id!==sessionId||receipt.lease_sha256!==expectedLeaseSha256||
         receipt.lease_sha256!==job.lease_sha256||receipt.native_session_id!==job.native_session_id)
        fail('COMPACT_RECEIPT_MISMATCH','Compact receipt does not belong to this registered job.');
      if(job.state==='reconciled'){
        this.db.exec('ROLLBACK');transaction=false;
        return job.receipt_hash===receiptHash?{state:'already_reconciled'}:{state:'blocked',reason:'COMPACT_RECEIPT_MISMATCH'};
      }
      const facts=this.compactJobBinding(sessionId),state=this.live.get(sessionId),row=facts.row;
      const original=row.result_json?JSON.parse(String(row.result_json)):null;
      if(job.state!=='pending'||!['accepted','preparing','running','unknown'].includes(String(row.status))||
         state?.cancelled||state?.stop_reason&&state.stop_reason!=='disconnected'||
         original&&classifySessionInterruption(original,original.interrupted_by_restart===true)==='unclassified'&&row.status==='unknown')
        fail('SESSION_NOT_RECOVERABLE','The compact was cancelled or no longer awaits a terminal receipt.');
      if(job.binding_json!==canonical(facts.identity))fail('VERSION_CONFLICT','Compact job owner or profile changed.');
      const now=new Date().toISOString();
      const completedAt=new Date(Math.min(Date.now(),Math.max(Date.parse(String(row.created_at)),Date.parse(receipt.completed_at)))).toISOString();
      const result={exit_code:0,stop_reason:null,final_event:normalizeClaudeEvent(receipt.events.at(-1)),
        model_completion_confirmed:true,replay_previous_prompt:false,tool_authorization_restored:false,
        runtime_node_id:row.node_id,compact_recovery:{version:1,source:'owned_terminal_receipt',
          completed_at:receipt.completed_at,reconciled_at:now,receipt_hash:receiptHash,
          original_status:row.status,original_result:original}};
      const changed=this.db.prepare("UPDATE agent_sessions SET status='succeeded',native_session_id=?,result_json=?,updated_at=? WHERE id=? AND status=? AND updated_at=? AND result_json IS ?")
        .run(receipt.native_session_id,JSON.stringify(result),now,sessionId,row.status as string,row.updated_at as string,row.result_json as string|null);
      if(Number(changed.changes)!==1)fail('VERSION_CONFLICT','Compact status changed during reconciliation.');
      this.extensions?.compactTerminalSession(sessionId);
      const emit=(kind:string,payload:unknown)=>{
        this.db.prepare('INSERT INTO session_events(session_id,kind,payload_json,created_at) VALUES(?,?,?,?)').run(sessionId,kind,JSON.stringify(payload),now);
        notifications.push({kind,payload});
      };
      for(const native of receipt.events){
        if(native.uuid&&this.db.prepare("SELECT 1 FROM session_events WHERE session_id=? AND json_extract(payload_json,'$.native.uuid')=?").get(sessionId,native.uuid))continue;
        emit(normalizeClaudeEvent(native).kind,{...normalizeClaudeEvent(native),native});
      }
      emit('session.compact_reconciled',{source:'owned_terminal_receipt',completed_at:receipt.completed_at,
        native_session_id:receipt.native_session_id,replay_previous_prompt:false,tool_authorization_restored:false});
      emit('session.succeeded',result);
      this.db.prepare("UPDATE session_compact_jobs SET state='reconciled',reconciled_at=?,receipt_hash=? WHERE session_id=? AND state='pending'").run(now,receiptHash,sessionId);
      if(facts.identity.conversation){
        const owner=facts.identity.conversation;
        this.db.prepare("UPDATE conversation_turns SET status='succeeded',error_json=NULL,updated_at=? WHERE id=?").run(now,sessionId);
        const ownerUpdate=this.db.prepare('UPDATE conversations SET revision=revision+1,updated_at=? WHERE id=? AND revision=?')
          .run(now,owner.id as string,owner.revision as number);
        if(Number(ownerUpdate.changes)!==1)fail('VERSION_CONFLICT','Compact conversation changed.');
        if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_turn_timing'").get()){
          this.db.prepare('INSERT OR IGNORE INTO conversation_turn_timing(session_id) VALUES(?)').run(sessionId);
          this.db.prepare("UPDATE conversation_turn_timing SET response_completed_at=?,response_status='completed' WHERE session_id=?").run(completedAt,sessionId);
        }
      }
      this.db.exec('COMMIT');transaction=false;
      if(state){state.status='succeeded';state.responseEnded=true;}
      try { this.onDashboard?.(sessionId,compactReceiptDashboardUpdate(receipt)); }
      catch { /* A failed optional projection cannot undo the confirmed compact. */ }
      for(const event of notifications){
        try { this.notifyEvent(sessionId,event.kind,event.payload); }
        catch {
          // The receipt and its events are already durable. A projection error
          // must not turn the committed success into a false blocked result.
          for(const listener of this.eventListeners.get(sessionId)??[])try{listener();}catch{}
        }
      }
      return {state:'reconciled'};
    } catch(error) {
      if(transaction)this.db.exec('ROLLBACK');
      return {state:'blocked',reason:publicError(error).code};
    }
  }
  private sessionExtensionChanges(sessionId: string, raw?: unknown): ExtensionChanges | null {
    if (typeof raw === 'string' && raw) {
      try {
        return JSON.parse(raw) as ExtensionChanges;
      } catch {
        return null;
      }
    }
    const row = this.db
      .prepare('SELECT extension_changes_json FROM agent_sessions WHERE id=?')
      .get(sessionId);
    if (row?.extension_changes_json) {
      try {
        return JSON.parse(String(row.extension_changes_json)) as ExtensionChanges;
      } catch {
        return null;
      }
    }
    const event = this.db
      .prepare(
        "SELECT payload_json FROM session_events WHERE session_id=? AND kind='extensions.changed' ORDER BY seq DESC LIMIT 1",
      )
      .get(sessionId);
    if (!event?.payload_json) return null;
    try {
      const payload = JSON.parse(String(event.payload_json)) as Partial<ExtensionChanges>;
      const changes: ExtensionChanges = {
        added: Array.isArray(payload.added) ? payload.added : [],
        removed: Array.isArray(payload.removed) ? payload.removed : [],
        updated: Array.isArray(payload.updated) ? payload.updated : [],
        skipped: Array.isArray(payload.skipped) ? payload.skipped : [],
      };
      return hasExtensionChanges(changes) ? changes : null;
    } catch {
      return null;
    }
  }
  /**
   * Resolve the last non-compact prompt session whose extensions the Agent actually observed
   * in this native context. `fork_from` without `boundary: 'after'` truncates before `session_id`,
   * so we step to its predecessor; `compact` runs without sending a prompt or exposing tools, so
   * we walk past it to preserve unannounced extension changes for the next prompt turn.
   */
  private resolveExtensionBaselineSessionId(target: {
    resume_from?: string;
    fork_from?: { session_id: string; boundary?: 'after' };
    materialized_fork?: { source_session_id: string };
  }): string | null {
    let current =
      target.resume_from ??
      target.fork_from?.session_id ??
      target.materialized_fork?.source_session_id ??
      null;
    let stepBefore = !target.resume_from && Boolean(target.fork_from && target.fork_from.boundary !== 'after');
    const visited = new Set<string>();
    while (current && !visited.has(current) && visited.size < 100) {
      visited.add(current);
      const row = this.db
        .prepare('SELECT request_json FROM agent_sessions WHERE id=?')
        .get(current);
      if (!row?.request_json) return stepBefore ? null : current;
      const req = JSON.parse(String(row.request_json)) as Partial<SessionInput>;
      if (stepBefore || req.control === 'compact') {
        if (req.resume_from) {
          current = req.resume_from;
          stepBefore = false;
        } else if (req.fork_from?.session_id) {
          current = req.fork_from.session_id;
          stepBefore = req.fork_from.boundary !== 'after';
        } else if (req.materialized_fork?.source_session_id) {
          current = req.materialized_fork.source_session_id;
          stepBefore = false;
        } else {
          return null;
        }
        continue;
      }
      return current;
    }
    return null;
  }
  assertExists(id: string): void {
    if (!this.db.prepare('SELECT 1 FROM agent_sessions WHERE id=?').get(id))
      fail('NOT_FOUND', 'Session not found.');
  }
  get(id: string) {
    const row = this.db
      .prepare(
        `SELECT id,project_id,node_id,grant_id,provider,status,native_session_id,result_json,created_at,updated_at,
          node_snapshot_json,agent_profile_json,request_json,last_activity_at
          ${this.extensions ? `,extension_snapshot_json,extension_changes_json,
            CASE WHEN extension_snapshot_json IS NOT NULL THEN
              json_extract(extension_snapshot_json,'$.storage') IS NULL
              OR octet_length(extension_catalog_json) > 256 END AS legacy_extensions` : ''}
          FROM agent_sessions WHERE id=?`,
      )
      .get(id);
    if (!row) fail('NOT_FOUND', 'Session not found.');
    const request = JSON.parse(String(row.request_json)) as Partial<SessionInput>;
    const live = this.live.get(id);
    const rawStatus = String(row.status);
    // Upgrade pre-reference history lazily when inspected, without a startup table scan.
    if (!live && row.legacy_extensions)
      this.extensions?.compactTerminalSession(id);
    let status = rawStatus;
    // Older Claude runtimes returned a successful compact result without the
    // separate compact_boundary event. Those turns were persisted as
    // `unknown`, which permanently blocked the conversation even though the
    // native session had finished and had no queued input. Derive the settled
    // state from the durable turn.finished event for backward compatibility;
    // ordinary transport-unknown sessions keep their safety status.
    if (
      request.control === 'compact' &&
      row.provider === 'claude' &&
      rawStatus === 'unknown' &&
      row.native_session_id
    ) {
      try {
        const result = row.result_json ? JSON.parse(String(row.result_json)) : null;
        const final = result && typeof result === 'object' ? result.final_event : null;
        const eventRow = this.db
          .prepare(
            "SELECT payload_json FROM session_events WHERE session_id=? AND kind='turn.finished' ORDER BY seq DESC LIMIT 1",
          )
          .get(id);
        const event = eventRow?.payload_json ? JSON.parse(String(eventRow.payload_json)) : null;
        const native = event && typeof event === 'object' ? event.native : null;
        const compactSuccess = (value: any) =>
          value &&
          typeof value === 'object' &&
          value.type === 'result' &&
          value.local_command === 'compact' &&
          value.subtype === 'success' &&
          value.is_error !== true &&
          (value.queued_turn_count === undefined || value.queued_turn_count === 0);
        if (
          final?.status === 'completed' &&
          final?.native_session_id === row.native_session_id &&
          event?.status === 'completed' &&
          event?.native_session_id === row.native_session_id &&
          (compactSuccess(final?.native) || compactSuccess(native))
        )
          status = 'succeeded';
      } catch {
        /* Keep the stored unknown status when the compatibility evidence is malformed. */
      }
    }
    return {
      id: String(row.id),
      conversation_id: this.conversationForSession?.(id) ?? null,
      project_id: String(row.project_id),
      node_id: String(row.node_id),
      node_snapshot: row.node_snapshot_json
        ? (JSON.parse(String(row.node_snapshot_json)) as ReturnType<typeof publicNodeConfig>)
        : null,
      grant_id: String(row.grant_id),
      provider: String(row.provider),
      next_options: this.inferenceOptions.get('session', id),
      agent_profile: row.agent_profile_json
        ? (JSON.parse(String(row.agent_profile_json)) as AgentRuntimeSnapshot)
        : null,
      extensions:
        row.extension_snapshot_json && this.extensions
          ? this.extensions.summary(
              this.extensions.registry.readSnapshot(String(row.extension_snapshot_json)),
              row.extension_changes_json
                ? (JSON.parse(String(row.extension_changes_json)) as ExtensionChanges)
                : null,
            )
          : null,
      attachments: request.attachments ?? [],
      status,
      scheduling: this.schedulingView(id),
      checkout_peers: this.checkoutPeers(id),
      native_session_id: row.native_session_id ? String(row.native_session_id) : null,
      result: row.result_json ? JSON.parse(String(row.result_json)) : null,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
      run_policy: {
        timeout_ms: request.timeout_ms === null ? null : (request.timeout_ms ?? 600000),
        auto_renew_grant: request.auto_renew_grant ?? false,
        idle_warning_ms:
          request.idle_warning_ms === null ? null : (request.idle_warning_ms ?? 900000),
      },
      runtime: {
        activity: live?.activity ?? (status === 'running' ? this.persistedActivity(id) : undefined) ?? {
          ...(lifecycleSessionActivity(status, false) ??
            activityHint('unknown', 'lifecycle')),
          updated_at: String(row.updated_at),
        },
        last_activity_at:
          live?.last_activity_at ?? (row.last_activity_at ? String(row.last_activity_at) : null),
        inactivity_warning: live?.inactivity_warning ?? false,
        waiting_for_approval: live?.waiting_for_approval ?? false,
        waiting_for_input: live?.waiting_for_input ?? false,
        active_tool: live?.active_tool ?? false,
        grant_expires_at: live ? live.host.grantLifetime(live.grant_id).expires_at : null,
      },
    };
  }
  list(projectId?: string, options: { limit?: number; before?: string } = {}) {
    const { limit, before } = z
      .object({
        limit: z.number().int().min(1).max(200).default(100),
        before: id.optional(),
      })
      .strict()
      .parse(options);
    const filters: string[] = [];
    const values: (string | number)[] = [];
    if (projectId) {
      filters.push('project_id=?');
      values.push(projectId);
    }
    if (before) {
      const cursor = this.db
        .prepare('SELECT project_id,created_at FROM agent_sessions WHERE id=?')
        .get(before);
      if (!cursor || (projectId && cursor.project_id !== projectId))
        fail('INVALID_REQUEST', 'Session cursor is unavailable in this project scope.');
      filters.push('(created_at<? OR (created_at=? AND id<?))');
      values.push(String(cursor.created_at), String(cursor.created_at), before);
    }
    const rows = this.db
      .prepare(
        'SELECT id FROM agent_sessions' +
          (filters.length ? ' WHERE ' + filters.join(' AND ') : '') +
          ' ORDER BY created_at DESC,id DESC LIMIT ?',
      )
      .all(...values, limit);
    return rows.map((r) => this.get(String(r.id)));
  }
  events(id: string, after: number, limit: number, latest = false, excludeKinds?: string[]) {
    const exists = this.db.prepare('SELECT 1 FROM agent_sessions WHERE id=?').get(id);
    if (!exists) fail('NOT_FOUND', 'Session not found.');
    const excluded = excludeKinds?.filter((kind) => kind.length > 0) ?? [];
    const filter = excluded.length
      ? ` AND kind NOT IN (${excluded.map(() => '?').join(',')})`
      : '';
    const rows = this.db
      .prepare(
        'SELECT * FROM session_events WHERE session_id=? AND seq>?' +
          filter +
          ' ORDER BY seq ' +
          (latest ? 'DESC' : 'ASC') +
          ' LIMIT ?',
      )
      .all(id, after, ...excluded, limit);
    return (latest ? rows.reverse() : rows).map((r) => ({
      sequence: Number(r.seq),
      session_id: id,
      kind: String(r.kind),
      payload: JSON.parse(String(r.payload_json)),
      created_at: String(r.created_at),
    }));
  }
  /** Cheap display eligibility. Reads neither processes nor provider files. */
  recoveryEligibility(id: string): { available: boolean; reason?: string } {
    const row = this.db.prepare(`SELECT ${sessionIdentityColumns},request_json,result_json FROM agent_sessions WHERE id=?`).get(id);
    if (!row || row.status !== 'unknown') return { available: false, reason: 'session_not_unknown' };
    const result = row.result_json ? JSON.parse(String(row.result_json)) : {};
    const restarted = result.interrupted_by_restart === true ||
      (result.error?.code === 'STATE_UNKNOWN' && result.error?.message === 'Coordinator restarted. No automatic model replay was attempted.');
    if (classifySessionInterruption(result, restarted) === 'unclassified')
      return { available: false, reason: 'interruption_unclassified' };
    if (row.native_session_id && row.runtime_directory) return { available: true };
    if (this.interruptedCompactParent(row)) return { available: true };
    // A queued send that never entered a provider can still retain its known
    // parent. The ordinary send path follows that same-chat resume_from link.
    const request = JSON.parse(String(row.request_json));
    if (result.model_started === false && typeof request.resume_from === 'string') {
      const parent = this.db.prepare('SELECT native_session_id,runtime_directory,status FROM agent_sessions WHERE id=?').get(request.resume_from);
      if (parent?.native_session_id && parent.runtime_directory && ['succeeded', 'failed', 'cancelled'].includes(String(parent.status)))
        return { available: true };
    }
    return { available: false, reason: 'native_context_unavailable' };
  }

  /** A control round can lose its result before receiving the reused CLI's ID.
   * Only its already accepted, same-branch resume binding supplies that identity;
   * this does not establish that compaction or any model work completed.
   */
  private interruptedCompactParent(row: Record<string, unknown>) {
    if (row.native_session_id || !['claude', 'codex', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok'].includes(String(row.provider))) return null;
    try {
      const request = JSON.parse(String(row.request_json));
      if (request.control !== 'compact' || typeof request.resume_from !== 'string' || request.fork_from)
        return null;
      const parent = this.db.prepare(`SELECT ${sessionIdentityColumns} FROM agent_sessions WHERE id=?`).get(request.resume_from);
      if (!parent?.native_session_id || !parent.runtime_directory ||
          !['succeeded', 'failed', 'cancelled'].includes(String(parent.status)) ||
          this.live.has(String(parent.id)) || parent.project_id !== row.project_id ||
          parent.provider !== row.provider || parent.node_id !== row.node_id ||
          parent.runtime_directory !== row.runtime_directory ||
          parent.node_runtime_hash !== row.node_runtime_hash ||
          !parent.agent_profile_json || !row.agent_profile_json)
        return null;
      const previous = this.resumeSnapshot(String(parent.id), JSON.parse(String(parent.agent_profile_json)));
      const current = this.resumeSnapshot(String(row.id), JSON.parse(String(row.agent_profile_json)));
      if (!compareRuntimeCompatibility(previous, current, { allowInferenceChange: true }).compatible)
        return null;
      const target = this.db.prepare('SELECT id,conversation_id,sequence,kind,context_reset,context_json FROM conversation_turns WHERE id=?').get(String(row.id));
      const source = this.db.prepare('SELECT id,conversation_id,sequence,kind,context_reset,context_json FROM conversation_turns WHERE id=?').get(String(parent.id));
      if (!target || !source || target.kind !== 'compact' || target.context_reset ||
          source.conversation_id !== target.conversation_id || Number(source.sequence) >= Number(target.sequence))
        return null;
      const context = JSON.parse(String(target.context_json));
      if (context.resume_from !== parent.id || context.fork_from || context.new_context) return null;
      const branch = this.db.prepare(`SELECT b.id,b.path_json FROM conversation_branch_heads h
        JOIN conversation_branches b ON b.id=h.branch_id AND b.conversation_id=h.conversation_id
        WHERE h.conversation_id=?`).get(target.conversation_id as string);
      const turns = this.db.prepare('SELECT id,context_reset FROM conversation_turns WHERE conversation_id=? ORDER BY sequence').all(target.conversation_id as string);
      const ids: string[] = branch ? JSON.parse(String(branch.path_json)) : turns.map(turn => String(turn.id));
      const start = ids.indexOf(String(parent.id)), end = ids.indexOf(String(row.id));
      if (start < 0 || end <= start) return null;
      const segment = new Set(ids.slice(start + 1, end + 1));
      if (turns.some(turn => segment.has(String(turn.id)) && turn.context_reset)) return null;
      return { parent, source, target, branch: branch ?? null, path: ids };
    } catch { return null; }
  }

  /** Owned process verification is deliberately deferred to an explicit send. */
  async verifyRecoveryWorker(id: string): Promise<{ stopped: boolean; reason: string }> {
    if (this.live.has(id)) return { stopped: false, reason: 'RUNTIME_STILL_RUNNING' };
    const row = this.db.prepare('SELECT node_id,provider,runtime_directory,agent_profile_json,result_json,node_snapshot_json,node_runtime_hash FROM agent_sessions WHERE id=?').get(id);
    if (!row) return { stopped: false, reason: 'RUNTIME_OWNER_UNVERIFIED' };
    const result = row.result_json ? JSON.parse(String(row.result_json)) : {};
    const matchesNode = () => {
      if (row.node_id === 'local') return true;
      try {
        const nodeId = String(row.node_id);
        const provider = String(row.provider);
        const current = this.nodes.config(nodeId);
        const recordedHash = typeof row.node_runtime_hash === 'string' ? row.node_runtime_hash : undefined;
        const allowHostKeyRotation =
          typeof this.nodes.isConfirmedHostKeyRotation === 'function' &&
          this.nodes.isConfirmedHostKeyRotation(nodeId, recordedHash, { current, provider });
        return nodeRuntimeMatches(
          { node_id: nodeId, node_runtime_hash: recordedHash },
          row.node_snapshot_json ? JSON.parse(String(row.node_snapshot_json)) : null,
          current,
          provider,
          { allowHostKeyRotation },
        );
      } catch { return false; }
    };
    if (!matchesNode()) return { stopped: false, reason: 'NODE_CONFIG_CHANGED' };
    if (result.model_started === false) return { stopped: true, reason: 'MODEL_NOT_STARTED' };
    const confirmed = this.db.prepare("SELECT 1 FROM session_events WHERE session_id=? AND kind='session.cleaned_up' AND json_extract(payload_json,'$.confirmed_stop')=1 LIMIT 1").get(id);
    if (confirmed) return { stopped: true, reason: 'OWNED_RUNTIME_STOPPED' };
    const retried = await this.conversationRuntimes.retryInterruptedCleanup(id);
    if (!matchesNode()) return { stopped: false, reason: 'NODE_CONFIG_CHANGED' };
    if (retried === true) return { stopped: true, reason: 'OWNED_RUNTIME_STOPPED' };
    const profile = row.agent_profile_json ? JSON.parse(String(row.agent_profile_json)) : null;
    const effectiveDshHome = profile?.runtime?.swarm?.ephemeral_dsh_home ?? profile?.runtime?.dsh?.home;
    if (row.node_id !== 'local') {
      const verified = await verifyRemoteRuntimeStopped(this.nodes, { node_id: String(row.node_id), provider: String(row.provider),
        runtime_directory: String(row.runtime_directory ?? ''), dsh_home: effectiveDshHome });
      return matchesNode() ? verified : { stopped: false, reason: 'NODE_CONFIG_CHANGED' };
    }
    return verifyLocalRuntimeStopped({ node_id: 'local', provider: String(row.provider),
      runtime_directory: String(row.runtime_directory ?? ''), dsh_home: effectiveDshHome });
  }

  private recoveryFacts(id: string, host: Host) {
    const row = this.db.prepare(`SELECT ${sessionRecoveryColumns} FROM agent_sessions WHERE id=?`).get(id);
    if (!row || row.project_id !== host.config.workspace.id) fail('SCOPE_DENIED', '恢复会话不属于当前项目。');
    const operations = host.store.db.prepare(`SELECT o.id,o.tool,o.status,
      EXISTS(SELECT 1 FROM reconciliations r WHERE r.operation_id=o.id) reconciled
      FROM operations o WHERE o.grant_id=? ORDER BY o.id LIMIT 10001`).all(row.grant_id);
    const pendingApproval = !!host.store.db.prepare(`SELECT 1 FROM approvals a JOIN operations o ON o.id=a.operation_id
      WHERE o.grant_id=? AND a.state='pending' LIMIT 1`).get(row.grant_id);
    const events = this.db.prepare('SELECT COUNT(*) n,COALESCE(SUM(length(CAST(payload_json AS BLOB))),0) bytes,MAX(seq) last FROM session_events WHERE session_id=?').get(id)!;
    return { row, operations, pendingApproval, events, retainedCompactContext: this.interruptedCompactParent(row) };
  }

  async prepareInterruptedRecovery(id: string, host: Host, uncertainInput: boolean): Promise<PreparedSessionRecovery> {
    const eligible = this.recoveryEligibility(id);
    if (!eligible.available) fail('SESSION_RECOVERY_REQUIRES_REVIEW', '原会话上下文需要核对后才能继续，历史记录已保留。');
    const stopped = await this.verifyRecoveryWorker(id);
    if (!stopped.stopped && stopped.reason === 'NODE_CONFIG_CHANGED')
      fail('SESSION_RECOVERY_REQUIRES_REVIEW', '原节点身份或运行位置发生变化，请恢复原节点配置后续接。历史记录已保留。');
    if (!stopped.stopped) fail('SESSION_RECOVERY_PENDING', stopped.reason === 'REMOTE_RUNTIME_UNCONFIRMED'
      ? '需要连接原节点并确认上次运行已结束，才能续接原会话。历史记录已保留。'
      : '仍在确认上次 Agent 运行是否已结束，请稍后继续。历史记录已保留。');
    const facts = this.recoveryFacts(id, host), row = facts.row;
    const result = row.result_json ? JSON.parse(String(row.result_json)) : {};
    const request = JSON.parse(String(row.request_json));
    const parent = facts.retainedCompactContext?.parent ?? (!row.native_session_id && result.model_started === false && request.resume_from
      ? this.db.prepare('SELECT native_session_id,runtime_directory FROM agent_sessions WHERE id=?').get(request.resume_from) : null);
    const truncated = Number(facts.events.n) > 20000 || Number(facts.events.bytes) > 32 * 1024 * 1024;
    const payloads = truncated ? [] : this.db.prepare('SELECT payload_json FROM session_events WHERE session_id=? ORDER BY seq').all(id).map(event => String(event.payload_json));
    const operations: RecoveryOperation[] = facts.operations.map(op => ({ id: String(op.id), tool: String(op.tool),
      status: String(op.status), reconciled: op.reconciled === 1 }));
    if (operations.length > 10000) fail('SESSION_RECOVERY_REQUIRES_REVIEW', '本轮操作记录较多，需要核对后续接，历史记录已保留。');
    const decision = evaluateSessionRecovery({ status: String(row.status), provider: String(row.provider),
      native_session_id: String(row.native_session_id ?? parent?.native_session_id ?? '') || null,
      runtime_directory: String(row.runtime_directory ?? parent?.runtime_directory ?? '') || null,
      interruption: classifySessionInterruption(result, result.interrupted_by_restart === true ||
        (result.error?.code === 'STATE_UNKNOWN' && result.error?.message === 'Coordinator restarted. No automatic model replay was attempted.')),
      worker: this.live.has(id) ? 'running' : 'stopped', host_operations: operations,
      native_effects: deriveNativeRecoveryEffects(String(row.provider), payloads, { truncated }),
      pending_approval: facts.pendingApproval, uncertain_input: uncertainInput });
    if (decision.state !== 'resumable_interrupted') {
      const pending = decision.state === 'blocked' && ['worker_running', 'operation_active', 'pending_approval'].includes(decision.reason);
      fail(pending ? 'SESSION_RECOVERY_PENDING' : 'SESSION_RECOVERY_REQUIRES_REVIEW',
        pending ? '上次运行仍有命令或审批未结束，处理完成后可续接原会话。' : '上次运行存在尚未核实的操作或输入，请先核对结果；原上下文已保留。');
    }
    return { session_id: id, result_json: row.result_json === null ? null : String(row.result_json),
      updated_at: String(row.updated_at), evidence_hash: hash(canonical(facts)), recovery: decision.recovery,
      stopped_reason: stopped.reason };
  }

  /** Called inside the conversation's transaction; never emits terminal callbacks or resumes work. */
  commitInterruptedRecovery(prepared: PreparedSessionRecovery, host: Host, now: string) {
    const facts = this.recoveryFacts(prepared.session_id, host);
    if (this.live.has(prepared.session_id) || hash(canonical(facts)) !== prepared.evidence_hash)
      fail('SESSION_RECOVERY_PENDING', '核对期间会话状态发生变化，请重试续接。');
    const original = prepared.result_json ? JSON.parse(prepared.result_json) : null;
    const retained = facts.retainedCompactContext?.parent;
    const recovery = { ...prepared.recovery, recovered_at: now, stopped_reason: prepared.stopped_reason,
      original_result: original,
      ...(retained ? { retained_native_context: { source_session_id: String(retained.id),
        native_session_id: String(retained.native_session_id), provenance: 'accepted_compact_resume' } } : {}) };
    const error = { code: 'SESSION_INTERRUPTED_RECOVERED', message: '上次运行意外中断；已核实运行停止并保留原上下文，可继续发送消息。' };
    this.db.prepare('UPDATE agent_sessions SET status=?,result_json=?,updated_at=?,native_session_id=COALESCE(native_session_id,?) WHERE id=? AND status=?').run(
      'failed', JSON.stringify({ ...original, error, interruption_recovery: recovery }), now,
      retained?.native_session_id ?? null, prepared.session_id, 'unknown');
    this.extensions?.compactTerminalSession(prepared.session_id);
    this.db.prepare('INSERT INTO session_events(session_id,kind,payload_json,created_at) VALUES(?,?,?,?)').run(
      prepared.session_id, 'session.interruption_recovered', JSON.stringify({ ...prepared.recovery,
        recovered_at: now, stopped_reason: prepared.stopped_reason, original_error_code: original?.error?.code ?? null,
        ...(retained ? { retained_native_context: recovery.retained_native_context } : {}) }), now);
    return error;
  }

  setOptions(id: string, expected_revision: number, options: unknown) {
    const session = this.get(id);
    if (!session.agent_profile)
      fail('UNSUPPORTED', 'Conversation settings require an Agent profile.');
    const next = this.inferenceOptions.set('session', id, expected_revision, options);
    this.event(id, 'session.options_changed', {
      ...next,
      applies_to: 'next_turn',
      running_turn_changed: false,
    });
    return this.get(id);
  }
  private readonly suggestions = new NextStepsStream();
  private event(id: string, kind: string, payload: unknown) {
    payload = this.suggestions.project(id, kind, payload);
    (this.insertEventStmt ??= this.db.prepare(
      'INSERT INTO session_events(session_id,kind,payload_json,created_at) VALUES(?,?,?,?)',
    )).run(id, kind, JSON.stringify(payload), new Date().toISOString());
    if(this.durableNotifications){
      // Conversation/subagent projections share the journal cursor transaction.
      // Only external readers are awakened after the output and cursor commit.
      this.onEvent?.(id,kind,payload);
      this.durableNotifications.push({id,kind,payload});
    }
    else this.notifyEvent(id,kind,payload);
  }
  private notifyEvent(id:string,kind:string,payload:unknown) {
    this.onEvent?.(id, kind, payload);
    for (const listener of this.eventListeners.get(id) ?? []) listener();
  }
  /**
   * Removes transient streaming deltas from old settled sessions:
   * - `succeeded` sessions: removes both `stream.event` and `reasoning.delta` (settled
   *   assistant records, `turn.finished`, `session.*`, and `assistant_output_views`
   *   already preserve the complete reply).
   * - `failed`/`cancelled` sessions: removes transient `reasoning.delta` while retaining
   *   `stream.event` rows for partial-output recovery.
   */
  pruneSettledStreamEvents(options: { minAgeMs?: number; maxSessions?: number } = {}): {
    sessions: number;
    deleted: number;
    remaining: boolean;
  } {
    const minAgeMs = options.minAgeMs ?? 60_000;
    const maxSessions = Math.max(1, Math.min(50, options.maxSessions ?? 5));
    const cutoff = new Date(Date.now() - minAgeMs).toISOString();
    const candidates = this.db
      .prepare(
        `SELECT s.id, s.status FROM agent_sessions s
         WHERE s.status IN ('succeeded','failed','cancelled') AND s.updated_at<=?
           AND (
             (s.status='succeeded' AND EXISTS(
               SELECT 1 FROM session_events e
               WHERE e.session_id=s.id AND e.kind IN ('stream.event','reasoning.delta')
             ))
             OR (s.status IN ('failed','cancelled') AND EXISTS(
               SELECT 1 FROM session_events e
               WHERE e.session_id=s.id AND e.kind='reasoning.delta'
             ))
           )
         ORDER BY s.updated_at ASC LIMIT ?`,
      )
      .all(cutoff, maxSessions + 1)
      .map((row) => ({ id: String(row.id), status: String(row.status) }))
      .filter((entry) => !this.live.has(entry.id));
    const remaining = candidates.length > maxSessions;
    const batch = candidates.slice(0, maxSessions);
    if (!batch.length) return { sessions: 0, deleted: 0, remaining: false };
    const removeSucceeded = this.db.prepare(
      "DELETE FROM session_events WHERE session_id=? AND kind IN ('stream.event','reasoning.delta')",
    );
    const removeReasoning = this.db.prepare(
      "DELETE FROM session_events WHERE session_id=? AND kind='reasoning.delta'",
    );
    let deleted = 0;
    for (const entry of batch) {
      const result =
        entry.status === 'succeeded'
          ? removeSucceeded.run(entry.id)
          : removeReasoning.run(entry.id);
      deleted += Number(result.changes ?? 0);
    }
    return { sessions: batch.length, deleted, remaining };
  }
  /** Lightweight execution receipts let every provider display actual tool outcomes. */
  recordToolReceipt(grantId: string, payload: unknown) {
    const row = this.db
      .prepare('SELECT id FROM agent_sessions WHERE grant_id=? ORDER BY created_at DESC LIMIT 1')
      .get(grantId);
    if (row) this.event(String(row.id), 'host.tool_result', payload);
  }
  private refreshActivity(id: string, state: Live, refreshHost = false, freshNative = false) {
    if (refreshHost && !state.host.closed) {
      const previous = state.hostActivity;
      state.hostActivity = hostSessionActivity(state.host, state.grant_id);
      if (previous && !state.hostActivity && !freshNative && !state.imageTransferActivity)
        state.nativeActivity = activityHint('waiting_model');
      state.waiting_for_approval = state.hostActivity?.phase === 'waiting_approval';
      state.waiting_for_input = state.hostActivity?.phase === 'waiting_input';
      state.active_tool = !!state.hostActivity && !state.waiting_for_approval && !state.waiting_for_input;
    }
    const hint =
      lifecycleSessionActivity(
        state.status,
        true,
        state.responseEnded,
        state.nativeActivity.phase,
      ) ??
      (state.hostActivity && ['waiting_approval','waiting_input'].includes(state.hostActivity.phase) ? state.hostActivity : null) ??
      this.durableConnectionActivity(id) ??
      state.imageTransferActivity ??
      state.hostActivity ??
      state.nativeActivity;
    if (sameActivity(hint, state.activity)) return;
    state.activity = { ...hint, updated_at: new Date().toISOString() };
    this.event(id, 'session.activity', state.activity);
  }
  private finish(id: string, status: string, result: unknown) {
    // A late failed observer cannot overwrite a success reconciled from the
    // owned worker's terminal receipt, including its original failure evidence.
    if(this.db.prepare("SELECT 1 FROM session_compact_jobs j JOIN agent_sessions s ON s.id=j.session_id WHERE j.session_id=? AND j.state='reconciled' AND s.status='succeeded'").get(id))return;
    if(status!=='succeeded'&&this.db.prepare("SELECT 1 FROM session_durable_turns d JOIN agent_sessions s ON s.id=d.session_id WHERE d.session_id=? AND d.state='settled' AND s.status='succeeded'").get(id))return;
    if(status==='unknown'&&this.durableCancellationPending(id)){
      status='cancelling';
      result={...(result&&typeof result==='object'&&!Array.isArray(result)?result:{}),
        runtime_stop_confirmed:false,replay_previous_prompt:false};
    }
    const state = this.live.get(id);
    if (state) {
      state.status = status;
      this.refreshActivity(id, state);
    }
    const activity = this.live.get(id)?.last_activity_at;
    if (activity)
      this.db.prepare('UPDATE agent_sessions SET last_activity_at=? WHERE id=?').run(activity, id);
    this.db
      .prepare('UPDATE agent_sessions SET status=?,result_json=?,updated_at=? WHERE id=?')
      .run(status, JSON.stringify(result), new Date().toISOString(), id);
    if(['succeeded','failed','cancelled'].includes(status))this.db.prepare("UPDATE session_durable_turns SET state='settled',updated_at=? WHERE session_id=?").run(new Date().toISOString(),id);
    else if(status==='unknown')this.db.prepare("UPDATE session_durable_turns SET state='interrupted',updated_at=? WHERE session_id=? AND state IN ('pending','cancel_requested')").run(new Date().toISOString(),id);
    if (['succeeded', 'failed', 'cancelled', 'unknown'].includes(status)) {
      this.extensions?.compactTerminalSession(id);
      void this.onSessionClosed?.(id);
    }
    this.event(id, 'session.' + status, result);
    if(['succeeded','failed','cancelled'].includes(status)&&!this.durableNotifications){
      this.recoveredActivities.delete(id);this.durableConnections.delete(id);
      this.releaseRecoveredSlot(id);
    }
  }
  private phase(id: string, status: string) {
    this.db
      .prepare('UPDATE agent_sessions SET status=?,updated_at=? WHERE id=?')
      .run(status, new Date().toISOString(), id);
    const state = this.live.get(id);
    if (state) {
      state.status = status;
      this.refreshActivity(id, state);
    }
    this.event(id, 'session.' + status, {});
  }
  private startup(id: string, state: Live, phase: ActivityHint['phase']) {
    if (
      state.cancelled ||
      state.stop_reason ||
      state.responseEnded ||
      !['accepted', 'preparing', 'running'].includes(state.status)
    )
      return;
    state.nativeActivity = activityHint(phase, 'lifecycle');
    this.refreshActivity(id, state);
  }
  /** Preview uses durable native receipts; no CLI is started and no prompt is sent. */
  forkEligibility(sessionId: string, boundary?: 'after'): {
    allowed: boolean;
    reason: string | null;
    message: string | null;
  } {
    try {
      this.nativeFork(sessionId, boundary);
      return { allowed: true, reason: null, message: null };
    } catch (error) {
      const safe = publicError(error);
      return { allowed: false, reason: safe.code, message: safe.message };
    }
  }
  private assertHeadOnlyAtNativeHead(source: ReturnType<Sessions['get']>) {
    const label = source.provider === 'grok' ? 'Grok' : 'Antigravity';
    const sourceRow = this.db
      .prepare('SELECT rowid FROM agent_sessions WHERE id=?')
      .get(source.id);
    if (!sourceRow || !source.native_session_id)
      fail('CONVERSATION_FORK_UNAVAILABLE', '原会话缺少可确认的原生上下文，无法从这里分支。');
    const sourceRowid = Number(sourceRow.rowid);
    const sameNative = this.db
      .prepare(
        `SELECT rowid, id, status, result_json FROM agent_sessions
         WHERE project_id=? AND provider=? AND native_session_id=?
         ORDER BY rowid`,
      )
      .all(source.project_id, source.provider, source.native_session_id);
    const knownIds = new Set<string>([source.id]);
    for (const row of sameNative) {
      const rowId = String(row.id);
      knownIds.add(rowId);
      if (Number(row.rowid) <= sourceRowid) continue;
      const status = String(row.status);
      if (this.live.has(rowId) || ['accepted', 'preparing', 'running'].includes(status))
        fail('BUSY', '原会话仍有正在执行的轮次，请等待结束后再从最新位置分支。');
      if (status === 'unknown')
        fail('CONVERSATION_FORK_UNAVAILABLE', `原会话后续轮次结果尚未确认，${label} 仅支持从已确认的原生会话最新位置分支。`);
      let modelStarted: unknown;
      try {
        modelStarted = row.result_json ? JSON.parse(String(row.result_json)).model_started : undefined;
      } catch {
        modelStarted = undefined;
      }
      if (modelStarted !== false)
        fail(
          'CONVERSATION_FORK_UNAVAILABLE',
          `${label} 仅支持从当前原生会话的最新一轮之后分支，不支持从历史中间轮次截断分支。`,
        );
    }
    const pendingResumes = this.db
      .prepare(
        `SELECT id, status, request_json FROM agent_sessions
         WHERE project_id=? AND provider=? AND native_session_id IS NULL
           AND status IN ('accepted', 'preparing', 'running', 'unknown')`,
      )
      .all(source.project_id, source.provider);
    for (const row of pendingResumes) {
      const rowId = String(row.id);
      if (rowId === source.id) continue;
      let resumeFrom: unknown;
      try {
        resumeFrom = JSON.parse(String(row.request_json)).resume_from;
      } catch {
        resumeFrom = undefined;
      }
      if (typeof resumeFrom !== 'string' || !knownIds.has(resumeFrom)) continue;
      const status = String(row.status);
      if (this.live.has(rowId) || ['accepted', 'preparing', 'running'].includes(status))
        fail('BUSY', '原会话仍有正在执行的轮次，请等待结束后再从最新位置分支。');
      fail('CONVERSATION_FORK_UNAVAILABLE', `原会话后续轮次结果尚未确认，${label} 仅支持从已确认的原生会话最新位置分支。`);
    }
  }
  private nativeFork(sessionId: string, boundary?: 'after'): NativeForkSpec {
    const source = this.get(sessionId);
    if (source.provider === 'minimax')
      fail('NATIVE_FORK_UNSUPPORTED', 'MiniMax 暂不支持原生会话分支。');
    if (source.provider === 'zcode')
      fail('NATIVE_FORK_UNSUPPORTED', 'ZCode 暂不支持原生会话分支。');
    if ((source.provider === 'antigravity' || source.provider === 'grok') && boundary !== 'after')
      fail(
        'CONVERSATION_FORK_UNAVAILABLE',
        `${source.provider === 'grok' ? 'Grok' : 'Antigravity'} 暂不支持回退或截断历史轮次，无法撤回后续已发送的对话；原会话上下文已保留。`,
      );
    if (!source.native_session_id || !['succeeded', 'failed', 'cancelled'].includes(source.status))
      fail('CONVERSATION_FORK_UNAVAILABLE', '原会话缺少可确认的原生上下文，无法从这里重新发送。');
    if (this.live.has(sessionId)) fail('BUSY', '原消息仍在执行或清理，请稍后重试。');
    if (source.provider === 'antigravity' || source.provider === 'grok') this.assertHeadOnlyAtNativeHead(source);
    const row = this.db
      .prepare('SELECT request_json, runtime_directory FROM agent_sessions WHERE id=?')
      .get(sessionId);
    if (!row) fail('NOT_FOUND', 'Source execution not found.');
    const input = JSON.parse(String(row.request_json)) as SessionInput;
    // Compaction changes the retained context but does not append a replaceable
    // user input. Never ask the native helper to locate the compact command as
    // a prompt; ordinary resend selection must use a real message boundary.
    if (input.control === 'compact' && boundary !== 'after')
      fail('CONVERSATION_FORK_UNAVAILABLE', '上下文压缩不是用户消息，不能作为编辑重发的消息位置。原会话上下文已保留。');
    const artifacts = new Artifacts(this.db);
    const files = (input.attachments ?? []).map(({ artifact_id }) =>
      artifacts.get(artifact_id, source.project_id),
    );
    const snapshot = this.extensions?.sessionSnapshot(sessionId);
    const changes = snapshot ? this.sessionExtensionChanges(sessionId) ?? undefined : undefined;
    const prompt =
      input.prompt +
      sessionAttachmentContext(
        files,
        imageLimitsForProvider(source.provider as Parameters<typeof imageLimitsForProvider>[0]),
      ) +
      (snapshot ? this.extensions!.prompt(snapshot, changes) : '');
    const anchor = sessionForkAnchor(
      this.db,
      sessionId,
      source.provider as 'codex' | 'claude' | 'dsh' | 'antigravity' | 'minimax' | 'zcode' | 'grok',
      source.native_session_id,
      prompt,
      boundary,
    );
    if (!anchor)
      fail(
        'CONVERSATION_FORK_UNAVAILABLE',
        '这条历史消息缺少可确认的原生位置，无法安全地编辑重发。',
      );
    const sourceRuntimeDir =
      typeof row.runtime_directory === 'string' && row.runtime_directory.trim()
        ? row.runtime_directory.trim()
        : undefined;
    const grokUsedRuntimeDir =
      source.provider === 'grok' &&
      sourceRuntimeDir &&
      (source.node_id !== 'local' ||
        !input.native_controls ||
        input.native_controls.permission_mode === 'crossnode_read_only' ||
        input.native_controls.permission_mode === 'read_only');
    return grokUsedRuntimeDir ? { ...anchor, source_cwd: sourceRuntimeDir } : anchor;
  }
  create(input: unknown, host: Host, requestThreadTitle = false) {
    this.assertNewSession?.();
    const requested = sessionRequestSchema.parse(input);
    const contextLinks =
      Number(Boolean(requested.resume_from)) +
      Number(Boolean(requested.fork_from)) +
      Number(Boolean(requested.materialized_fork));
    if (contextLinks > 1)
      fail(
        'INVALID_REQUEST',
        'A turn cannot combine resume_from, fork_from, and materialized_fork at the same time.',
      );
    // Keep the normalized hash of historical requests unchanged. The new default
    // monitoring fields do not change an existing request's execution intent.
    const { auto_renew_grant, idle_warning_ms, ...legacy } = requested;
    const requestHash = hash(
      canonical({
        ...legacy,
        ...(auto_renew_grant ? { auto_renew_grant } : {}),
        ...(idle_warning_ms !== 900000 ? { idle_warning_ms } : {}),
      }),
    );
    const previous = this.db
      .prepare('SELECT id,request_hash FROM agent_sessions WHERE key=? OR id=?')
      .get(requested.idempotency_key, requested.id);
    if (previous) {
      if (previous.request_hash !== requestHash)
        fail('IDEMPOTENCY_CONFLICT', 'Session ID or key is already bound to another intent.');
      return this.get(String(previous.id));
    }
    let agentProfile: AgentRuntimeSnapshot | undefined;
    let inferenceOverride: InferenceOptions | undefined;
    let resumeProviderChange = false;
    let args: SessionInput;
    if ('agent_profile_id' in requested) {
      if (!this.profiles)
        fail('UNSUPPORTED', 'Agent profiles are unavailable in this coordinator.');
      const profile = this.profiles.get(requested.agent_profile_id);
      if (profile.revision !== requested.expected_profile_revision &&
        !this.profiles.matchesExecutionRevision(profile, requested.expected_profile_revision))
        fail(
          'VERSION_CONFLICT',
          'The Agent profile changed. Review the current configuration before starting.',
        );
      const { agent_profile_id, expected_profile_revision, runtime_options, ...task } = requested;
      const contextSource = task.resume_from ?? task.fork_from?.session_id;
      const inherited = contextSource ? this.inferenceOptions.get('session', contextSource) : null;
      const previous = contextSource
        ? this.db
            .prepare('SELECT inference_options_json FROM agent_sessions WHERE id=?')
            .get(contextSource)
        : null;
      const previousOverride = previous?.inference_options_json
        ? inferenceOptionsSchema.parse(JSON.parse(String(previous.inference_options_json)))
        : undefined;
      const options =
        runtime_options ?? (inherited?.revision ? inherited.options : previousOverride);
      inferenceOverride = options;
      const { revision, created_at, updated_at, archived_at, ...base } = profile;
      const effective = agentProfileSchema.parse({
        ...base,
        ...(options?.model === undefined ? {} : { model: options.model ?? undefined }),
        ...(options?.reasoning_effort === undefined
          ? {}
          : { reasoning_effort: options.reasoning_effort ?? undefined }),
        ...(options?.model_provider === undefined
          ? {}
          : { model_provider: options.model_provider ?? undefined }),
        ...(options?.subagent_policy !== undefined
          ? { subagent_policy: options.subagent_policy ?? undefined }
          : {}),
      });
      agentProfile = previewAgentProfile(
        { ...effective, revision, created_at, updated_at, archived_at },
        this.nodes,
      );
      if (options?.auto_compact) {
        const autoCompactRuntime = { ...agentProfile.runtime, auto_compact: options.auto_compact };
        const autoCompactBinding = {
          provider: agentProfile.provider,
          node_id: agentProfile.node_id,
          node_runtime_hash: agentProfile.node_runtime_hash,
          executable: agentProfile.executable,
          executable_args: agentProfile.executable_args,
          model: agentProfile.model,
          runtime: autoCompactRuntime,
        };
        agentProfile = {
          ...agentProfile,
          runtime: autoCompactRuntime,
          runtime_hash: hash(canonical(autoCompactBinding)),
        };
      }
      if (task.swarm_controls) {
        const swarmRuntime = { ...agentProfile.runtime, swarm: task.swarm_controls };
        const swarmBinding = {
          provider: agentProfile.provider,
          node_id: agentProfile.node_id,
          node_runtime_hash: agentProfile.node_runtime_hash,
          executable: agentProfile.executable,
          executable_args: agentProfile.executable_args,
          model: agentProfile.model,
          runtime: swarmRuntime,
        };
        agentProfile = {
          ...agentProfile,
          runtime: swarmRuntime,
          runtime_hash: hash(canonical(swarmBinding)),
        };
      }
      agentProfile.resume_compatibility = buildResumeCompatibility(agentProfile);
      args = sessionSchema.parse({
        ...task,
        provider: profile.provider,
        node_id: profile.node_id,
        model: effective.model,
        local_executable: profile.node_id === 'local' ? agentProfile.executable : undefined,
        local_executable_args: profile.node_id === 'local' ? agentProfile.executable_args : [],
      });
    } else {
      args = requested;
      if (args.provider === 'dsh' || args.provider === 'antigravity' || args.provider === 'minimax' || args.provider === 'zcode' || args.provider === 'grok')
        fail('INVALID_CONFIG', 'This Agent requires a controlled Agent profile.');
    }
    if (requestThreadTitle && args.provider === 'codex') args.request_thread_title = true;
    const targetPlatform = args.node_id === 'local' ? process.platform : (this.nodes.config(args.node_id).remote_platform ?? 'linux');
    if (!providerSupportsPlatform(args.provider, targetPlatform))
      fail('AGENT_PLATFORM_UNSUPPORTED', 'This Agent is not supported on the selected runtime node platform.');
    if (args.node_id !== 'local' && !agentProfile?.executable) {
      const config = this.nodes.config(args.node_id);
      if (
        !(args.provider === 'codex'
          ? config.remote_codex
          : args.provider === 'dsh'
            ? config.remote_dsh
            : args.provider === 'claude'
              ? config.remote_claude
              : args.provider === 'minimax'
                ? config.remote_minimax
                : args.provider === 'zcode'
                  ? config.remote_zcode
                  : args.provider === 'grok'
                    ? config.remote_grok
                    : undefined)
      )
        fail('INVALID_CONFIG', 'This node has no executable configured for the selected Agent.');
    }
    const policyState = this.scheduler.policy();
    const maxQueue = policyState.policy.max_queue;
    const effectiveLimit = policyState.max_active_tasks;
    if (effectiveLimit !== null) {
      if (this.live.size >= Math.max(effectiveLimit, this.scheduler.activeCount) + maxQueue)
        fail('QUEUE_FULL', 'Agent execution queue is full.');
    } else {
      const unadmitted = Math.max(0, this.live.size - this.scheduler.activeCount);
      if (unadmitted >= maxQueue + 64)
        fail('QUEUE_FULL', 'Agent execution queue is full.');
    }
    if (this.externalRuntimeBusy(args.node_id, args.provider))
      fail('BUSY', 'An Agent connection test is using this runtime.');
    if (host.config.workspace.id !== args.project_id)
      fail('SCOPE_DENIED', 'Workspace binding mismatch.');
    if (host.closed || host.maintenance) fail('BUSY', 'Project is closed or being backed up.');
    const grant = host.config.grants.find((g) => g.id === args.grant_id);
    if ((args.control || args.work_mode) && !this.conversationForSession?.(args.id))
      fail('SCOPE_DENIED', 'Session controls require an owned conversation.');
    const legacyPlan = args.work_mode === 'plan' && !(args.provider === 'dsh' && args.dsh_native_plan);
    if (args.dsh_native_plan && args.provider !== 'dsh') fail('INVALID_ARGUMENT', 'Native DSH plan identity requires DSH.');
    if ((args.control || legacyPlan) && grant?.modes.some((mode) => mode !== 'read'))
      fail('SCOPE_DENIED', 'Planning and compaction require a read-only turn grant.');
    if (!grant || grant.session_id !== args.id || host.store.revoked(grant.id))
      fail('SCOPE_DENIED', 'Session needs its own active grant.');
    if (Date.parse(grant.expires_at) <= Date.now())
      fail('GRANT_EXPIRED', 'Session grant has expired.');
    const attachmentInfos = [];
    for (const attachment of args.attachments ?? []) {
      if (!grant.artifact_ids?.includes(attachment.artifact_id))
        fail(
          'SCOPE_DENIED',
          'Every session attachment must be explicitly included in its artifact grant.',
        );
      attachmentInfos.push(new Artifacts(this.db).get(attachment.artifact_id, args.project_id));
    }
    validateSessionAttachments(attachmentInfos, imageLimitsForProvider(args.provider));
    if (args.node_id === 'local') {
      if (!['win32', 'darwin'].includes(process.platform))
        fail('UNSUPPORTED', 'Local Agent sessions currently require Windows or macOS.');
      if (!args.local_executable || !path.isAbsolute(args.local_executable))
        fail('INVALID_CONFIG', 'Local Agent executable must be an absolute path.');
      // Native DSH credentials resolve only inside the asynchronous execution launch.
      if (
        agentProfile &&
        !(
          agentProfile.runtime.native_config?.kind === 'dsh' &&
          agentProfile.runtime.native_config.home
        )
      )
        agentEnvironment(agentProfile.runtime.environment_keys);
    }
    const extensionInput = {
      project_id: args.project_id,
      session_id: args.id,
      provider: args.provider,
      agent_profile_id: agentProfile?.profile_id,
      extension_ids: args.extension_ids,
      disabled_extension_ids: args.disabled_extension_ids,
    };
    // Each turn runs with the current assignment. Without an owner-confirmed hash, an extension
    // that is not ready yet (say, a new MCP still unprobed) is skipped and reported instead of
    // blocking the turn; an exact expected hash always enforces the strict check (even on resume/fork).
    let extensionSnapshot: ExtensionSnapshot | undefined;
    let extensionChanges: ExtensionChanges | undefined;
    if (this.extensions) {
      if (args.expected_extensions_hash) {
        extensionSnapshot = this.extensions.prepare(extensionInput, args.expected_extensions_hash);
      } else {
        const resolved = this.extensions.resolveTurn(extensionInput);
        extensionSnapshot = resolved.snapshot;
        extensionChanges = { added: [], removed: [], updated: [], skipped: resolved.skipped };
      }
    }
    if (!this.extensions && (args.extension_ids?.length || args.expected_extensions_hash))
      fail('UNSUPPORTED', 'Managed extensions are unavailable in this coordinator.');
    let extensionCatalog = extensionSnapshot
      ? this.extensions!.freezeCatalog(extensionSnapshot)
      : undefined;
    let runtimeDirectory =
      args.node_id === 'local'
        ? path.join(host.config.state_dir, 'agent-runs', args.id)
        : (()=>{const config=this.nodes.config(args.node_id);return config.remote_platform==='windows'||path.posix.normalize(config.remote_root)!==config.remote_root
          ?config.remote_root:executionRuntimeRoot(config.remote_root,config.execution_user??config.username);})() +
          '/session-' +
          args.id +
          '-' +
          randomBytes(6).toString('hex');
    const contextSource =
      args.resume_from ?? args.fork_from?.session_id ?? args.materialized_fork?.source_session_id;
    const sessionConversationId = this.conversationForSession?.(args.id);
    const dshRemotePlatform =
      args.node_id !== 'local'
        ? (this.nodes.config(args.node_id).remote_platform ?? 'linux')
        : undefined;
    if (!contextSource && agentProfile && !args.control && !args.native_goal) {
      if (sessionConversationId) runtimeDirectory = this.conversationRuntimes.freshConversationDirectory(
        sessionConversationId, agentProfile, args.native_controls, 'fresh',undefined,args.id) ?? runtimeDirectory;
    }
    if (
      !contextSource &&
      sessionConversationId &&
      agentProfile?.provider === 'dsh' &&
      agentProfile.runtime.dsh &&
      !agentProfile.runtime.swarm?.ephemeral_dsh_home
    ) {
      // Give each DSH conversation its own isolated DSH home under its stable
      // runtimeDirectory so concurrent conversations on the same profile do not
      // serialize on the profile's shared dsh.home or evict each other's warm workers.
      agentProfile = withConversationDshHome(
        agentProfile,
        conversationDshHomePath(runtimeDirectory, args.node_id, dshRemotePlatform),
      );
    }
    if (contextSource) {
      const parent = this.get(contextSource);
      let independentFork = false;
      if (args.fork_from) {
        const swarmFork = Boolean(this.swarmForkAllowed?.(args.id, contextSource));
        if (
          !agentProfile ||
          (!swarmFork && !conversationForkSourceAllowed(this.db, args.id, contextSource))
        )
          fail('SCOPE_DENIED', 'Native fork source must belong to this conversation or its inherited history.');
        independentFork =
          swarmFork ||
          !!this.db.prepare(`SELECT 1 FROM conversation_turns source
          JOIN conversation_turns target ON target.id=?
          WHERE source.id=? AND source.conversation_id<>target.conversation_id`).get(args.id, contextSource);
        this.nativeFork(contextSource, args.fork_from.boundary);
      } else if (args.materialized_fork) {
        if (!agentProfile || !conversationForkSourceAllowed(this.db, args.id, contextSource))
          fail('SCOPE_DENIED', 'Materialized fork source must belong to this conversation or its inherited history.');
        if (args.materialized_fork.native_session_id === parent.native_session_id)
          fail('NATIVE_SESSION_MISMATCH', 'Materialized fork must use a distinct native session.');
        independentFork = true;
        runtimeDirectory = args.materialized_fork.runtime_directory;
      }
      // The resumed context keeps going with the current extensions; what changed since the
      // previous prompt turn is reported, not enforced. Compaction turns do not send a prompt
      // or use tools, so they neither announce nor consume extension changes.
      if (this.extensions && extensionSnapshot && extensionCatalog) {
        if (args.control === 'compact') {
          extensionChanges = undefined;
        } else {
          const baselineSessionId = this.resolveExtensionBaselineSessionId({
            resume_from: args.resume_from,
            fork_from: args.fork_from,
            materialized_fork: args.materialized_fork,
          });
          if (baselineSessionId) {
            const resumed = this.extensions.resumeSnapshot(
              extensionInput,
              baselineSessionId,
              { snapshot: extensionSnapshot, catalog: extensionCatalog, skipped: extensionChanges?.skipped },
            );
            extensionSnapshot = resumed.snapshot;
            extensionCatalog = resumed.catalog;
            extensionChanges = resumed.changes;
          }
        }
      }
      const previousProfile = this.resumeSnapshot(contextSource, parent.agent_profile);
      if (
        !independentFork &&
        sessionConversationId &&
        agentProfile?.provider === 'dsh' &&
        agentProfile.runtime.dsh &&
        !agentProfile.runtime.swarm?.ephemeral_dsh_home &&
        previousProfile?.runtime.dsh?.home
      ) {
        const savedParentDir = this.db
          .prepare('SELECT runtime_directory FROM agent_sessions WHERE id=?')
          .get(contextSource)?.runtime_directory;
        if (
          typeof savedParentDir === 'string' &&
          sameDshHomePath(
            previousProfile.runtime.dsh.home,
            conversationDshHomePath(savedParentDir, args.node_id, dshRemotePlatform),
            args.node_id,
            dshRemotePlatform,
          )
        ) {
          agentProfile = withConversationDshHome(agentProfile, previousProfile.runtime.dsh.home);
        }
      }
      // Older sessions may only carry the node hash in agent_sessions.
      const binding = args.node_id !== 'local'
        ? this.db.prepare('SELECT node_runtime_hash FROM agent_sessions WHERE id=?').get(contextSource)
        : undefined;
      const recordedNodeHash =
        previousProfile?.node_runtime_hash ??
        (typeof binding?.node_runtime_hash === 'string' ? binding.node_runtime_hash : undefined);
      const resumeNode = this.resumeNodeBinding(args, parent.node_snapshot, recordedNodeHash);
      resumeProviderChange = explicitDshProviderChange(previousProfile, agentProfile,
        'agent_profile_id' in requested ? requested.runtime_options?.model_provider : undefined);
      const compatibility = compareRuntimeCompatibility(previousProfile, agentProfile, {
        allowInferenceChange: 'agent_profile_id' in requested && inferenceOverride !== undefined,
        allowProviderChange: resumeProviderChange,
        nodes: resumeNode,
      });
      const allowExecutableUpdate =
        compatibility.reason === 'RUNTIME_CHANGED' &&
        sameRuntimeAfterCodexUpdate(
          previousProfile,
          agentProfile,
          'agent_profile_id' in requested && inferenceOverride !== undefined,
        );
      if (
        !compatibility.compatible &&
        compatibility.reason !== 'DSH_EVIDENCE_REQUIRED' &&
        !allowExecutableUpdate
      )
        fail(
          'AGENT_PROFILE_CHANGED',
          '会话配置发生变化，无法自动续接：' +
            compatibilityChanges(compatibility.changed_fields) +
            '。请确认当前 Agent、账号及运行位置。',
        );
      if (
        parent.project_id !== args.project_id ||
        parent.node_id !== args.node_id ||
        parent.provider !== args.provider ||
        !parent.native_session_id ||
        !['succeeded', 'failed', 'cancelled'].includes(String(parent.status))
      )
        fail(
          'SCOPE_DENIED',
          'Resume requires a known completed session on the same project, provider and node.',
        );
      if (resumeNode) {
        if (!nodeRuntimeMatches(
          { node_id: args.node_id, node_runtime_hash: binding?.node_runtime_hash as string | undefined },
          resumeNode.previous, resumeNode.current, args.provider, { allowHostKeyRotation: resumeNode.allowHostKeyRotation },
        ))
          fail(
            'NODE_CONFIG_CHANGED',
            'The server identity or runtime paths changed since this session. Start a new session or restore the original node configuration.',
          );
      }
      // Separate conversations own separate resident workers and their control files.
      // Native fork lookup uses the unchanged provider home, not this transport directory.
      if (!independentFork) {
        const saved = this.db
          .prepare('SELECT runtime_directory FROM agent_sessions WHERE id=?')
          .get(contextSource)?.runtime_directory;
        if (typeof saved !== 'string')
          fail(
            'STATE_UNKNOWN',
            'This earlier session has no recorded runtime directory; it cannot be safely resumed.',
          );
        runtimeDirectory = saved;
      }
      if ([...this.live.values()].some((s) => s.runtimeDirectory === runtimeDirectory))
        fail('BUSY', 'Another turn is using this native session runtime.');
      if (
        args.resume_from &&
        !args.fork_from &&
        !args.materialized_fork &&
        agentProfile &&
        !args.control &&
        !args.native_goal
      ) {
        const conversationId = this.conversationForSession?.(args.id);
        if (conversationId && !this.conversationRuntimes.hasAliveResident?.(conversationId)) {
          let hasRetainedDurable = false;
          if (args.node_id !== 'local') {
            try {
              hasRetainedDurable = Boolean(
                this.retainedDurableRuntime(conversationId, args.node_id, runtimeDirectory),
              );
            } catch {
              hasRetainedDurable = true;
            }
          }
          if (!hasRetainedDurable) {
            runtimeDirectory =
              this.conversationRuntimes.freshConversationDirectory(
                conversationId,
                agentProfile,
                args.native_controls,
                'resume',
                {source:args.resume_from,native:parent.native_session_id,directory:runtimeDirectory},args.id,
              ) ?? runtimeDirectory;
          }
        }
      }
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        'INSERT INTO agent_sessions(id,project_id,node_id,grant_id,provider,key,request_hash,request_json,status,native_session_id,result_json,created_at,updated_at,runtime_directory) VALUES(?,?,?,?,?,?,?,?,?,NULL,NULL,?,?,?)',
      )
      .run(
        args.id,
        args.project_id,
        args.node_id,
        args.grant_id,
        args.provider,
        args.idempotency_key,
        requestHash,
        JSON.stringify(args),
        'accepted',
        now,
        now,
        runtimeDirectory,
      );
    if (inferenceOverride !== undefined)
      this.db
        .prepare('UPDATE agent_sessions SET inference_options_json=? WHERE id=?')
        .run(JSON.stringify(inferenceOverride), args.id);
    this.event(args.id, 'session.accepted', {
      project_id: args.project_id,
      node_id: args.node_id,
      provider: args.provider,
      agent_profile_id: agentProfile?.profile_id ?? null,
      agent_profile_revision: agentProfile?.profile_revision ?? null,
    });
    if (agentProfile)
      this.db
        .prepare('UPDATE agent_sessions SET agent_profile_json=? WHERE id=?')
        .run(JSON.stringify(agentProfile), args.id);
    if (extensionSnapshot) {
      if (args.control === 'compact') extensionChanges = undefined;
      const recordedChanges =
        extensionChanges && hasExtensionChanges(extensionChanges) ? extensionChanges : null;
      this.extensions!.storeSession(args.id, extensionSnapshot, extensionCatalog);
      if (recordedChanges) {
        this.db
          .prepare('UPDATE agent_sessions SET extension_changes_json=? WHERE id=?')
          .run(JSON.stringify(recordedChanges), args.id);
      }
      this.event(args.id, 'extensions.bound', this.extensions!.summary(extensionSnapshot, recordedChanges));
      if (recordedChanges) {
        const resumedFrom = contextSource
          ? this.resolveExtensionBaselineSessionId({
              resume_from: args.resume_from,
              fork_from: args.fork_from,
            })
          : null;
        this.event(args.id, 'extensions.changed', {
          resumed_from: resumedFrom,
          ...recordedChanges,
        });
      }
    }
    if (args.node_id !== 'local') {
      const config = this.nodes.config(args.node_id);
      this.db
        .prepare('UPDATE agent_sessions SET node_runtime_hash=?,node_snapshot_json=? WHERE id=?')
        .run(nodeRuntimeHash(config), JSON.stringify(publicNodeConfig(config)), args.id);
    }
    let resolve!: () => void;
    const done = new Promise<void>((r) => (resolve = r));
    const state: Live = {
      status: 'accepted',
      activity: { ...activityHint('queued', 'lifecycle'), updated_at: now },
      nativeActivity: activityHint('queued', 'lifecycle'),
      hostActivity: null,
      responseEnded: false,
      queueAbort: new AbortController(),
      cancelled: false,
      done,
      resolve,
      host,
      node_id: args.node_id,
      grant_id: args.grant_id,
      runtimeDirectory,
      last_activity_at: now,
      activityTick: performance.now(),
      lastHostEvent: 0,
      inactivity_warning: false,
      waiting_for_approval: false,
      waiting_for_input: false,
      active_tool: false,
      stop_reason: null,
      resumeInferenceChange: 'agent_profile_id' in requested && inferenceOverride !== undefined,
      resumeProviderChange,
    };
    this.live.set(args.id, state);
    const submission = this.sendAdmission.get(args.id);
    const timing = submission && submission.conversation === sessionConversationId ? {
      queue_ms: Math.round(submission.started - submission.receivedAt),
      preflight_ms: Math.round(submission.ready - submission.started),
      admission_wait_ms: Math.round(submission.admitted - submission.ready),
      persist_ms: Math.round(performance.now() - submission.admitted),
      total_ms: Math.round(performance.now() - submission.receivedAt),
    } : undefined;
    this.event(args.id, 'session.activity', timing ? {...state.activity, submission:timing} : state.activity);
    const stopHostActivity = host.store.subscribeActivity(args.grant_id, () => {
      if (this.live.get(args.id) === state && !host.closed)
        this.refreshActivity(args.id, state, true);
    });
    const stopWithHost = async () => {
      state.cancelled = true;
      state.queueAbort.abort();
      state.stop_reason = 'host_closed';
      host.store.revoke(state.grant_id, 'host_closed');
      void this.onSessionClosed?.(args.id);
      await this.extensions?.closeSession(args.id, false, true);
      state.stop?.();
      await done;
    };
    host.shutdownHooks.add(stopWithHost);
    void this.launch(args, host, state, agentProfile, extensionSnapshot, extensionChanges).finally(async () => {
      if (sessionConversationId)
        await this.conversationRuntimes.releaseUnconsumedReservation?.(sessionConversationId,args.id).catch(()=>{});
      stopHostActivity();
      host.shutdownHooks.delete(stopWithHost);
      this.live.delete(args.id);
      try {
        this.event(args.id, 'session.cleaned_up', {});
        if(this.durableCancellationPending(args.id)){
          const saved=this.db.prepare('SELECT record_json FROM session_durable_turns WHERE session_id=?').get(args.id)!;
          this.onDurableCancellationRequested?.(durableTurnSchema.parse(JSON.parse(String(saved.record_json))));
        }
      } finally {
        resolve();
      }
    });
    return this.get(args.id);
  }
  private async launch(
    args: SessionInput,
    host: Host,
    state: Live,
    agentProfile?: AgentRuntimeSnapshot,
    extensionSnapshot?: ExtensionSnapshot,
    extensionChanges?: ExtensionChanges,
  ) {
    let release: undefined | (() => void);
    let entered = false;
    let queueMonitor: ReturnType<typeof setInterval> | undefined;
    let activeCheckoutLease:
      | { physical_key: string; checkout_id: string; lease_epoch: number }
      | undefined;
    try {
      // A session accepted and owned by this manager remains authorized through
      // queueing and execution. Legacy auto_renew_grant is retained only in the
      // immutable request identity; it does not make an owned turn time-limited.
      host.startSessionAuthority(args.grant_id, args.id);
      const turnGrant = host.config.grants.find((g) => g.id === args.grant_id);
      const boundCheckoutId = turnGrant?.checkout?.id ?? PRIMARY_CHECKOUT_ID;
      const isWriter = !!turnGrant?.modes.some((m) => m !== 'read');
      if (boundCheckoutId === PRIMARY_CHECKOUT_ID) {
        await host.checkouts.ensurePrimary();
      }
      const initialCheckoutRecord = host.checkouts.getOptional(boundCheckoutId);
      if (
        boundCheckoutId !== PRIMARY_CHECKOUT_ID &&
        (!initialCheckoutRecord ||
          (initialCheckoutRecord.status !== 'ready' &&
            initialCheckoutRecord.status !== 'ready_degraded'))
      ) {
        fail('CHECKOUT_UNAVAILABLE', `Checkout "${boundCheckoutId}" is unavailable.`);
      }
      const exclusiveWrite = requiresExclusiveCheckoutLease({
        writer: isWriter,
        checkout_id: boundCheckoutId,
        primary_write_policy: this.primaryWritePolicy?.(args.project_id),
      });
      queueMonitor = setInterval(() => {
        try {
          if (host.closed || host.store.revoked(args.grant_id))
            fail('GRANT_REVOKED', 'Queued session authorization ended.');
          host.assertSessionAuthority(args.grant_id, args.id);
        } catch (error) {
          state.stop_reason = publicError(error).code.toLowerCase();
          state.queueAbort.abort();
        }
      }, 1000);
      if (args.node_id !== 'local') {
        this.startup(args.id, state, 'connecting_node');
        this.event(args.id, 'connection.preparing', { node_id: args.node_id, automatic: true });
        if (this.prepareNode) await this.prepareNode(args.node_id, state.queueAbort.signal);
        else await this.nodes.ensureConnected(args.node_id, state.queueAbort.signal);
      } else await this.prepareNode?.('local', state.queueAbort.signal);
      release = await this.scheduler.acquire(
        {
          id: args.id,
          project_id: args.project_id,
          node_id: args.node_id,
          provider: args.provider,
          // Profiles describe configuration; independent Codex/Claude processes
          // only share a runtime when they use the same session directory.
          runtime: args.provider === 'dsh'
            ? 'dsh:' +
              (agentProfile?.runtime.swarm?.ephemeral_dsh_home ??
                agentProfile?.runtime.dsh?.home ??
                agentProfile?.profile_id ??
                state.runtimeDirectory)
            : args.provider + ':' + state.runtimeDirectory,
          priority:
            args.scheduling_priority ??
            (args.swarm_controls
              ? args.swarm_controls.role === 'coordinator'
                ? 'P1'
                : 'P3'
              : 'P0'),
          ...(args.swarm_id ? { swarm_id: args.swarm_id } : {}),
          ...(args.swarm_controls?.role === 'worker' ? { is_swarm_worker: true } : {}),
          ...(args.swarm_max_active_workers !== undefined
            ? { swarm_max_active_workers: args.swarm_max_active_workers }
            : {}),
          ...(initialCheckoutRecord && exclusiveWrite && this.checkoutLeases
            ? {
                checkout_physical_key: initialCheckoutRecord.physical_key,
                checkout_access: 'write' as const,
                tryClaimCheckoutLease: () => {
                  if (
                    state.cancelled ||
                    state.stop_reason ||
                    host.closed ||
                    host.store.revoked(args.grant_id)
                  ) {
                    state.queueAbort.abort();
                    return {
                      ok: false as const,
                      reason: 'GRANT_REVOKED',
                      source: 'checkout_fenced' as const,
                    };
                  }
                  const latestRecord = host.checkouts.getOptional(boundCheckoutId);
                  if (
                    !latestRecord ||
                    (latestRecord.status !== 'ready' && latestRecord.status !== 'ready_degraded')
                  ) {
                    return {
                      ok: false as const,
                      reason: 'CHECKOUT_UNAVAILABLE',
                      source: 'checkout_fenced' as const,
                    };
                  }
                  const claimed = this.checkoutLeases!.tryAcquire({
                    physical_checkout_key: latestRecord.physical_key,
                    project_id: args.project_id,
                    checkout_id: latestRecord.checkout_id,
                    checkout_generation: latestRecord.generation,
                    owner_kind: 'session',
                    owner_id: args.id,
                  });
                  if (!claimed.ok) {
                    return {
                      ok: false as const,
                      reason: claimed.reason,
                      source: 'checkout_write_lease' as const,
                      holder: {
                        owner_kind: claimed.holder.owner_kind,
                        owner_id: claimed.holder.owner_id,
                        checkout_id: claimed.holder.checkout_id,
                        lease_state: claimed.holder.state,
                        drain_reason: claimed.holder.drain_reason,
                        since: claimed.holder.acquired_at,
                      },
                    };
                  }
                  try {
                    if (turnGrant?.checkout) {
                      host.bindSessionCheckoutLeaseEpoch(
                        args.grant_id,
                        args.id,
                        claimed.lease.lease_epoch,
                      );
                    } else {
                      host.checkouts.recordLeaseEpoch(
                        latestRecord.physical_key,
                        claimed.lease.lease_epoch,
                      );
                    }
                  } catch (error) {
                    this.checkoutLeases!.completeRelease(latestRecord.physical_key, args.id, {
                      grant_revoked: true,
                      host_quiescent: true,
                      worker_stopped_or_reconciled: true,
                    });
                    const code = publicError(error).code;
                    if (!state.stop_reason) state.stop_reason = code.toLowerCase();
                    state.queueAbort.abort();
                    return {
                      ok: false as const,
                      reason: code,
                      source: 'checkout_fenced' as const,
                    };
                  }
                  activeCheckoutLease = {
                    physical_key: latestRecord.physical_key,
                    checkout_id: latestRecord.checkout_id,
                    lease_epoch: claimed.lease.lease_epoch,
                  };
                  return { ok: true as const, lease_epoch: claimed.lease.lease_epoch };
                },
              }
            : initialCheckoutRecord
              ? {
                  checkout_physical_key: initialCheckoutRecord.physical_key,
                  checkout_access: 'read' as const,
                }
              : {}),
        },
        state.queueAbort.signal,
        (reason) => {
          this.startup(args.id, state, 'queued');
          this.event(args.id, 'session.queued', { reason, model_started: false });
        },
      );
      if (state.cancelled || state.stop_reason || host.closed || host.store.revoked(args.grant_id))
        fail('GRANT_REVOKED', 'Session stopped before admission.');
      if (args.node_id !== 'local') {
        this.startup(args.id, state, 'connecting_node');
        this.event(args.id, 'connection.preparing', { node_id: args.node_id, automatic: true });
        await this.nodes.ensureConnected(args.node_id, state.queueAbort.signal);
        const binding = this.db
          .prepare('SELECT node_runtime_hash FROM agent_sessions WHERE id=?')
          .get(args.id);
        if (nodeRuntimeHash(this.nodes.config(args.node_id)) !== binding?.node_runtime_hash)
          fail('NODE_CONFIG_CHANGED', 'Node changed while the session waited.');
      }
      clearInterval(queueMonitor);
      queueMonitor = undefined;
      if (this.externalRuntimeBusy(args.node_id, args.provider))
        fail('BUSY', 'An Agent connection test acquired this runtime.');
      if (agentProfile?.provider === 'dsh' && agentProfile.runtime.native_config?.kind === 'dsh') {
        await this.prepareResumeCompatibility(args, state, agentProfile);
        if (
          state.cancelled ||
          state.stop_reason ||
          host.closed ||
          host.store.revoked(args.grant_id)
        )
          fail('GRANT_REVOKED', 'Session stopped during compatibility preparation.');
      }
      entered = true;
      await this.launchAdmitted(args, host, state, agentProfile, extensionSnapshot, extensionChanges);
    } catch (error) {
      const status = this.get(args.id).status;
      if (!['succeeded', 'failed', 'cancelled', 'unknown'].includes(status))
        this.finish(args.id, state.cancelled ? 'cancelled' : 'failed', {
          error: publicError(error),
          model_started: false,
        });
      else this.event(args.id, 'cleanup.incomplete', { error: publicError(error) });
    } finally {
      clearInterval(queueMonitor);
      host.endSessionAuthority(
        args.grant_id,
        args.id,
        state.stop_reason === 'host_closed'
          ? 'host_closed'
          : state.cancelled
            ? 'session_cancelled'
            : 'session_finished',
      );
      if (!entered) {
        host.store.revoke(
          args.grant_id,
          state.stop_reason === 'host_closed'
            ? 'host_closed'
            : state.cancelled
              ? 'session_cancelled'
              : 'session_finished',
        );
        void this.onSessionClosed?.(args.id);
        await this.extensions?.closeSession(args.id);
      }
      if (activeCheckoutLease && this.checkoutLeases) {
        const finalStatus = this.get(args.id).status;
        const terminalStopped = ['succeeded', 'failed', 'cancelled'].includes(finalStatus);
        const grantRevoked = host.store.revoked(args.grant_id) || host.closed || terminalStopped;
        // Only an in-flight Crossnode mutation keeps the checkout busy. A
        // background command (dev server, watcher) outliving its turn must not
        // pin the lease, otherwise the conversation's own next turn would queue
        // behind it forever.
        const hostQuiescent = host.closed || !host.isCheckoutBusy(activeCheckoutLease.checkout_id);
        const outcome = this.checkoutLeases.completeRelease(activeCheckoutLease.physical_key, args.id, {
          grant_revoked: grantRevoked,
          host_quiescent: hostQuiescent,
          worker_stopped_or_reconciled: terminalStopped,
        });
        // A draining lease is retried by the sweeper once its proofs settle;
        // remember the Host so quiescence is checked against the real checkout.
        if (!outcome.released)
          this.drainingLeaseHosts.set(
            this.leaseKey(activeCheckoutLease.physical_key, args.id),
            host,
          );
      }
      release?.();
    }
  }
  /** A separate migration record preserves the original execution snapshot and its hash. */
  private resumeSnapshot(sessionId: string, snapshot: AgentRuntimeSnapshot | null | undefined) {
    if (!snapshot || snapshot.resume_compatibility?.dsh) return snapshot;
    if (
      snapshot.resume_compatibility &&
      !compareRuntimeCompatibility(snapshot, snapshot).compatible
    )
      return snapshot;
    const row = this.db
      .prepare(
        'SELECT runtime_hash,evidence_json FROM session_resume_compatibility WHERE session_id=?',
      )
      .get(sessionId);
    if (row?.runtime_hash === snapshot.runtime_hash) {
      try {
        return { ...snapshot, resume_compatibility: JSON.parse(String(row.evidence_json)) };
      } catch {
        fail('AGENT_PROFILE_CHANGED', '保存的续接凭据无效，请检查当前会话配置。');
      }
    }
    return snapshot;
  }

  private resumeNodeBinding(
    args: Pick<SessionInput, 'node_id' | 'provider'>,
    previous: unknown,
    recordedHash: string | null | undefined,
  ) {
    if (args.node_id === 'local') return undefined;
    const current = this.nodes.config(args.node_id);
    const allowHostKeyRotation = this.nodes.isConfirmedHostKeyRotation?.(
      args.node_id, recordedHash, { current, provider: args.provider },
    ) ?? false;
    return { previous, current, allowHostKeyRotation };
  }

  private async prepareResumeCompatibility(
    args: SessionInput,
    state: Live,
    current: AgentRuntimeSnapshot,
  ) {
    const parentId =
      args.resume_from ?? args.fork_from?.session_id ?? args.materialized_fork?.source_session_id;
    const previous = parentId
      ? (this.resumeSnapshot(parentId, this.get(parentId).agent_profile) ?? undefined)
      : undefined;
    const evidence = await readRuntimeResumeEvidence(
      current,
      previous,
      this.nodes,
      state.queueAbort.signal,
    );
    state.queueAbort.signal.throwIfAborted();
    current.resume_compatibility = buildResumeCompatibility(current, evidence.current);
    if (previous) {
      if (!evidence.previous)
        fail(
          'AGENT_PROFILE_CHANGED',
          '无法核实旧会话的调用配置，尚未启动模型。可检查 Agent 配置后重试，或选择新上下文。',
        );
      const result = compareRuntimeCompatibility(previous, current, {
        allowInferenceChange: state.resumeInferenceChange,
        allowProviderChange: state.resumeProviderChange,
        dshEvidence: { previous: evidence.previous, current: evidence.current },
        // Recheck the confirmed revision chain now, not the pre-read decision.
        nodes: this.resumeNodeBinding(args, this.get(parentId!).node_snapshot, previous.node_runtime_hash),
      });
      if (!result.compatible)
        fail(
          'AGENT_PROFILE_CHANGED',
          '当前会话的调用配置已改变：' +
            compatibilityChanges(result.changed_fields) +
            '。尚未启动模型，请确认后重试或选择新上下文。',
        );
      // Metadata only: no messages, pins, account settings or original snapshots are rewritten.
      this.db
        .prepare(
          'INSERT OR REPLACE INTO session_resume_compatibility(session_id,runtime_hash,evidence_json) VALUES(?,?,?)',
        )
        .run(
          parentId!,
          previous.runtime_hash,
          JSON.stringify(buildResumeCompatibility(previous, evidence.previous)),
        );
      this.event(args.id, 'session.compatibility', {
        version: 1,
        previous_session_id: parentId,
        status: 'compatible',
        reason: result.reason,
        original_context_preserved: true,
      });
      if (state.resumeProviderChange && evidence.previous.route !== evidence.current.route)
        this.event(args.id, 'session.provider_changed', {
          previous_session_id: parentId,
          previous_route: evidence.previous.route,
          route: evidence.current.route,
          previous_model: evidence.previous.model,
          model: evidence.current.model,
          selection: 'explicit_owner',
          original_context_preserved: true,
          same_account_asserted: false,
        });
    }
    this.db
      .prepare('UPDATE agent_sessions SET agent_profile_json=? WHERE id=?')
      .run(JSON.stringify(current), args.id);
  }
  private async launchAdmitted(
    args: SessionInput,
    host: Host,
    state: Live,
    agentProfile?: AgentRuntimeSnapshot,
    extensionSnapshot?: ExtensionSnapshot,
    extensionChanges?: ExtensionChanges,
  ) {
    const dshLeaseId =
      args.provider === 'dsh' && args.node_id === 'local'
        ? randomBytes(24).toString('hex')
        : undefined;
    let monitor: ReturnType<typeof setInterval> | undefined;
    let cleanup = async () => {},
      started = false,
      exit: number | null = null,
      final: { kind: string; status?: string; native_session_id?: string | null } | null = null,
      runnerError = false;
    let modelStarted: boolean | undefined;
    let commandError:
      { code: string; message: string; phase: string; underlying_code?: string; subcode?: string; usage_limit?: unknown } | undefined;
    let runtimeCleanupUnconfirmed = false;
    let transportDiagnostic: ReturnType<typeof readRuntimeTransportDiagnostic>;
    let activeWorkspaceRoot: string | undefined;
    let buffer = '',
      stderr = '';
    const decoder = new StringDecoder('utf8');
    const outputImages = new SessionImageOutputs({
      host,
      artifacts: new Artifacts(this.db),
      nodes: this.nodes,
      nodeId: args.node_id,
      directory: state.runtimeDirectory,
      signal: state.queueAbort.signal,
      publish: (image) => this.event(args.id, 'image.updated', { image }),
    });
    let lastActivityPersist = 0;
    const executionClock = new ApprovalAwareClock();
    executionClock.sample(performance.now(), false, false);
    const activity = () => {
      state.last_activity_at = new Date().toISOString();
      state.activityTick = performance.now();
      if (Date.now() - lastActivityPersist >= 1000) {
        this.db
          .prepare('UPDATE agent_sessions SET last_activity_at=? WHERE id=?')
          .run(state.last_activity_at, args.id);
        lastActivityPersist = Date.now();
      }
      if (state.inactivity_warning) {
        state.inactivity_warning = false;
        this.event(args.id, 'session.activity_resumed', { message: '重新观察到会话活动。' });
      }
    };
    const tick = () => {
      if (state.cancelled || state.stop_reason || host.closed) return;
      try {
        if (extensionSnapshot) this.extensions!.registry.validateSnapshot(extensionSnapshot);
        if (!state.durableCompactDisconnected) host.assertSessionAuthority(args.grant_id, args.id);
        const sequence = Number(
          host.store.db
            .prepare('SELECT seq FROM events WHERE grant_id=? ORDER BY seq DESC LIMIT 1')
            .get(args.grant_id)?.seq ?? 0,
        );
        this.refreshActivity(args.id, state, true);
        const waitingForOwner = state.waiting_for_approval || state.waiting_for_input;
        const elapsed = executionClock.sample(
          performance.now(),
          waitingForOwner,
          started,
        );
        if (
          started &&
          !waitingForOwner &&
          args.timeout_ms !== null &&
          elapsed >= args.timeout_ms
        ) {
          state.stop_reason = 'timeout';
          this.event(args.id, 'session.execution_timeout', {
            timeout_ms: args.timeout_ms,
            approval_wait_excluded: true,
            user_input_wait_excluded: true,
          });
          state.stop?.();
          return;
        }
        if (sequence !== state.lastHostEvent) {
          state.lastHostEvent = sequence;
          activity();
        }
        if (waitingForOwner || state.active_tool || state.imageTransferActivity) {
          // Pause the reminder clock without pretending that a new model event
          // arrived every second while a tool or user decision was pending.
          state.activityTick = performance.now();
        } else if (
          args.idle_warning_ms !== null &&
          !state.inactivity_warning &&
          performance.now() - state.activityTick >= args.idle_warning_ms
        ) {
          state.inactivity_warning = true;
          this.event(args.id, 'session.inactivity_warning', {
            message: '一段时间没有观察到新活动，会话继续运行。请检查是否在思考或等待外部结果。',
            last_activity_at: state.last_activity_at,
            threshold_ms: args.idle_warning_ms,
          });
        }
      } catch (error) {
        state.stop_reason = publicError(error).code.toLowerCase();
        void this.onSessionClosed?.(args.id);
        void this.extensions?.closeSession(args.id);
        host.store.revoke(args.grant_id, 'authorization_invalid');
        this.event(args.id, 'session.authorization_stopped', {
          error: publicError(error),
          stop_reason: state.stop_reason,
        });
        state.stop?.();
      }
    };
    const collect = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
      activity();
      if (stream === 'stderr') {
        stderr = (stderr + chunk.toString('utf8')).slice(0, 65536);
        return;
      }
      buffer += decoder.write(chunk);
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (Buffer.byteLength(line) > 2 * 1024 * 1024) {
          runnerError = true;
          state.stop_reason = 'output_frame_limit';
          state.stop?.();
          return;
        }
        let native: Record<string, unknown>;
        try {
          native = JSON.parse(line);
        } catch {
          continue;
        }
        if (native.method === 'crossnode/dashboard') {
          try {
            this.onDashboard?.(args.id, native.params);
          } catch {
            /* Optional telemetry. */
          }
          continue;
        }
        if (native.method === 'crossnode/imageOutput') {
          outputImages.accept(native.params);
          continue;
        }
        if (native.type === 'crossnode.transport_lost' && !transportDiagnostic)
          transportDiagnostic = readRuntimeTransportDiagnostic(native);
        const anchor=args.provider==='claude'?readClaudePromptAnchor(native):args.provider==='codex'?readCodexPromptAnchor(native):args.provider==='antigravity'?readAntigravityPromptAnchor(native):args.provider==='minimax'?readMinimaxPromptAnchor(native):args.provider==='zcode'?readZcodePromptAnchor(native):args.provider==='grok'?readGrokPromptAnchor(native):undefined;
        const retained=args.provider==='claude'||args.provider==='codex'||args.provider==='antigravity'||args.provider==='minimax'||args.provider==='zcode'||args.provider==='grok'?retainedRuntimeContext(native,args.provider):undefined;
        const context=anchor??retained;
        const event = context?{kind:'session.context_confirmed',native_session_id:context.native_session_id}:
          args.provider === 'codex'
            ? this.codexSessionEvent(args,native)
            : args.provider === 'dsh'
              ? normalizeDshEvent(native)
              : args.provider === 'antigravity'
                ? normalizeAntigravityEvent(native)
                : args.provider === 'minimax'
                  ? normalizeMinimaxEvent(native)
                  : args.provider === 'zcode'
                    ? normalizeZcodeEvent(native)
                    : args.provider === 'grok'
                      ? normalizeGrokEvent(native)
                      : this.normalizeOwnedClaudeEvent(args.id,native);
        if (event.kind !== 'title' && 'native_session_id' in event && event.native_session_id) {
          if(args.provider==='claude' || args.provider==='codex' || args.provider==='antigravity' || args.provider==='minimax' || args.provider==='zcode' || args.provider==='grok') {
            const saved=this.db.prepare('SELECT native_session_id FROM agent_sessions WHERE id=?').get(args.id)?.native_session_id;
            const prior = args.resume_from
              ? this.db.prepare('SELECT native_session_id FROM agent_sessions WHERE id=?').get(args.resume_from)?.native_session_id
              : args.materialized_fork?.native_session_id;
            const source = args.fork_from
              ? this.db.prepare('SELECT native_session_id FROM agent_sessions WHERE id=?').get(args.fork_from.session_id)?.native_session_id
              : args.materialized_fork
                ? this.db.prepare('SELECT native_session_id FROM agent_sessions WHERE id=?').get(args.materialized_fork.source_session_id)?.native_session_id
                : undefined;
            if(saved&&saved!==event.native_session_id || prior&&prior!==event.native_session_id ||
                source&&source===event.native_session_id || retained&&retained.command_id!==args.id) {
              runnerError=true;state.stop_reason='native_session_mismatch';
              commandError={code:'NATIVE_SESSION_MISMATCH',message:'Native context evidence conflicts with this conversation.',phase:'observing_output'};
              state.stop?.();return;
            }
          }
          this.db
            .prepare('UPDATE agent_sessions SET native_session_id=? WHERE id=?')
            .run(event.native_session_id, args.id);
        }
        if (event.kind === 'turn.finished') {
          final = event;
          state.responseEnded = true;
          const terminal = event as { status?: unknown; error?: { code?: unknown; subcode?: unknown; message?: unknown; usage_limit?: unknown } };
          const nativeError = terminal.error?.code;
          if (((args.provider==='claude'||args.provider==='antigravity'||args.provider==='minimax'||args.provider==='zcode'||args.provider==='grok')&&terminal.status==='failed'||args.provider==='codex'&&['failed','cancelled'].includes(String(terminal.status))) && !commandError &&
              typeof nativeError === 'string' && typeof terminal.error?.message === 'string')
            commandError = {
              code: nativeError,
              message: terminal.error.message,
              phase: 'model_request',
              ...(terminal.error.usage_limit && typeof terminal.error.usage_limit === 'object'
                ? { usage_limit: terminal.error.usage_limit }
                : {}),
            };
          if (args.provider === 'dsh' && terminal.status === 'failed' &&
              (nativeError === 'RATE_LIMIT' || nativeError === 'NATIVE_PROVIDER_FAILED'))
            commandError = {
              code: nativeError,
              ...(nativeError === 'NATIVE_PROVIDER_FAILED' ? dshFailureCause(terminal.error?.subcode) : {}),
              message: nativeError === 'RATE_LIMIT'
                ? '当前模型服务达到用量或速率上限。可等待额度恢复，或选择其他可用模型继续；原会话上下文仍保留。'
                : '模型服务未能完成本轮回复，原会话上下文仍保留，可以重试续聊。',
              phase: 'model_request',
              ...(terminal.error?.usage_limit && typeof terminal.error.usage_limit === 'object'
                ? { usage_limit: terminal.error.usage_limit }
                : {}),
            };
        }
        if (args.provider==='claude' && native.method==='crossnode/nativeResult' && native.params &&
            typeof native.params==='object' && 'status' in native.params && native.params.status==='failed' &&
            'error' in event && event.error && !commandError)
          commandError={...event.error,phase:'model_request'};
        const hint = nativeSessionActivity(args.provider, event.kind, native);
        if (hint) {
          const current = {native: state.nativeActivity, image: state.imageTransferActivity};
          const next = advanceNativeActivity(current, hint, native.method);
          const sameImage =
            next.image === state.imageTransferActivity ||
            (!!next.image && !!state.imageTransferActivity && sameActivity(next.image, state.imageTransferActivity));
          const nativeUnchanged = sameActivity(next.native, state.nativeActivity) && sameImage;
          state.nativeActivity = next.native;
          state.imageTransferActivity = next.image;
          const nowMs = Date.now();
          const isStreamingEvent =
            event.kind === 'message.delta' ||
            event.kind === 'reasoning.delta' ||
            event.kind === 'stream.event';
          if (
            !(
              nativeUnchanged &&
              !state.hostActivity &&
              isStreamingEvent &&
              state.lastHostActivityCheckAt !== undefined &&
              nowMs - state.lastHostActivityCheckAt < 250
            )
          ) {
            state.lastHostActivityCheckAt = nowMs;
            this.refreshActivity(args.id, state, true, true);
          }
        }
        if (native.type === 'crossnode.exit') {
          exit = typeof native.exit_code === 'number' ? native.exit_code : null;
          if(args.provider==='claude'&&exit===1&&native.cancelled===true&&native.native_dialog_confirmed===true){
            state.cancelled=true;state.stop_reason='cancelled';
          }
          if (typeof native.model_started === 'boolean') modelStarted = native.model_started;
          if (native.stop_reason === 'timeout' || native.stop_reason === 'cancelled')
            state.stop_reason ??= native.stop_reason;
        }
        if (
          native.type === 'crossnode.cleanup_error' &&
          native.code === 'RUNTIME_TERMINATION_UNCONFIRMED'
        )
          runtimeCleanupUnconfirmed = true;
        if (native.type === 'crossnode.error') {
          runnerError = true;
          if (
            native.diagnostic_version === 1 &&
            ['PERSISTENT_RUNTIME_FAILED', 'DSH_SESSION_FAILED', 'CODEX_SESSION_FAILED'].includes(
              String(native.code),
            )
          ) {
            const diagnostic = runtimeFailure(
              { code: native.underlying_code, reason: native.reason, stage: native.fork_stage,
                sdk_method: native.sdk_method, rpc_code: native.rpc_code,
                exit_code: native.exit_code, exit_signal: native.exit_signal,
                prompt_receipt_confirmed: native.prompt_receipt_confirmed },
              {
                code: native.code as
                  'PERSISTENT_RUNTIME_FAILED' | 'DSH_SESSION_FAILED' | 'CODEX_SESSION_FAILED',
                provider: args.provider,
                phase: runtimeFailurePhase('preparing_agent', {
                  method: 'crossnode/runtimeProgress',
                  params: { phase: native.phase },
                }),
              },
            );
            commandError = {
              code: diagnostic.underlying_code ?? diagnostic.code,
              message: diagnostic.message,
              phase: diagnostic.phase,
              ...(diagnostic.underlying_code
                ? { underlying_code: diagnostic.underlying_code }
                : {}),
            };
          }
          if (
            ['RUNTIME_COMMAND_UNREADABLE', 'INVALID_RUNTIME_COMMAND'].includes(String(native.code))
          )
            commandError = {
              code: String(native.code),
              message:
                native.code === 'RUNTIME_COMMAND_UNREADABLE'
                  ? 'The execution user could not read the runtime command. No model request was submitted.'
                  : 'The runtime rejected the command before submitting a model request.',
              phase:
                native.code === 'RUNTIME_COMMAND_UNREADABLE'
                  ? 'reading_command'
                  : 'validating_command',
              ...([
                'EACCES',
                'EPERM',
                'EIO',
                'ENOTDIR',
                'EISDIR',
                'EMFILE',
                'ENFILE',
                'READ_FAILED',
                'INVALID_JSON',
                'INVALID_SCHEMA',
                'INVALID_FILE',
              ].includes(String(native.underlying_code))
                ? { underlying_code: String(native.underlying_code) }
                : {}),
            };
          if (native.code === 'SESSION_TIMEOUT') state.stop_reason ??= 'timeout';
        }
        this.event(args.id, event.kind, sanitizeToolEvent({ ...event, native }));
      }
      if (Buffer.byteLength(buffer) > 2 * 1024 * 1024) {
        runnerError = true;
        state.stop_reason = 'output_frame_limit';
        state.stop?.();
      }
    };
    try {
      host.assertSessionAuthority(args.grant_id, args.id);
      monitor = setInterval(tick, 1000);
      this.startup(args.id, state, 'preparing_runtime');
      const hostStart=performance.now();
      const loopStart=performance.eventLoopUtilization();
      const background={...this.presentationTime};
      this.phase(args.id, 'preparing');
      const projected=performance.now();
      if(args.node_id!=='local'){
        const config=this.nodes.config(args.node_id);
        if(config.remote_platform!=='windows'&&state.runtimeDirectory.startsWith(executionRuntimeRoot(config.remote_root,config.execution_user??config.username)+'/'))
          await this.conversationRuntimes.prepareExecution(args.node_id,state.queueAbort.signal);
      }
      const executionReady=performance.now();
      // Reuse only the bounded file identity cache. Each turn still verifies
      // its project, grant, file fingerprint, declared size and image digest.
      const artifacts = this.attachmentReader ??= new Artifacts(this.db);
      const imageLimits = imageLimitsForProvider(args.provider);
      const attached = validateSessionAttachments(
        (args.attachments ?? []).map((item) => artifacts.get(item.artifact_id, args.project_id)),
        imageLimits,
      );
      const media: InlineMedia[] = [];
      let mediaBytes = 0;
      const images = [];
      for (const file of attached) {
        if (nativeSessionImage(file, imageLimits))
          images.push(await artifacts.readImage(host, file.id, imageLimits));
        else {
          // Historical captures may have no filename extension or MIME metadata.
          // Only a complete validated PNG is promoted; declared PNG failures above
          // remain failures, and integrity errors are never downgraded to files.
          if (
            (!('mime_type' in file) || file.mime_type === 'application/octet-stream') &&
            file.bytes > 0 &&
            file.bytes <= imageLimits.maxImageBytes
          ) {
            try {
              const image = await artifacts.readLegacyPng(host, file.id, imageLimits);
              Object.assign(file, { mime_type: 'image/png', kind: 'image' });
              images.push(image);
              continue;
            } catch (error) {
              if (publicError(error).code === 'VERSION_CONFLICT') throw error;
            }
          }
          await artifacts.openVerifiedFile(host, file.id); // Recheck immutable bytes before exporting a reference.
          if (args.provider === 'antigravity' && file.mime_type && canInlineMedia(file.mime_type, file.bytes, mediaBytes)) {
            const data = await artifacts.read(host, file.id, 0, file.bytes);
            media.push({ id: file.id, mime_type: file.mime_type, bytes: file.bytes, data: data.content });
            mediaBytes += file.bytes;
          }
        }
      }
      validateSessionAttachments(attached, imageLimits);
      const attachmentPrompt = sessionAttachmentContext(attached, imageLimits);
      const attachmentsReady=performance.now();
      const activeGrant = () => {
        if (extensionSnapshot) this.extensions!.registry.validateSnapshot(extensionSnapshot);
        if (
          state.cancelled ||
          state.stop_reason ||
          host.closed ||
          host.store.revoked(args.grant_id)
        )
          fail('GRANT_REVOKED', 'The session was stopped before exporting model input.');
        host.assertSessionAuthority(args.grant_id, args.id);
      };
      activeGrant();
      const turnGrant = host.config.grants.find((grant) => grant.id === args.grant_id)!;
      const legacyPlan = args.work_mode === 'plan' && !(args.provider === 'dsh' && args.dsh_native_plan);
      Object.assign(args,dshPlanAdmission(args));
      if (args.native_controls) {
        const controls = resolveNativeControls(
          args.provider,
          args.native_controls,
          turnGrant.permission_mode ?? 'ask',
        );
        if (
          nativeRequiresFullAccess(controls) &&
          turnGrant.permission_mode !== 'full_access' &&
          !legacyPlan &&
          args.control !== 'compact'
        )
          fail(
            'SCOPE_DENIED',
            'Native full access requires the matching current-turn authorization.',
          );
        if (
          turnGrant.permission_mode === 'read_only' &&
          !legacyPlan &&
          args.control !== 'compact' &&
          nativeBridgePermission(controls,turnGrant.permission_mode??'read_only') !== 'read_only'
        )
          fail('SCOPE_DENIED', 'Native permissions exceed this read-only turn.');
        args.native_controls = controls;
      }
      if (
        turnGrant.native_permissions &&
        (args.provider !== 'claude' ||
          args.work_mode === 'plan' ||
          args.control ||
          args.native_controls?.permission_mode !== turnGrant.native_permissions.mode)
      )
        fail(
          'SCOPE_DENIED',
          'Delegated tool permissions do not match the active native Agent mode.',
        );
      if (args.native_goal && (!['claude','dsh','codex'].includes(args.provider) || args.provider==='claude' && args.work_mode === 'plan'))
        fail(
          'SESSION_CONTROL_UNSUPPORTED',
          'Native goals require a supported Agent execution mode.',
        );
      if (['claude','codex'].includes(args.provider) && args.native_goal &&
        (args.provider==='codex'?Array.from(args.native_goal).length:args.native_goal.length)>4000)
        fail('INVALID_ARGUMENT', 'This native goal objective is limited to 4,000 characters.');
      if (args.native_goal_action && (!['dsh','codex'].includes(args.provider) || !args.native_goal))
        fail('INVALID_ARGUMENT', 'A native goal resume action requires a supported native goal.');
      if(args.provider==='codex'&&args.native_goal&&!args.native_goal_id||args.native_goal_id&&(args.provider!=='codex'||!args.native_goal))
        fail('INVALID_ARGUMENT','Codex native goal execution requires its original owner goal identity.');
      const boundCheckoutId = turnGrant.checkout?.id ?? PRIMARY_CHECKOUT_ID;
      const checkoutRecord = host.checkouts.getOptional(boundCheckoutId);
      if (
        boundCheckoutId !== PRIMARY_CHECKOUT_ID &&
        (!checkoutRecord ||
          (checkoutRecord.status !== 'ready' && checkoutRecord.status !== 'ready_degraded'))
      ) {
        fail('CHECKOUT_UNAVAILABLE', `Checkout "${boundCheckoutId}" is unavailable.`);
      }
      const runtimeCheckout = checkoutRecord
        ? {
            id: checkoutRecord.checkout_id,
            generation: checkoutRecord.generation,
            code_root: checkoutRecord.code_root,
            root_fs_id: checkoutRecord.root_fs_id,
          }
        : undefined;
      activeWorkspaceRoot =
        boundCheckoutId === PRIMARY_CHECKOUT_ID
          ? (runtimeCheckout?.code_root ?? host.files.root)
          : runtimeCheckout?.code_root;
      const agentHostIsRemote = args.node_id !== 'local';
      const agentCwdIsWorkspace =
        !agentHostIsRemote &&
        args.provider !== 'antigravity' &&
        args.provider !== 'minimax' &&
        args.provider !== 'zcode' &&
        args.provider !== 'grok' &&
        Boolean(args.native_controls) &&
        args.native_controls?.permission_mode !== 'crossnode_read_only';
      const conversationId = this.conversationForSession?.(args.id);
      const interactiveGuidance =
        Boolean(conversationId) &&
        args.control !== 'compact' &&
        !args.id.startsWith('handoff_') &&
        turnGrant.swarm?.role !== 'worker' &&
        !turnGrant.swarm?.unattended;
      const permissionContext = turnPermissionContext(turnGrant, {
        project_name: host.resolvedProjectName(),
        ...(activeWorkspaceRoot ? { workspace_root: activeWorkspaceRoot } : {}),
        execution_node_platform: process.platform,
        agent_host_is_remote: agentHostIsRemote,
        agent_cwd_is_workspace: agentCwdIsWorkspace,
        checkout_id: boundCheckoutId,
        interactive_guidance: interactiveGuidance,
      });
      if (attached.length)
        this.event(args.id, 'attachments.prepared', {
          artifacts: args.attachments,
          images: images.map(({ sha256, bytes, mime_type }) => ({ sha256, bytes, mime_type })),
          files: attached.map(({ id, bytes, hash, ...info }) => ({
            artifact_id: id,
            bytes,
            sha256: hash,
            mime_type: 'mime_type' in info ? info.mime_type : 'application/octet-stream',
            native_image: nativeSessionImage({ id, bytes, hash, ...info }, imageLimits),
          })),
          model_consumption_verified: false,
        });
      const secret = path.join(host.config.state_dir, 'capabilities', args.grant_id + '.token');
      // The conversation transport reads its grant at publication. Avoid
      // yielding to queued history/list RPCs for an unused duplicate read.
      const authorityReady=performance.now();
      const address = host.server?.address();
      if (!address || typeof address === 'string')
        fail('STATE_UNKNOWN', 'Project Host is not listening.');
      const resumeId = args.resume_from
        ? this.db.prepare('SELECT native_session_id FROM agent_sessions WHERE id=?').get(args.resume_from)?.native_session_id
        : args.materialized_fork?.native_session_id;
      if(args.resume_from && (typeof resumeId!=='string'||!resumeId))fail('STATE_UNKNOWN','The confirmed resume identity is unavailable.');
      const resume=typeof resumeId==='string'?resumeId:undefined;
      const fork = args.fork_from ? this.nativeFork(args.fork_from.session_id, args.fork_from.boundary) : undefined;
      // A queued turn may outlive an owner rename or an earlier native title notification.
      if (args.request_thread_title && (!conversationId || !this.db.prepare(
        "SELECT 1 FROM conversations WHERE id=? AND title_source='default' AND sidecar_of IS NULL AND deleted_at IS NULL AND archived_at IS NULL",
      ).get(conversationId))) delete args.request_thread_title;
      const memoryContext =
        !resume && !fork && args.control !== 'compact' && this.memoryPromptContext
          ? this.memoryPromptContext({
              project_id: args.project_id,
              agent_profile_id: agentProfile?.profile_id ?? null,
              read_only: turnGrant.permission_mode === 'read_only',
              swarm_role: turnGrant.swarm?.role ?? 'none',
            })
          : '';
      if (agentProfile && (conversationId || args.native_controls || args.provider === 'antigravity' || args.provider === 'minimax' || args.provider === 'zcode' || args.provider === 'grok')) {
        // Native team jobs need the same owned control channel as ordinary chats.
        // A job-only runtime is closed after this run; it never becomes another conversation.
        const runtimeKey = conversationId ?? 'native-session-' + args.id;
        const runtimeAbort = new AbortController();
        state.stop = () => runtimeAbort.abort();
        const knownSubagents =
          (args.provider === 'codex' || args.provider === 'antigravity') && resume && conversationId
            ? this.knownSubagents?.(args.project_id, resume, { conversation_id: conversationId })
            : undefined;
        const subagentPolicyContext = providerSubagentPolicyContext(
          args.provider,
          agentProfile.runtime.subagent_policy,
          agentProfile.runtime.swarm,
        );
        const contextReady=performance.now();
        try { await this.conversationRuntimes.run({
          retainOnDisconnect: !!conversationId,
          conversationId: runtimeKey,
          args,
          host,
          ...(runtimeCheckout ? { checkout: runtimeCheckout } : {}),
          profile: agentProfile,
          directory: state.runtimeDirectory,
          prompt:
            args.prompt +
            permissionContext +
            subagentPolicyContext +
            attachmentPrompt +
            (extensionSnapshot ? this.extensions!.prompt(extensionSnapshot, extensionChanges) : '') +
            memoryContext,
          images,
          media,
          resume,
          fork,
          ...(knownSubagents?.length ? { knownSubagents } : {}),
          signal: AbortSignal.any([runtimeAbort.signal, state.queueAbort.signal]),
          confirmedStop: () =>
            state.cancelled || (!!state.stop_reason && state.stop_reason !== 'disconnected'),
          collect,
          validateInterjection: activeGrant,
          catalogHint: () => {
            if (!extensionSnapshot || !this.extensions || !host.scopedToolProfile) return;
            const scope = host.toolScopeForGrant(turnGrant);
            const catalog = this.extensions.sessionCatalog(args.id);
            if (!catalog) return;
            const assigned = extensionSnapshot.extensions.filter(e => e.definition.kind === 'mcp');
            if (scope.has_mcp_extensions !== (assigned.length > 0)) return;
            // The frozen hash covers full tool schemas. Include assignment order
            // and revocation epochs, but never a grant, secret or session ID.
            const key = hash(canonical([catalog.catalog_hash, assigned.map(e =>
              [e.definition.id, e.definition_hash, e.revocation_epoch])]));
            return { scope, key };
          },
          onPreparation: (stage, elapsedMs, progress, transfer, breakdown) => {
            if (state.cancelled || state.stop_reason) return;
            const now=performance.now();
            const hostTiming = stage==='runtime_identity_ready' ? {
              ...breakdown,
              projection_ms:Math.round(projected-hostStart),
              execution_ms:Math.round(executionReady-projected),
              attachments_ms:Math.round(attachmentsReady-executionReady),
              authority_ms:Math.round(authorityReady-attachmentsReady),
              context_ms:Math.round(contextReady-authorityReady),
              runtime_wait_ms:Math.round(Math.max(0,now-contextReady-elapsedMs)),
              loop_active_ms:Math.round(performance.eventLoopUtilization(loopStart).active),
              total_ms:Math.round(now-hostStart),
            } : undefined;
            this.event(args.id, 'session.preparation', {
              stage,
              elapsed_ms: Math.round(elapsedMs),
              ...(hostTiming ? {host_timing:hostTiming} : {}),
              ...(stage==='turn_files_ready' || stage==='turn_publication_unconfirmed' ? {overlap_ms:{
                messages:Math.round(this.presentationTime.messages-background.messages),
                detail:Math.round(this.presentationTime.detail-background.detail),
                lists:Math.round(this.presentationTime.lists-background.lists),
              }} : {}),
              ...(transfer ? {transfer} : {}),
              ...(progress ? {transferred_bytes:progress.transferred_bytes,total_bytes:progress.total_bytes,
                reused_files:progress.reused_files,total_files:progress.total_files} : {}),
            });
            if (stage === 'preparing_turn_files') this.startup(args.id, state, 'preparing_runtime');
          },
          onDispatch: (reused) => {
            activeGrant();
            started = true;
            this.event(args.id, 'runtime.reused', {
              reused,
              provider: args.provider,
              process_lifetime: conversationId ? 'conversation' : 'session',
              permission_lifetime: 'turn',
            });
            this.phase(args.id, 'running');
          },
        }); } finally {
          if (!conversationId) await this.conversationRuntimes.closeConversation(runtimeKey);
        }
      } else if (args.node_id === 'local') {
        if (fork) fail('SCOPE_DENIED', 'Native forks require an owned conversation runtime.');
        const directory = state.runtimeDirectory;
        await fs.access(secret,fs.constants.R_OK);
        await fs.mkdir(directory, { recursive: true, mode: 0o700 });
        const bridgeFile = path.join(directory, args.id + '.bridge.json'),
          mcpFile = path.join(directory, args.id + '.mcp.json'),
          inputFile = path.join(directory, args.id + '.input.json');
        await fs.writeFile(
          bridgeFile,
          JSON.stringify({ endpoint: 'http://127.0.0.1:' + address.port, token_file: secret }),
          { mode: 0o600 },
        );
        const mcpTarget = resolveLocalRunnerSpawn(
          'crossnode-mcp',
          [],
          path.join(root, 'dist/remote/crossnode-mcp.mjs'),
        );
        await fs.writeFile(
          mcpFile,
          JSON.stringify({
            mcpServers: {
              crossnode: {
                command: mcpTarget.executable,
                args: mcpTarget.args,
                env: { CROSSNODE_BRIDGE_CONFIG: bridgeFile },
              },
            },
          }),
          { mode: 0o600 },
        );
        await fs.writeFile(
          inputFile,
          JSON.stringify({
            provider: args.provider,
            executable: args.local_executable,
            executable_args: args.local_executable_args,
            ...(args.provider === 'codex' && agentProfile && this.conversationRuntimes.codexRoute?.(agentProfile)
              ? {codex_system_proxy:true} : {}),
            mcp_config: mcpFile,
            native_controls: args.native_controls,
            dsh_control_intent: args.dsh_control_intent,
            dsh_control_requested: args.dsh_control_requested,
            native_goal: args.native_goal,
            native_goal_id:args.native_goal_id,
            request_thread_title: args.request_thread_title,
            native_goal_action: args.native_goal_action,
            dsh_native_plan: args.dsh_native_plan,
            native_cwd: runtimeCheckout?.code_root ?? host.files.root,
            execution_node: args.node_id,
            mode: args.work_mode,
            prompt:
              args.prompt +
              permissionContext +
              attachmentPrompt +
              (extensionSnapshot ? this.extensions!.prompt(extensionSnapshot, extensionChanges) : '') +
              memoryContext,
            model: args.model,
            resume,
            monitor_stdin: process.platform !== 'win32',
            // The coordinator clock excludes owner approval waits; a child wall-clock
            // deadline would incorrectly terminate an otherwise healthy pending tool.
            timeout_ms: null,
            ...(agentProfile ? { runtime: agentProfile.runtime } : {}),
            ...(images.length ? { images } : {}),
            ...(dshLeaseId ? { dsh_lease_id: dshLeaseId } : {}),
          }),
          { mode: 0o600 },
        );
        cleanup = async () => {
          await fs.unlink(inputFile).catch(() => {});
        };
        activeGrant();
        const runner =
          args.provider === 'codex'
            ? 'crossnode-codex-session.mjs'
            : args.provider === 'dsh'
              ? 'crossnode-dsh-session.mjs'
              : 'crossnode-session.mjs';
        const runnerTarget = resolveLocalRunnerSpawn(
          runner.replace(/\.mjs$/, ''),
          [inputFile],
          path.join(root, 'dist/remote', runner),
        );
        const execution = localAgentExecution(
          runnerTarget.executable,
          runnerTarget.args,
          directory,
          agentProfile
            ? await nativeAgentEnvironment(
                agentProfile.provider,
                agentProfile.runtime,
                process.env,
                agentProfile.provider === 'dsh'
                  ? dshNativeResolutionOptions(agentProfile)
                  : undefined,
              )
            : { ...process.env },
          collect,
        );
        state.localProcessAlive = () => execution.child.exitCode === null && execution.child.signalCode === null;
        state.stop = () => {
          execution.stop();
        };
        started = true;
        this.phase(args.id, 'running');
        await new Promise<void>((resolve, reject) => {
          execution.child.once('error', reject);
          execution.child.once('close', () => {
            if (execution.error) runnerError = true;
            resolve();
          });
        });
        if (process.platform === 'darwin' && (await observeMacRuntime({runtime_directory: directory,
          dsh_home: agentProfile?.runtime.swarm?.ephemeral_dsh_home ?? agentProfile?.runtime.dsh?.home})).matching_workers) {
          runtimeCleanupUnconfirmed = true;
          fail('RUNTIME_TERMINATION_UNCONFIRMED', 'Owned macOS Agent workers are still shutting down.');
        }
        // Windows has closed its Job Object; macOS also checks provider-worker
        // absence. A hard cancellation cannot run finally; release only this lease.
        const effectiveDshHome =
          agentProfile?.runtime.swarm?.ephemeral_dsh_home ?? agentProfile?.runtime.dsh?.home;
        if (dshLeaseId && effectiveDshHome)
          await releaseDshLease(effectiveDshHome, dshLeaseId).catch(() => {
            this.event(args.id, 'cleanup.incomplete', { dsh_lease_cleanup: false });
          });
        if (exit === null && execution.exitCode !== null && (state.cancelled || state.stop_reason))
          exit = execution.exitCode;
      } else {
        if (fork) fail('SCOPE_DENIED', 'Native forks require an owned conversation runtime.');
        const config = this.nodes.config(args.node_id),
          forward = await this.nodes.forward(args.node_id, address.port, 0, {
            project_id: args.project_id,
            signal: state.queueAbort.signal,
          });
        let sftp: SFTPWrapper | undefined;
        const directory = state.runtimeDirectory;
        cleanup = async () => {
          if (sftp) {
            for (const name of [args.id + '.token', args.id + '.input.json'])
              await new Promise<void>((resolve, reject) =>
                sftp!.unlink(directory + '/' + name, (error) =>
                  !error || (error as Error & { code?: number }).code === 2
                    ? resolve()
                    : reject(error),
                ),
              );
            sftp.end();
          }
          await forward.close();
        };
        const setupCommands = config.remote_platform === 'windows'
          ? windowsSessionDirectoryCommands(config, directory, args.resume_from ? 'existing' : 'create')
          : ['mkdir -p -- ' +
            shellQuote(path.posix.dirname(directory)) +
            (args.resume_from ? ' && test -d ' : ' && mkdir -m 700 -- ') +
            shellQuote(directory)];
        for (const command of setupCommands) await this.channelDone(await this.nodes.exec(
          args.node_id, command, { project_id: args.project_id, signal: state.queueAbort.signal }));
        sftp = await this.nodes.sftp(args.node_id, {
          project_id: args.project_id,
          signal: state.queueAbort.signal,
        });
        const upload = async (name: string, bytes: string | Buffer) => {
          await new Promise<void>((resolve, reject) =>
            sftp!.writeFile(directory + '/' + name, bytes, { mode: 0o600 }, (error) =>
              error ? reject(error) : resolve(),
            ),
          );
          if (config.remote_platform === 'windows') await this.channelDone(await this.nodes.exec(args.node_id,
            buildWindowsAclCommand(directory + '/' + name), { project_id: args.project_id, signal: state.queueAbort.signal }));
        };
        const bridgeFile = directory + '/' + args.id + '.bridge.json',
          mcpFile = directory + '/' + args.id + '.mcp.json',
          inputFile = directory + '/' + args.id + '.input.json';
        const runner =
          args.provider === 'codex'
            ? 'crossnode-codex-session.mjs'
            : args.provider === 'dsh'
              ? 'crossnode-dsh-session.mjs'
              : 'crossnode-session.mjs';
        if (args.provider === 'codex' && !agentProfile?.executable && !config.remote_codex)
          fail(
            'INVALID_CONFIG',
            'Register the remote Codex executable before using this provider.',
          );
        const componentStarted = performance.now();
        this.event(args.id, 'session.preparation', { stage: 'checking_components', elapsed_ms: 0 });
        const bundle = await this.remoteBundles.ensure({
          nodes: this.nodes,
          nodeId: args.node_id,
          projectId: args.project_id,
          signal: state.queueAbort.signal,
          files: Object.fromEntries(
            await Promise.all(
              [runner, 'crossnode-mcp.mjs'].map(async (name) => [
                name,
                await readRemoteBundleBytes(name, path.join(root, 'dist/remote', name)),
              ]),
            ),
          ),
          onProgress: progress => {
            if (state.cancelled || state.stop_reason || progress.stage === 'checking') return;
            this.event(args.id, 'session.preparation', {
              stage: progress.stage === 'uploading' ? 'uploading_components' : 'verifying_components',
              elapsed_ms: Math.round(performance.now() - componentStarted),
              transferred_bytes: progress.transferred_bytes, total_bytes: progress.total_bytes,
              reused_files: progress.reused_files, total_files: progress.total_files,
            });
          },
        });
        this.event(args.id, 'session.preparation', {
          stage: bundle.reused ? 'components_reused' : 'components_uploaded',
          elapsed_ms: Math.round(performance.now() - componentStarted),
        });
        activeGrant();
        const token=await fs.readFile(secret);
        try { activeGrant(); await upload(args.id + '.token', token); }
        finally { token.fill(0); }
        await upload(
          args.id + '.bridge.json',
          JSON.stringify({
            endpoint: 'http://127.0.0.1:' + forward.remotePort,
            token_file: directory + '/' + args.id + '.token',
          }),
        );
        await upload(
          args.id + '.mcp.json',
          JSON.stringify({
            mcpServers: {
              crossnode: {
                command: config.remote_node,
                args: [bundle.directory + '/crossnode-mcp.mjs'],
                env: { CROSSNODE_BRIDGE_CONFIG: bridgeFile },
              },
            },
          }),
        );
        await upload(
          args.id + '.input.json',
          JSON.stringify({
            provider: args.provider,
            executable:
              agentProfile?.executable ??
              (args.provider === 'codex' ? config.remote_codex : args.provider === 'minimax' ? config.remote_minimax : args.provider === 'zcode' ? config.remote_zcode : args.provider === 'grok' ? config.remote_grok : config.remote_claude),
            executable_args: agentProfile?.executable_args ?? [],
            mcp_config: mcpFile,
            native_controls: args.native_controls,
            dsh_control_intent: args.dsh_control_intent,
            dsh_control_requested: args.dsh_control_requested,
            native_goal: args.native_goal,
            native_goal_id:args.native_goal_id,
            request_thread_title: args.request_thread_title,
            native_goal_action: args.native_goal_action,
            dsh_native_plan: args.dsh_native_plan,
            native_cwd: directory,
            execution_node: args.node_id,
            mode: args.work_mode,
            prompt:
              args.prompt +
              permissionContext +
              attachmentPrompt +
              (extensionSnapshot ? this.extensions!.prompt(extensionSnapshot, extensionChanges) : '') +
              memoryContext,
            model: args.model,
            resume,
            monitor_stdin: true,
            timeout_ms: null,
            ...(agentProfile ? { runtime: agentProfile.runtime } : {}),
            ...(images.length ? { images } : {}),
          }),
        );
        if (config.execution_user && config.execution_user !== config.username) {
          const chown = await this.nodes.exec(
            args.node_id,
            'chown -R -- ' + shellQuote(config.execution_user) + ' ' + shellQuote(directory),
            { project_id: args.project_id, signal: state.queueAbort.signal },
          );
          await this.channelDone(chown);
        }
        activeGrant();
        // Once exec is sent, an interrupted acknowledgement cannot prove the model never started.
        started = true;
        const channel = await this.nodes.exec(
          args.node_id,
          remoteCommand(config, [bundle.directory + '/' + runner, inputFile]),
          { project_id: args.project_id, signal: state.queueAbort.signal },
        );
        state.stop = () => {
          channel.end('cancel\n');
        };
        started = true;
        this.phase(args.id, 'running');
        channel.on('data', (chunk: Buffer) => collect('stdout', chunk));
        channel.stderr.on('data', (chunk: Buffer) => collect('stderr', chunk));
        await new Promise<void>((resolve) => {
          channel.once('close', () => resolve());
          channel.once('error', () => resolve());
        });
      }
      await outputImages.finish(
        state.cancelled
          ? 'cancelled'
          : state.stop_reason
            ? 'failed'
            : exit === 0
              ? 'completed'
              : exit === null
                ? 'unknown'
                : 'failed',
      );
      await this.snapshotSessionReplyImages(args.id, host, activeWorkspaceRoot ?? host.files.root);
      const unknown = this.get(args.id).status === 'unknown';
      const finishStatus=unknown || exit === null
          ? 'unknown'
          : state.cancelled || args.provider==='codex'&&!!args.native_goal&&(final as {status?:string}|null)?.status==='cancelled'
            ? 'cancelled'
            : state.stop_reason
              ? 'failed'
              : exit === 0 &&
                  (final as { status?: string } | null)?.status === 'completed' &&
                  !runnerError
                ? 'succeeded'
                : 'failed';
      this.finish(
        args.id,
        finishStatus,
        {
          exit_code: exit,
          ...(commandError && !(finishStatus==='succeeded' && args.provider==='claude' &&
            commandError.phase==='model_request' && commandError.code.startsWith('CLAUDE_')) ? { error: commandError } : {}),
          ...(runtimeCleanupUnconfirmed ? { cleanup_unconfirmed: true } : {}),
          ...(transportDiagnostic ? { transport_diagnostic: transportDiagnostic } : {}),
          ...(modelStarted === false ? { model_started: false } : {}),
          stop_reason: state.stop_reason,
          final_event: final,
          stderr,
          model_completion_is_test_evidence: false,
          project_operations: host.store.db
            .prepare('SELECT id,status,tool FROM operations WHERE grant_id=? ORDER BY created_at')
            .all(args.grant_id),
          runtime_node_id: args.node_id,
          execution_node_id: host.config.node_id,
        },
      );
    } catch (error) {
      await outputImages.finish(state.cancelled ? 'cancelled' : 'unknown');
      await this.snapshotSessionReplyImages(args.id, host, activeWorkspaceRoot ?? host.files.root);
      // Dispatch callbacks conservatively mark the publication boundary before
      // sending. A typed preparation error can subsequently prove that the
      // connection-bound commit was never sent; retain that stronger evidence.
      const publicationStarted = started && !(error instanceof RemoteRuntimeFileError && error.phase === 'prepare');
      this.finish(
        args.id,
        state.cancelled && !publicationStarted ? 'cancelled' : publicationStarted ? 'unknown' : 'failed',
        {
          error: publicError(error),
          ...(!publicationStarted ? { model_started: false } : {}),
          ...(runtimeCleanupUnconfirmed ? { cleanup_unconfirmed: true } : {}),
          ...(transportDiagnostic ? { transport_diagnostic: transportDiagnostic } : {}),
          ...(error instanceof RemoteRuntimeFileError
            ? {
                runtime_failure: {
                  phase: error.phase,
                  publication_started: error.publication_started,
                  cause_code: error.cause_code,
                },
              }
            : {}),
          stop_reason: state.stop_reason,
          runtime_node_id: args.node_id,
          execution_node_id: host.config.node_id,
        },
      );
    } finally {
      clearInterval(monitor);
      await outputImages.finish(state.cancelled ? 'cancelled' : 'unknown');
      const revokeReason =
        state.stop_reason === 'host_closed'
          ? 'host_closed'
          : state.cancelled
            ? 'session_cancelled'
            : state.stop_reason === 'disconnected'
              ? 'session_lost'
              : state.stop_reason
                ? 'authorization_invalid'
                : 'session_finished';
      host.endSessionAuthority(args.grant_id, args.id, revokeReason);
      await host.revokeGrant(args.grant_id, revokeReason);
      void this.onSessionClosed?.(args.id);
      await this.extensions?.closeSession(
        args.id,
        ['session_cancelled', 'authorization_invalid'].includes(revokeReason),
        revokeReason === 'host_closed',
      );
      await fs
        .unlink(path.join(host.config.state_dir, 'capabilities', args.grant_id + '.token'))
        .catch(() => {});
      await cleanup().catch(() => {
        this.event(args.id, 'cleanup.incomplete', { remote_secret_cleanup: false });
      });
    }
  }
  private channelDone(channel: ClientChannel) {
    channel.resume();
    channel.stderr.resume();
    return new Promise<void>((resolve, reject) => {
      channel.once('close', (code: number) =>
        code === 0 ? resolve() : reject(new Error('Remote preparation failed.')),
      );
      channel.once('error', reject);
    });
  }
  async cancel(id: string, reason: 'session_cancelled' | 'host_closed' = 'session_cancelled',
    options: { nativeInterrupt?: boolean } = {}) {
    const state = this.live.get(id);
    if (!state) {
      const saved=this.db.prepare("SELECT record_json FROM session_durable_turns WHERE session_id=? AND state IN ('pending','cancel_requested')").get(id);
      if(saved&&reason==='session_cancelled'){
        const record=durableTurnSchema.parse(JSON.parse(String(saved.record_json)));
        this.durableBinding(record);
        this.db.prepare("UPDATE session_durable_turns SET state='cancel_requested',updated_at=? WHERE session_id=?")
          .run(new Date().toISOString(),id);
        this.phase(id,'cancelling');
        this.event(id,'session.runtime_stop_pending',{runtime_stop_confirmed:false,replay_previous_prompt:false});
        this.onDurableCancellationRequested?.(record);
        return this.get(id);
      }
      fail(
        'STATE_UNKNOWN',
        'No live owned session; recorded process identifiers are never killed.',
      );
    }
    this.db.prepare("UPDATE session_compact_jobs SET state='cancelled' WHERE session_id=? AND state='pending'").run(id);
    if (options.nativeInterrupt && reason === 'session_cancelled' && state.cancelled && state.stop_reason === 'cancelled') return this.get(id);
    this.db.prepare("UPDATE session_durable_turns SET state='cancel_requested',updated_at=? WHERE session_id=? AND state='pending'").run(new Date().toISOString(),id);
    const nativeInterrupt = options.nativeInterrupt === true && reason === 'session_cancelled' &&
      this.conversationRuntimes.canInterruptSession(id);
    state.cancelled = true;
    if (!nativeInterrupt) state.queueAbort.abort();
    state.stop_reason = reason === 'host_closed' ? 'host_closed' : 'cancelled';
    state.host.endSessionAuthority(state.grant_id, id, reason);
    // Revoke local authority synchronously before issuing the independent native
    // stop. Draining local operations must not delay its delivery to Claude.
    const revoke = state.host.revokeGrant(state.grant_id, reason);
    void this.onSessionClosed?.(id);
    const closeExtensions = this.extensions?.closeSession(id, reason !== 'host_closed', reason === 'host_closed');
    if (!['unknown', 'succeeded', 'failed', 'cancelled'].includes(this.get(id).status))
      this.phase(id, 'cancelling');
    if (nativeInterrupt) {
      void this.conversationRuntimes.interruptSession(id).then(handled => {
        if (!handled && this.live.get(id) === state) state.stop?.();
      }, () => { if (this.live.get(id) === state) state.stop?.(); });
    } else state.stop?.();
    await Promise.all([revoke, closeExtensions]);
    return this.get(id);
  }
  private leaseKey(physicalKey: string, ownerId: string) {
    return physicalKey + '\u0000' + ownerId;
  }

  private liveCheckout(state: Live) {
    const grant = state.host?.config?.grants?.find((g) => g.id === state.grant_id);
    return {
      project_id: state.host?.config?.workspace?.id ?? null,
      checkout_id: grant?.checkout?.id ?? PRIMARY_CHECKOUT_ID,
      writer: !!grant?.modes.some((m) => m !== 'read'),
    };
  }

  /**
   * Other admitted writing turns in the same checkout. Without an exclusive
   * lease they run side by side; the UI uses this for a soft notice and an
   * offer to continue in an isolated worktree.
   */
  checkoutPeers(id: string): CheckoutPeer[] {
    const self = this.live.get(id);
    if (!self) return [];
    const mine = this.liveCheckout(self);
    if (!mine.writer) return [];
    const peers: CheckoutPeer[] = [];
    for (const [otherId, other] of this.live) {
      if (otherId === id) continue;
      const theirs = this.liveCheckout(other);
      if (
        !theirs.writer ||
        theirs.project_id !== mine.project_id ||
        theirs.checkout_id !== mine.checkout_id
      )
        continue;
      if (this.scheduler.session(otherId)?.state === 'queued') continue;
      let conversationId: string | null = null;
      let conversationTitle: string | null = null;
      try {
        conversationId = this.conversationForSession?.(otherId) ?? null;
        conversationTitle = conversationId ? (this.conversationTitle?.(conversationId) ?? null) : null;
      } catch {
        /* Presentation metadata must never break session reads. */
      }
      peers.push({ session_id: otherId, conversation_id: conversationId, conversation_title: conversationTitle });
    }
    return peers;
  }

  /** Queue state plus a readable description of whoever currently blocks admission. */
  private schedulingView(id: string) {
    const scheduling = this.scheduler.session(id);
    if (!scheduling) return null;
    return {
      ...scheduling,
      blocker: scheduling.blocked_by ? this.describeBlocker(scheduling.blocked_by) : null,
    };
  }

  private describeBlocker(holder: SchedulingHolder): SchedulingBlocker {
    let sessionStatus: string | null = null;
    let conversationId: string | null = null;
    let conversationTitle: string | null = null;
    if (holder.owner_kind === 'session') {
      const row = this.db
        .prepare('SELECT status FROM agent_sessions WHERE id=?')
        .get(holder.owner_id);
      sessionStatus = row ? String(row.status) : null;
      try {
        conversationId = this.conversationForSession?.(holder.owner_id) ?? null;
        conversationTitle = conversationId ? (this.conversationTitle?.(conversationId) ?? null) : null;
      } catch {
        /* Presentation metadata must never break queue status. */
      }
    }
    return {
      owner_kind: holder.owner_kind,
      owner_id: holder.owner_id,
      checkout_id: holder.checkout_id ?? null,
      lease_state: holder.lease_state ?? null,
      drain_reason: holder.drain_reason ?? null,
      since: holder.since ?? null,
      session_status: sessionStatus,
      conversation_id: conversationId,
      conversation_title: conversationTitle,
      needs_owner_reconcile:
        holder.owner_kind === 'session' &&
        holder.checkout_id != null &&
        sessionStatus === 'unknown' &&
        !this.live.has(holder.owner_id) &&
        !this.recoveredSlots.has(holder.owner_id),
    };
  }

  /**
   * Idempotently restore durable checkout write leases and re-attach them onto
   * restart-recovered scheduler slots so surviving durable turns retain their
   * physical checkout exclusion after Coordinator restart.
   */
  restoreRecoveredCheckoutLeases(): number {
    if (!this.checkoutLeases) return 0;
    let restoredCount = 0;
    for (const lease of this.checkoutLeases.list()) {
      if (lease.owner_kind !== 'session') continue;
      if (!this.recoveredSlots.has(lease.owner_id)) continue;
      const restored = this.checkoutLeases.restoreRecovered({
        physical_checkout_key: lease.physical_checkout_key,
        project_id: lease.project_id,
        checkout_id: lease.checkout_id,
        checkout_generation: lease.checkout_generation,
        owner_kind: lease.owner_kind,
        owner_id: lease.owner_id,
        lease_epoch: lease.lease_epoch,
      });
      this.scheduler.attachRecoveredCheckoutLease(lease.owner_id, {
        checkout_physical_key: restored.physical_checkout_key,
        checkout_access: 'write',
        lease_epoch: restored.lease_epoch,
      });
      restoredCount++;
    }
    return restoredCount;
  }

  /**
   * Retry the 3-proof release for session-owned checkout write leases whose
   * turn already ended. Leases of live or restart-recovered turns, of
   * still-running sessions, and of workers whose outcome is `unknown` are left
   * for normal completion or explicit owner reconciliation. Returns the number
   * of leases released.
   */
  releaseSettledCheckoutLeases(): number {
    if (!this.checkoutLeases) return 0;
    let released = 0;
    for (const lease of this.checkoutLeases.list()) {
      if (lease.owner_kind !== 'session') continue;
      if (this.live.has(lease.owner_id) || this.recoveredSlots.has(lease.owner_id)) continue;
      const row = this.db
        .prepare('SELECT status FROM agent_sessions WHERE id=?')
        .get(lease.owner_id);
      const status = row ? String(row.status) : null;
      // A missing owner row cannot still be running through this Coordinator.
      if (status !== null && !LEASE_WORKER_STOPPED.has(status)) continue;
      const key = this.leaseKey(lease.physical_checkout_key, lease.owner_id);
      const host = this.drainingLeaseHosts.get(key);
      // Without a remembered Host the lease predates this process: commands
      // started by its turn did not survive the Coordinator restart.
      const hostQuiescent = !host || host.closed || !host.isCheckoutBusy(lease.checkout_id);
      if (!hostQuiescent) continue;
      const outcome = this.checkoutLeases.completeRelease(
        lease.physical_checkout_key,
        lease.owner_id,
        { grant_revoked: true, host_quiescent: true, worker_stopped_or_reconciled: true },
      );
      if (outcome.released) {
        this.drainingLeaseHosts.delete(key);
        released++;
      }
    }
    for (const key of this.drainingLeaseHosts.keys()) {
      const [physicalKey, ownerId] = key.split('\u0000') as [string, string];
      const current = this.checkoutLeases.byPhysicalKey(physicalKey);
      if (!current || current.owner_id !== ownerId) this.drainingLeaseHosts.delete(key);
    }
    if (released) this.scheduler.wake();
    return released;
  }

  /** Start periodic release of settled leases; also runs one startup pass immediately. */
  startCheckoutLeaseSweeper(intervalMs = CHECKOUT_LEASE_SWEEP_MS) {
    if (this.leaseSweepTimer) return;
    const sweep = () => {
      try {
        this.releaseSettledCheckoutLeases();
      } catch {
        /* A failed sweep keeps leases locked; the next pass retries. */
      }
    };
    sweep();
    this.leaseSweepTimer = setInterval(sweep, intervalMs);
    this.leaseSweepTimer.unref?.();
  }

  async close() {
    if (this.leaseSweepTimer) clearInterval(this.leaseSweepTimer);
    this.leaseSweepTimer = undefined;
    this.scheduler.close();
    for (const [id, state] of this.live) {
      await this.cancel(id, 'host_closed');
      state.stop?.();
    }
    await Promise.all([...this.live.values()].map((x) => x.done));
    await this.conversationRuntimes.close();
    await Promise.allSettled([...this.recoveredImages.values()].map(owned=>owned.receiver.finish('unknown')));
    this.recoveredImages.clear();
    this.recoveredSlots.clear();
    this.durableConnections.clear();this.recoveredActivities.clear();
  }
}
