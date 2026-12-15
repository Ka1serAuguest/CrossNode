import { agentControlCapabilities } from '../../agent-host/src/native-controls.ts';
import { NO_FOLDER_PROJECT_ID, defaultNoFolderRoot } from './no-folder-project.ts';
import {
  antigravityAdvertisedCommandSchema,
  type AntigravityAdvertisedCommand,
} from '../../agent-host/src/antigravity-slash-commands.ts';
import {ConversationMcp} from './conversation-mcp.ts';
import {applyNativeElicitationCompletion} from './native-elicitation-completion.ts';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomBytes, createHash } from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import type { DatabaseSync } from 'node:sqlite';
import { enableIdleCompaction, openSqliteDatabase } from '../../platform/src/sqlite.ts';
import { readRemoteBundleBytes } from '../../platform/src/protected-runtime.ts';
import { buildBackendCapabilities } from './backend-capabilities.ts';
import { dispatchManagementProcedure } from './backend-dispatch.ts';
import { dispatchProjectProcedure } from './backend-dispatch-project.ts';
import { materializeAntigravityFork } from './antigravity-eager-fork.ts';
import { Host } from '../../p0-host/src/host.ts';
import { LocalControl } from '../../p0-host/src/control.ts';
import { Files, relativePath, inside } from '../../p0-host/src/files.ts';
import { tokenHash, hash, canonical } from '../../p0-host/src/hash.ts';
import {
  hostConfigSchema,
  fail,
  publicError,
  CrossnodeError,
  browserSnapshotOptionsSchema,
} from '../../contracts/src/index.ts';
import type { Grant, HostConfig } from '../../contracts/src/index.ts';
import { userInputRequestSchema, type UserAnswer, type UserInputRecord } from '../../contracts/src/user-input.ts';
import type { ElicitationResponse } from '../../contracts/src/elicitation.ts';
import type { Operation } from '../../p0-host/src/store.ts';
import { apiSchema, procedures, rpcSchema } from './contracts.ts';
import { gitDiff, gitStatus } from '../../p0-host/src/git.ts';
import { listProjectDirectory, locateProjectFile, previewProjectFile } from './file-preview-read.ts';
import { externalCapabilities, openProjectFileExternally } from './file-open-external.ts';
import { Nodes, nodeSchema, nodeRuntimeHash } from './nodes.ts';
import { loadOrCreateClientInstanceId } from './client-instance.ts';
import { NodeConnections } from './node-connections.ts';
import { persistNodeLifecycle } from '../../connection-service/src/node-lifecycle-store.ts';
import { ConnectionAuthentication } from './connection-authentication.ts';
import { NodeTelemetry } from './node-telemetry.ts';
import { NodeOnboarding } from './node-onboarding.ts';
import {ensureRemoteControlConnection} from './remote-control-readiness.ts';
import {RemoteRuntimeBundles} from './remote-runtime-bundles.ts';
import {publishCnsInstallation} from './cns-installation-manifest.ts';
import {ensureRemoteRuntimeLayout} from './remote-runtime-layout.ts';
import {adoptRemoteControlClient} from './remote-controlled-runtime.ts';
import type {RemoteControlClient, RemoteControlHello} from './remote-control-client.ts';
import {RUNTIME_BUNDLE_FILES} from './runtime-bundle-files.ts';
import { CredentialVault } from '../../connection-service/src/credential-vault.ts';
import { AgentDiscoveryService } from './agent-discovery-service.ts';
import { readAgentModels, closeAgentModelCatalogs, observeAgentModelCatalogs,
  seedAgentModelCatalog, modelCatalogKey, catalogLookupProfile, openAgentLogin,
  resolveAntigravityLoginExecutable, antigravityLoginScopeKey, prepareRemoteAntigravityLogin } from './agent-models.ts';
import { AntigravityLoginSessionManager } from '../../agent-host/src/antigravity-login.ts';
import {
  availableAntigravityAccount,
  unauthenticatedAntigravityAccount,
} from '../../agent-host/src/antigravity-account.ts';
import { minimaxDataDirectory } from '../../agent-host/src/minimax-account.ts';
import { zcodeDataDirectory } from '../../agent-host/src/zcode-account.ts';
import { grokHomeDirectory } from '../../agent-host/src/grok-account.ts';
import { readMinimaxSessionTitle } from '../../agent-host/src/minimax-runtime.ts';
import { readGrokSessionTitle } from '../../agent-host/src/grok-runtime.ts';
import { ModelCatalogRefreshLoop } from './model-catalog-refresh.ts';
import { loadAgent } from './agent-loading.ts';
import { SwarmStore } from '../../swarm/src/index.ts';
import { SwarmService } from './swarm-service.ts';
import { declinesSwarm, requestsSwarm } from '../../contracts/src/tool-scope.ts';

const DEFAULT_PROJECT_COMMAND_SLOTS = 6;
import { refreshDshAgentConfiguration } from './agent-configuration-refresh.ts';
import { selectLocalFile } from './file-picker.ts';
import { InferenceOptionsStore, inferenceOptionsSchema, type AutoCompactOption } from '../../agent-host/src/inference-options.ts';
import { AutoCompactController } from './auto-compact.ts';
import {
  PROVIDER_DEFAULT_CORE_MCP_TOKENS,
  estimateTokensForText,
  type ContextBreakdownHints,
  type ContextBreakdownHintsQuery,
  type ContextBreakdownMemoryItem,
  type ContextBreakdownToolItem,
} from './context-breakdown.ts';
import { AgentConnectionTests } from './agent-connection-tests.ts';
import { Sessions } from './sessions.ts';
import { NativeSubagents } from './native-subagents.ts';
import { Dashboard } from './dashboard.ts';
import { DashboardQuotas } from './dashboard-quota.ts';
import { readRemoteQuota } from './remote-quota-reader.ts';
import { readQuotaProfile } from '../../agent-host/src/quota-reader.ts';
import { unavailableQuota } from '../../agent-host/src/quota-reader-contract.ts';
import { dashboardUpdateSchema } from '../../contracts/src/dashboard.ts';
import { TokenUsageStore } from './usage.ts';
import { AgentAccounts, readAgentAccount, agentAccountScope, localAccountCredentialStamp } from './agent-account.ts';
import { Conversations } from './conversations.ts';
import { ConversationCalls } from './conversation-calls.ts';
import { ConversationSideQuestions } from './conversation-side-questions.ts';
import { ConversationFeedback } from './conversation-feedback.ts';
import type { Conversation } from './conversations.ts';
import { Trash } from './trash.ts';
import { ConversationGoals } from './conversation-goals.ts';
import { localDshCommandSupport } from './dsh-command-support.ts';
import { CodexNetwork } from './codex-network.ts';
import { AgentProfiles } from './agent-profiles.ts';
import {
  previewAgentProfile,
  probeAgentProfile,
  prospectiveDirectory,
  diagnoseAgentProfile,
} from './agent-runtime.ts';
import type { AgentProfile, AgentProfileRecord } from '../../agent-host/src/profile.ts';
import { agentProfileSchema } from '../../agent-host/src/profile.ts';
import { executionHome } from '../../agent-host/src/native-config.ts';
import { MAX_IMAGE_BYTES } from '../../mcp-bridge/src/content.ts';
import { Tasks } from './tasks.ts';
import { Artifacts } from './artifacts.ts';
import { validateSessionAttachments } from './session-attachments.ts';
import { imageLimitsForProvider } from '../../agent-host/src/image-input.ts';
import { captureToolImageReceipt, captureToolMediaReceipt } from './tool-image-receipts.ts';
import { Services } from './services.ts';
import { Workspaces } from './workspaces.ts';
import { CheckoutLeases } from './checkout-leases.ts';
import { Browsers } from './browsers.ts';
import { TaskBrowsers } from './task-browsers.ts';
import { Terminals } from './terminals.ts';
import { startLocalTerminal } from './local-terminal.ts';
import { resolveTerminalTargets } from './terminal-targets.ts';
import { TerminalPreviews } from './terminal-previews.ts';
import { Backups } from './backups.ts';
import { UpdateCoordinator, type UpdateBlocker } from './update-coordinator.ts';
import { acquireHostLock, type HostLock } from '../../p0-host/src/lock.ts';
import {
  defaultServiceDirectory,
  serviceCall,
  serviceDirectory,
} from '../../connection-service/src/control.ts';
import type { ServiceMethod } from '../../connection-service/src/control.ts';
import { startService } from '../../connection-service/src/lifecycle.ts';
import { ExtensionRegistry } from '../../extensions/src/registry.ts';
import { ManagedExtensions } from './extensions.ts';
import { SkillInstalls } from './skill-installs.ts';
import type { ExtensionBinding, ExtensionDefinition } from '../../extensions/src/contracts.ts';
import { TeamStore } from '../../teams/src/store.ts';
import { AppearanceStore } from '../../teams/src/appearance.ts';
import { TeamService } from './team-service.ts';
import { SquadService } from './squad-service.ts';
import { TeamConversations } from './team-conversations.ts';
import { TeamPermissions } from './team-permissions.ts';
import { ProjectionStore, type ThreadCheckoutSummary } from './projection-store.ts';
import { HistorySearch, type HistorySourceKind } from './history-search.ts';
import { MemoryStore, type MemoryEntryRecord, type MemoryScopeKind } from './memory-store.ts';
import { CheckoutStatusCache, PRIMARY_CHECKOUT_ID } from './checkout-status-cache.ts';
import { providerCapabilitiesFor, resolveRemoteProviderExecutable } from './provider-capabilities.ts';
import { eventState } from '../../p0-host/src/event-cursor.ts';
import { CharacterAssets } from './character-assets.ts';
import { CharacterAnimations } from './character-animations.ts';
import { ConversationEvidence } from './conversation-evidence.ts';
import { Verifications } from './verifications.ts';
import { WorkbenchPreferences } from './preferences.ts';
import {
  markRequestRejected,
  requestErrorOutcome,
  recordRequestOutcome,
} from '../../contracts/src/request-outcome.ts';
export { requestErrorOutcome } from '../../contracts/src/request-outcome.ts';

const COMMAND_SUPPORT_CACHE_TTL_MS = 60_000;
const COMMAND_SUPPORT_CACHE_MAX_ENTRIES = 256;
const COMMAND_SUPPORT_CANDIDATE_SESSION_SCAN_LIMIT = 100;
const COMMAND_SUPPORT_MATCHED_SESSION_LIMIT = 20;
const COMMAND_SUPPORT_RECENT_NATIVE_EVENTS_LIMIT = 100;
const COMMAND_SUPPORT_EARLY_NATIVE_EVENTS_LIMIT = 20;

export function hostAutoCompactRequest(conversation_id: string, expected_revision: number, idempotency_key: string) {
  // The controller's logical key contains colons and may exceed the wire ID bound.
  const identity = hash(canonical([conversation_id, idempotency_key])).slice(7);
  return {
    conversation_id,
    mode: 'crossnode_cc' as const,
    id: 'auto_compact_' + identity,
    expected_revision,
    idempotency_key: 'auto_key_' + identity,
  };
}

export class Backend {
  private dshCommandSupport = new Map<string, {plan:boolean;permission:boolean;goal:boolean}>();
  private dshCommandSupportCache = new Map<
    string,
    { value: { plan: boolean; permission: boolean; goal: boolean }; expiresAt: number }
  >();
  private antigravityCommandSupportCache = new Map<
    string,
    { value: { available_commands?: AntigravityAdvertisedCommand[] }; expiresAt: number }
  >();

  private setBoundedCommandSupportCache<T>(
    cache: Map<string, { value: T; expiresAt: number }>,
    key: string,
    value: T,
    ttlMs = COMMAND_SUPPORT_CACHE_TTL_MS,
  ): T {
    if (cache.has(key)) cache.delete(key);
    cache.set(key, { value, expiresAt: Date.now() + ttlMs });
    while (cache.size > COMMAND_SUPPORT_CACHE_MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    return value;
  }

  invalidateCommandSupportCache(provider?: 'dsh' | 'antigravity'): void {
    if (!provider || provider === 'dsh') this.dshCommandSupportCache.clear();
    if (!provider || provider === 'antigravity') this.antigravityCommandSupportCache.clear();
  }

  private findSessionNativeEvent<T>(
    sessionId: string,
    matcher: (payloadJson: string) => T | undefined,
  ): T | undefined {
    const recent = this.db
      .prepare(
        `SELECT payload_json FROM session_events
         WHERE session_id=? AND kind='native.event'
         ORDER BY created_at DESC, seq DESC
         LIMIT ?`,
      )
      .all(sessionId, COMMAND_SUPPORT_RECENT_NATIVE_EVENTS_LIMIT);
    for (const row of recent) {
      const matched = matcher(String(row.payload_json));
      if (matched !== undefined) return matched;
    }
    if (recent.length >= COMMAND_SUPPORT_RECENT_NATIVE_EVENTS_LIMIT) {
      const early = this.db
        .prepare(
          `SELECT payload_json FROM session_events
           WHERE session_id=? AND kind='native.event'
           ORDER BY created_at ASC, seq ASC
           LIMIT ?`,
        )
        .all(sessionId, COMMAND_SUPPORT_EARLY_NATIVE_EVENTS_LIMIT);
      for (let i = early.length - 1; i >= 0; i--) {
        const matched = matcher(String(early[i]!.payload_json));
        if (matched !== undefined) return matched;
      }
    }
    return undefined;
  }

  async readDshCommandSupport(profile: AgentProfileRecord) {
    const absent = { plan: false, permission: false, goal: false };
    if (profile.provider !== 'dsh') {
      this.dshCommandSupport.set(profile.id + ':' + profile.revision, absent);
      return absent;
    }
    const runtimeHash =
      profile.node_id !== 'local' ? nodeRuntimeHash(this.nodes.config(profile.node_id)) : 'local';
    const cacheKey = `${profile.id}:${profile.revision}:${profile.node_id}:${profile.executable ?? ''}:${(profile.executable_args ?? []).join('\0')}:${runtimeHash}`;
    const cached = this.dshCommandSupportCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      this.dshCommandSupport.set(profile.id + ':' + profile.revision, cached.value);
      return cached.value;
    }
    let support = await localDshCommandSupport(profile);
    if (profile.node_id !== 'local') {
      const candidates = this.db
        .prepare(
          `SELECT id, node_runtime_hash, agent_profile_json FROM agent_sessions
           WHERE provider='dsh' AND node_id=?
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(profile.node_id, COMMAND_SUPPORT_CANDIDATE_SESSION_SCAN_LIMIT);
      let checked = 0;
      for (const candidate of candidates) {
        if (candidate.node_runtime_hash !== runtimeHash || !candidate.agent_profile_json) continue;
        let snapshot: { profile_id?: unknown; profile_revision?: unknown } | null = null;
        try {
          snapshot = JSON.parse(String(candidate.agent_profile_json));
        } catch {
          continue;
        }
        if (snapshot?.profile_id !== profile.id || snapshot?.profile_revision !== profile.revision) {
          continue;
        }
        const matched = this.findSessionNativeEvent(String(candidate.id), (payloadJson) => {
          if (!payloadJson.includes('crossnode/sessionConfigured')) return undefined;
          try {
            const parsed = JSON.parse(payloadJson);
            if (parsed?.native?.method !== 'crossnode/sessionConfigured') return undefined;
            const commands = parsed.native?.params?.native_commands;
            return {
              plan: commands?.plan === true,
              permission: commands?.permission === true,
              goal: commands?.goal === true,
            };
          } catch {
            return undefined;
          }
        });
        if (matched !== undefined) {
          support = matched;
          break;
        }
        if (++checked >= COMMAND_SUPPORT_MATCHED_SESSION_LIMIT) break;
      }
    }
    this.setBoundedCommandSupportCache(this.dshCommandSupportCache, cacheKey, support);
    this.dshCommandSupport.set(profile.id + ':' + profile.revision, support);
    return support;
  }
  private remotePlatformOf(nodeId: string): 'linux' | 'windows' | undefined {
    if (nodeId === 'local') return undefined;
    try {
      return this.nodes.config(nodeId).remote_platform ?? 'linux';
    } catch {
      return undefined;
    }
  }
  private normalizeAntigravityExecutable(nodeId: string, value: string): string {
    if (nodeId === 'local') {
      return process.platform === 'win32' ? path.win32.normalize(value).toLowerCase() : path.normalize(value);
    }
    if (this.remotePlatformOf(nodeId) === 'windows') {
      return path.win32.normalize(value).toLowerCase();
    }
    return path.posix.normalize(value);
  }
  /** Strictly passive read of Antigravity ACP advertised commands; never spawns `agy` or calls `session/new`. */
  async readAntigravityCommandSupport(
    profile: AgentProfileRecord,
  ): Promise<{ available_commands?: AntigravityAdvertisedCommand[] }> {
    if (profile.provider !== 'antigravity') return {};
    const expectedExe = profile.executable ? this.normalizeAntigravityExecutable(profile.node_id, profile.executable) : null;
    const cacheKey = `${profile.id}:${profile.revision}:${profile.node_id}:${expectedExe ?? ''}`;
    const cached = this.antigravityCommandSupportCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
    try {
      const catalog = await readAgentModels(
        { profile: catalogLookupProfile(profile), cached_only: true },
        this.nodes,
      );
      if (catalog.slash_commands !== undefined) {
        return this.setBoundedCommandSupportCache(this.antigravityCommandSupportCache, cacheKey, {
          available_commands: catalog.slash_commands,
        });
      }
    } catch {
      // Fall back to passive session_events lookup below.
    }
    try {
      const candidates = this.db
        .prepare(
          `SELECT id, agent_profile_json FROM agent_sessions
           WHERE provider='antigravity' AND node_id=?
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(profile.node_id, COMMAND_SUPPORT_CANDIDATE_SESSION_SCAN_LIMIT);
      let checked = 0;
      for (const candidate of candidates) {
        if (!candidate.agent_profile_json) continue;
        let snapshot: { profile_id?: unknown; executable?: unknown } | null = null;
        try {
          snapshot = JSON.parse(String(candidate.agent_profile_json));
        } catch {
          continue;
        }
        if (snapshot?.profile_id !== profile.id) continue;
        if (
          expectedExe &&
          typeof snapshot.executable === 'string' &&
          this.normalizeAntigravityExecutable(profile.node_id, snapshot.executable) !== expectedExe
        ) {
          continue;
        }
        const matched = this.findSessionNativeEvent(String(candidate.id), (payloadJson) => {
          if (!payloadJson.includes('available_commands')) return undefined;
          try {
            const parsedPayload = JSON.parse(payloadJson);
            if (
              parsedPayload?.native?.method !== 'crossnode/antigravity' ||
              parsedPayload?.native?.params?.event !== 'available_commands'
            ) {
              return undefined;
            }
            const parsed = antigravityAdvertisedCommandSchema
              .array()
              .max(100)
              .safeParse(parsedPayload.native?.params?.commands);
            return parsed.success ? { available_commands: parsed.data } : undefined;
          } catch {
            return undefined;
          }
        });
        if (matched !== undefined) {
          return this.setBoundedCommandSupportCache(this.antigravityCommandSupportCache, cacheKey, matched);
        }
        if (++checked >= COMMAND_SUPPORT_MATCHED_SESSION_LIMIT) break;
      }
    } catch {
      // Never block control resolution on historical event parsing.
    }
    return this.setBoundedCommandSupportCache(this.antigravityCommandSupportCache, cacheKey, {});
  }
  private nativeMcpControls?:ConversationMcp;
  nativeMcp(){return this.nativeMcpControls??=new ConversationMcp(this,id=>this.conversationPermissionChanges.has(id));}
  preferences: WorkbenchPreferences;
  conversationPermissionChanges = new Set<string>();
  conversationForksInFlight = new Set<string>();
  teamPermissions: TeamPermissions;
  teamConversations: TeamConversations;
  checkoutStatusCache: CheckoutStatusCache;
  projections: ProjectionStore;
  squads: SquadService;
  root: string;
  db: DatabaseSync;
  hosts = new Map<string, Host>();
  primary: string;
  private readonly bootstrapHost: Host;
  private readonly startup: Promise<void>;
  nodes: Nodes;
  nodeConnections: NodeConnections;
  connectionAuthentication: ConnectionAuthentication;
  nodeTelemetry: NodeTelemetry;
  nodeOnboarding: NodeOnboarding;
  sessions: Sessions;
  subagents: NativeSubagents;
  dashboard: Dashboard;
  autoCompact: AutoCompactController;
  dashboardQuotas?: DashboardQuotas;
  usage: TokenUsageStore;
  readonly agentAccounts: AgentAccounts;
  conversations: Conversations;
  trash: Trash;
  conversationGoals: ConversationGoals;
  conversationCalls: ConversationCalls;
  conversationSideQuestions: ConversationSideQuestions;
  conversationFeedback: ConversationFeedback;
  agentProfiles: AgentProfiles;
  codexNetwork: CodexNetwork;
  agentDiscovery: AgentDiscoveryService;
  agentTests: AgentConnectionTests;
  extensionRegistry: ExtensionRegistry;
  extensions: ManagedExtensions;
  skillInstalls: SkillInstalls;
  teamStore: TeamStore;
  teamService: TeamService;
  swarmStore: SwarmStore;
  swarmService: SwarmService;
  historySearch: HistorySearch;
  memoryStore: MemoryStore;
  appearances: AppearanceStore;
  characters: CharacterAssets;
  characterAnimations: CharacterAnimations;
  verifications: Verifications;
  tasks: Tasks;
  artifacts: Artifacts;
  services: Services;
  workspaces: Workspaces;
  checkoutLeases: CheckoutLeases;
  browsers: Browsers;
  taskBrowsers: TaskBrowsers;
  terminals: Terminals;
  terminalPreviews: TerminalPreviews;
  backups: Backups;
  updates: UpdateCoordinator;
  private readonly stopCompaction: () => Promise<void>;
  private updateRpcCount = 0;
  private updateToolCount = 0;
  private updateServiceLock?: HostLock;
  private queue = Promise.resolve();
  private readonly sendLanes = new Map<string, Promise<void>>();
  // One generation per busy conversation. Stop invalidates queued and checking
  // requests, including a second send already waiting on the first one.
  private readonly sendGenerations = new Map<string, symbol>();
  cancelUnpublishedSends(id: string) { this.sendGenerations.delete(id); }
  private admission = Promise.resolve();
  private readonly dshReads = new Map<string, ReturnType<typeof loadAgent>>();
  private reads = new Set<Promise<unknown>>();
  private opening = new Map<string, Promise<Host>>();
  closing = false;
  private compactReconciliations=new Map<string,Promise<void>>();
  private durableReconciliations=new Map<string,Promise<void>>();
  private durableObservers=new Map<string,AbortController>();
  private settledRetirements=new Map<string,Promise<void>>();
  private isSidecarConversationId(conversationId: string): boolean {
    const row = this.db
      .prepare('SELECT sidecar_of FROM conversations WHERE id=?')
      .get(conversationId);
    return row != null && row.sidecar_of != null;
  }
  private sessionAutoCompactOption(sessionId: string | null): AutoCompactOption | null {
    if (!sessionId) return null;
    try {
      const row = this.db
        .prepare('SELECT inference_options_json FROM agent_sessions WHERE id=?')
        .get(sessionId);
      if (!row?.inference_options_json) return null;
      const parsed = inferenceOptionsSchema.safeParse(JSON.parse(String(row.inference_options_json)));
      return parsed.success ? (parsed.data.auto_compact ?? null) : null;
    } catch {
      return null;
    }
  }
  private buildContextBreakdownHints(input: ContextBreakdownHintsQuery): ContextBreakdownHints {
    const mcpTools: ContextBreakdownToolItem[] = [
      {
        server: 'crossnode',
        name: 'core_tools',
        tokens: PROVIDER_DEFAULT_CORE_MCP_TOKENS[input.provider],
      },
    ];
    let skillsTotal = 0;
    let skillsTokens = 0;
    try {
      const snapshot = input.sessionId ? this.extensions.sessionSnapshot(input.sessionId) : null;
      const extensions = snapshot?.extensions ?? [];
      for (const record of extensions) {
        if (record.definition.kind === 'skill') {
          skillsTotal++;
          const desc = `${record.definition.metadata.name} ${record.definition.metadata.description ?? ''}`;
          skillsTokens += Math.max(40, estimateTokensForText(desc));
        } else if (record.definition.kind === 'mcp') {
          mcpTools.push({
            server: record.definition.name,
            name: record.definition.id,
            tokens: 450,
            deferred: true,
          });
        }
      }
    } catch {
      /* Extension metadata is advisory only. */
    }
    const memoryFiles: ContextBreakdownMemoryItem[] = [];
    try {
      if (this.preferences.get().memory_enabled) {
        const memoryText = this.memoryStore.buildPromptContext({
          project_id: input.projectId,
          agent_profile_id: input.agentProfileId ?? undefined,
        });
        if (memoryText) {
          memoryFiles.push({
            path: 'Crossnode Memory',
            tokens: estimateTokensForText(memoryText),
          });
        }
      }
    } catch {
      /* Memory metadata is advisory only. */
    }
    return {
      mcp_tools: mcpTools,
      ...(skillsTotal > 0 ? { skills: { total: skillsTotal, included: skillsTotal, tokens: skillsTokens } } : {}),
      ...(memoryFiles.length > 0 ? { memory_files: memoryFiles } : {}),
    };
  }
  private maybeTriggerHostAutoCompact(sessionId: string): void {
    try {
      const turnRow = this.db
        .prepare('SELECT conversation_id, kind FROM conversation_turns WHERE id=?')
        .get(sessionId);
      if (!turnRow?.conversation_id) return;
      const conversationId = String(turnRow.conversation_id);
      if (this.isSidecarConversationId(conversationId)) return;
      const conv = this.conversations.get(conversationId);
      const sessionRow = this.db
        .prepare("SELECT json_extract(request_json,'$.control') AS control, provider, status FROM agent_sessions WHERE id=?")
        .get(sessionId);
      if (sessionRow?.status !== 'succeeded' || this.conversations.activePathLastTurnId(conversationId) !== sessionId) return;
      const isCompactTurn = sessionRow.control === 'compact' || turnRow.kind === 'compact';
      const rawProvider = String(sessionRow?.provider ?? conv.agent_profile?.provider ?? '');
      const provider =
        rawProvider === 'codex' ||
        rawProvider === 'claude' ||
        rawProvider === 'dsh' ||
        rawProvider === 'antigravity' ||
        rawProvider === 'minimax' ||
        rawProvider === 'grok' ||
        rawProvider === 'zcode'
          ? rawProvider
          : null;
      const snap = this.dashboard.get({ project_id: conv.project_id, conversation_id: conversationId });
      const isIdle =
        !conv.active_session_id &&
        !this.conversations.interjections.hasOutstanding(conversationId);
      const runtimeLaunchedWith = this.sessionAutoCompactOption(sessionId);
      const hasActiveRuntime = this.sessions.conversationRuntimes.hasResident(conversationId);
      void this.autoCompact
        .onTurnSucceeded({
          conversationId,
          sessionId,
          provider,
          configured: conv.runtime_options.auto_compact ?? null,
          runtimeLaunchedWith,
          hasActiveRuntime,
          usedTokens: snap.context.used_tokens,
          isCompactTurn,
          isIdle,
        })
        .catch(() => {});
    } catch {
      /* Auto-compact check must never disrupt turn completion. */
    }
  }
  private reconcileSettledDurableRuntimes(nodeId:string){
    if(this.closing||nodeId==='local'||this.settledRetirements.has(nodeId))return;
    if(this.nodes.poolStatus(nodeId).manually_stopped)return;
    const signal=this.shutdownAbort.signal;
    const done=(async()=>{
      const keepRecentMain=Math.min(2,this.sessions.conversationRuntimes.nodeResidentCapacity(nodeId));
      const candidates=this.sessions.staleSettledDurableRuntimes(nodeId,{
        keepRecentMain,
        isSidecar:(conversationId)=>this.isSidecarConversationId(conversationId),
      });
      for(const candidate of candidates){
        if(this.closing||signal.aborted||this.nodes.poolStatus(nodeId).manually_stopped)return;
        try{
          await this.sessions.conversationRuntimes.retireSettledCandidate(candidate,signal);
        }catch{
          /* Busy, unconfirmed or disconnected runtimes stay untouched for a later sweep. */
        }
      }
    })().catch(()=>{});
    this.settledRetirements.set(nodeId,done);
    void done.finally(()=>{if(this.settledRetirements.get(nodeId)===done)this.settledRetirements.delete(nodeId);});
  }
  private reconcilePendingDurableTurns(nodeId:string){
    if(this.closing||nodeId==='local')return;
    for(const record of this.sessions.pendingDurableTurns(nodeId)){
      if(this.sessions.live.has(record.session_id)||this.durableReconciliations.has(record.session_id))continue;
      const signal=this.shutdownAbort.signal;
      const done=(async()=>{
        let attempt=0,cancellationDelivered=false;
        while(!this.closing&&!signal.aborted){
          if(this.nodes.poolStatus(nodeId).manually_stopped||
             !this.sessions.pendingDurableTurns(nodeId).some(item=>item.session_id===record.session_id))return;
          let observing = false;
          let runnerMissing = false;
          try{
            // Receiving saved output needs only the registered artifact path;
            // opening a project Host or restoring its grants is unnecessary.
            const imageHost=this.hosts.get(record.project_id)??{config:this.config(record.project_id)};
            this.sessions.prepareDurableImages(record,imageHost,signal);
            if(this.sessions.durableCancellationPending(record.session_id)&&!cancellationDelivered){
              const stopped=await this.sessions.conversationRuntimes.cancelDurableTurn(record,this.sessions.get(record.session_id).provider,signal);
              if(stopped?.context)this.sessions.retainStoppedDurableContext(record,stopped.context);
              cancellationDelivered=true;
            }
            const observer=new AbortController();
            let terminal:{frame:Record<string,any>;cursor:{seq:number;offset:number}}|undefined;
            this.durableObservers.set(record.session_id,observer);
            try{
              const runtimes = this.sessions.conversationRuntimes;
              let connected = false, checking = false;
              observing = true;
              await runtimes.observeDurableTurn(record,{
                cursor:this.sessions.durableCursor(record.session_id),signal:AbortSignal.any([signal,observer.signal]),
                ...(this.sessions.durableTurnDetachedByRestart?.(record.session_id) ? { revokeEndpoint: true } : {}),
                onFrame:(frame,cursor)=>{
                  if(terminal)return;
                  if(frame.type==='crossnode.runtime.done'&&frame.id===record.session_id){terminal={frame,cursor};return;}
                  this.sessions.reconcileDurableFrame(record,frame,cursor,()=>{
                  if(frame.type==='crossnode.runtime.mcp_oauth'&&this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='conversation_mcp_oauth_requests'").get())
                    this.nativeMcp().reconcileOAuthFrame(record,frame);
                  });
                },
                onConnection:(online,synchronized)=>{
                  connected = online;
                  this.sessions.durableConnection(record.session_id,online,synchronized);
                  // A missing control bundle can leave the transport retrying internally.
                  if (online || checking || terminal || !record.runner || this.sessions.durableCancellationPending(record.session_id)) return;
                  checking = true;
                  void runtimes.durableRunnerMissing(record, AbortSignal.any([signal, observer.signal])).then(missing=>{
                    if (missing && !connected && !terminal && !observer.signal.aborted) {
                      runnerMissing = true;
                      observer.abort();
                    }
                  }).catch(()=>{}).finally(()=>{checking = false;});
                },
              });
              observing = false;
              if(terminal){
                const completion=terminal as {frame:Record<string,any>;cursor:{seq:number;offset:number}};
                await this.sessions.finishDurableImages(record,['completed','failed','cancelled'].includes(completion.frame.status)?completion.frame.status:'unknown');
                signal.throwIfAborted();
                this.sessions.reconcileDurableFrame(record,completion.frame,completion.cursor);
              }
            }finally{
              observer.abort();
              if(this.durableObservers.get(record.session_id)===observer)this.durableObservers.delete(record.session_id);
            }
            if(!this.sessions.pendingDurableTurns(nodeId).some(item=>item.session_id===record.session_id))return;
          }catch(error){
            const code=publicError(error).code;
            if(signal.aborted||['NODE_CONFIG_CHANGED','AUTH_REQUIRED','NODE_AUTO_CONNECT_DISABLED','SCOPE_DENIED','VERSION_CONFLICT','RUNTIME_JOURNAL_GAP','NATIVE_SESSION_MISMATCH'].includes(code))return;
            if(cancellationDelivered&&code==='RUNTIME_TRANSPORT_LOST'){
              // close() already proved the owned worker stopped. The observer
              // drained its saved output before reporting the absent process.
              this.sessions.confirmDurableCancellation(record);return;
            }
            const raw = error as NodeJS.ErrnoException | undefined;
            const failure = raw?.code === 'ENOENT' && (!raw.path || raw.path === record.runner) ? 'ENOENT' : code;
            const pending = observing && !this.sessions.durableCancellationPending(record.session_id);
            const terminal = pending && ['ENOENT','NOT_FOUND','RUNTIME_TERMINATED'].includes(failure);
            if (pending && !terminal && !runnerMissing && record.runner && code !== 'CANCELLED') {
              runnerMissing = await this.sessions.conversationRuntimes.durableRunnerMissing(record, signal).catch(()=>false);
            }
            if(code==='RUNTIME_TRANSPORT_LOST' || terminal || runnerMissing){
              let stopped:{stopped:boolean;reason:string}|undefined;
              try{stopped=await this.sessions.conversationRuntimes.verifyDurableTurnStopped(record,this.sessions.get(record.session_id).provider,signal);}
              catch(probeError){
                if(signal.aborted||['NODE_CONFIG_CHANGED','AUTH_REQUIRED','SCOPE_DENIED','VERSION_CONFLICT'].includes(publicError(probeError).code))return;
              }
              if(signal.aborted || this.sessions.live.has(record.session_id))return;
              if(stopped?.stopped){
                if(this.sessions.durableCancellationPending(record.session_id))this.sessions.confirmDurableCancellation(record);
                else this.sessions.markDurableRuntimeInterrupted(record,stopped.reason);
                return;
              }
              if ((terminal || runnerMissing) && stopped?.reason !== 'RUNTIME_STILL_RUNNING' &&
                  stopped?.reason !== 'RUNTIME_HOME_IN_USE' && !this.sessions.durableCancellationPending(record.session_id)) {
                this.sessions.markDurableObservationLost(record, runnerMissing ? 'RUNNER_MISSING' : failure);
                return;
              }
            }
            if(code==='CANCELLED'&&this.sessions.durableCancellationPending(record.session_id))continue;
          }
          await delay([1000,2000,5000][Math.min(attempt++,2)],undefined,{signal});
        }
      })().catch(()=>{});
      this.durableReconciliations.set(record.session_id,done);
      void done.finally(()=>{if(this.durableReconciliations.get(record.session_id)===done)this.durableReconciliations.delete(record.session_id);});
    }
  }
  private reconcilePendingCompacts(nodeId:string){
    if(this.closing||nodeId==='local')return;
    for(const job of this.sessions.pendingCompactJobs(nodeId)){
      // Live jobs already own their observer; this path reconciles jobs left
      // behind by a Host restart or an earlier disconnected observation.
      if(this.sessions.live.has(job.session_id)||this.compactReconciliations.has(job.session_id))continue;
      const signal=this.shutdownAbort.signal;
      const done=(async()=>{
        let attempt=0;
        while(!this.closing&&!signal.aborted){
          if(!this.sessions.pendingCompactJobs(nodeId).some(item=>item.session_id===job.session_id))return;
          if(this.nodes.poolStatus(nodeId).manually_stopped)return;
          try{
            const observed=await this.sessions.conversationRuntimes.readCompactJobReceipt(job,signal);
            attempt=0;
            if(observed.state==='completed'&&observed.receipt){
              this.sessions.reconcileCompactJobReceipt(job.session_id,observed.receipt,job.lease_sha256);
              return;
            }
            if(['failed','cancelled','unknown'].includes(observed.state))return;
          }catch(error){
            if(signal.aborted||['NODE_CONFIG_CHANGED','AUTH_REQUIRED','NODE_AUTO_CONNECT_DISABLED','SCOPE_DENIED'].includes(publicError(error).code))return;
          }
          await delay([1000,2000,5000][Math.min(attempt++,2)],undefined,{signal});
        }
      })().catch(()=>{});
      this.compactReconciliations.set(job.session_id,done);
      void done.finally(()=>{if(this.compactReconciliations.get(job.session_id)===done)this.compactReconciliations.delete(job.session_id);});
    }
  }
  prewarmRuntime(nodeId: string) {
    if (this.closing || nodeId === 'local' || !this.nodes.live.has(nodeId)) return;
    // Code only: no conversation, credential grant, CLI, or model request is created.
    void this.sessions.conversationRuntimes.prewarmNode(nodeId).catch((error) => {
      if (this.closing) return;
      try {
        this.db
          .prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
          .run(
            'runtime.prewarm_failed',
            JSON.stringify({ node_id: nodeId, code: publicError(error).code }),
            new Date().toISOString(),
          );
      } catch {
        /* Background preparation must not affect node connection or shutdown. */
      }
    });
  }
  private recordClaudePrewarm(payload: Record<string, unknown>) {
    try {
      this.db.prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
        .run('runtime.claude_prewarm', JSON.stringify(payload), new Date().toISOString());
    } catch { /* Optional diagnostics must not change execution or shutdown. */ }
  }
  // Order selections before opening a project. A slow open must not claim a newer tab's node slot.
  private readonly pendingPrewarmOpens = new Map<string, { conversationId: string }>();
  async prepareFreshClaudeConversation(conversation: Conversation, trigger: 'created' | 'selected' | 'updated' = 'created') {
    const skipped = (reason: string) => this.recordClaudePrewarm({ conversation_id: conversation.id,
      stage: 'selection', trigger, reason });
    const isFresh = !conversation.turn_count && !conversation.last_session_id;
    const mode: 'fresh' | 'resume' = isFresh ? 'fresh' : 'resume';
    const eligible = (value: Conversation) => !this.closing &&
      !value.active_session_id && !value.archived && !value.deleted && !value.forked && !value.native_fork_pending &&
      (isFresh ? (!value.turn_count && !value.last_session_id) : (value.turn_count > 0 || !!value.last_session_id));
    if (!eligible(conversation)) { skipped('not_empty_or_unavailable'); return; }
    const profile = this.agentProfiles.get(conversation.agent_profile_id);
    const caps = providerCapabilitiesFor(profile.provider);
    if (profile.archived_at) { skipped('profile_archived'); return; }
    if (profile.provider==='codex' && profile.node_id!=='local' && trigger!=='updated' && this.nodes.live.has(profile.node_id))
      this.codexNetwork?.remote?.selectedProfile(profile.id);
    if (trigger === 'selected') {
      this.pendingPrewarmOpens.delete(profile.node_id);
      this.sessions.conversationRuntimes.noteResidentSelection?.(conversation.id);
    }
    if (mode === 'resume' && this.sessions.conversationRuntimes.hasAliveResident?.(conversation.id)) {
      skipped('resident_alive');
      return;
    }
    const remoteHistory = mode === 'resume' && profile.node_id !== 'local' && profile.provider !== 'dsh' &&
      conversation.last_session_id && this.nodes.live.has(profile.node_id);
    if (remoteHistory && trigger === 'selected') {
      // Prepare node components in parallel, even when the provider (e.g. Claude)
      // does not have a safe native history prewarm API.
      this.prewarmRuntime(profile.node_id);
      if (!caps?.resume_prewarm) {
        await this.sessions.prepareHistoryDirectory(conversation.id,conversation.project_id,profile.node_id,conversation.last_session_id!);
        skipped('resume_prewarm_unsupported');
        return;
      }
    }
    if (!(mode === 'resume' ? caps?.resume_prewarm : caps?.fresh_prewarm)) {
      skipped(mode === 'resume' ? 'resume_prewarm_unsupported' : 'fresh_prewarm_unsupported');
      return;
    }
    const claudeHistory = mode==='resume' && profile.provider==='claude';
    if (claudeHistory && (!remoteHistory || trigger!=='selected')) { skipped('history_not_selected'); return; }
    if (profile.provider === 'claude' && !claudeHistory && !conversation.settings.native_controls) {
      skipped('native_controls_missing');
      return;
    }
    if (profile.node_id !== 'local' && !this.nodes.live.has(profile.node_id)) {
      skipped('node_disconnected');
      return;
    }
    const inference = conversation.runtime_options;
    const { revision, created_at, updated_at, archived_at, ...base } = profile;
    const effective = agentProfileSchema.parse({ ...base,
      ...(inference.model === undefined ? {} : { model: inference.model ?? undefined }),
      ...(inference.reasoning_effort === undefined ? {} : { reasoning_effort: inference.reasoning_effort ?? undefined }),
      ...(inference.model_provider === undefined ? {} : { model_provider: inference.model_provider ?? undefined }),
      ...(inference.subagent_policy === undefined ? {} : { subagent_policy: inference.subagent_policy ?? undefined }),
    });
    const snapshot = previewAgentProfile({ ...effective, revision, created_at, updated_at, archived_at }, this.nodes);
    const selection = {conversationId:conversation.id};
    this.pendingPrewarmOpens.set(profile.node_id, selection);
    await (async () => {
      if (remoteHistory && !(await this.sessions.prepareHistoryDirectory(
          conversation.id,conversation.project_id,profile.node_id,conversation.last_session_id!))) {
        skipped('saved_runtime_retained'); return;
      }
      if (this.pendingPrewarmOpens.get(profile.node_id) !== selection) { skipped('selection_changed'); return; }
      const history = claudeHistory ? this.sessions.claudeHistoryTarget(
        conversation.id,conversation.project_id,snapshot,conversation.last_session_id!) : undefined;
      if (claudeHistory && !history) { skipped('history_not_confirmed'); return; }
      const host = await this.open(conversation.project_id);
      if (this.pendingPrewarmOpens.get(profile.node_id) !== selection) { skipped('selection_changed'); return; }
      const checkoutId = conversation.checkout_id ?? PRIMARY_CHECKOUT_ID;
      const checkout = host.checkouts?.getOptional(checkoutId);
      if (checkoutId !== PRIMARY_CHECKOUT_ID && checkout?.status !== 'ready' && checkout?.status !== 'ready_degraded') {
        skipped('checkout_unavailable'); return;
      }
      let codexThread: 'new' | {source:string;native:string;directory:string} | undefined;
      if (profile.provider==='codex' && !snapshot.runtime?.swarm && !this.isSidecarConversationId?.(conversation.id) &&
          (conversation.settings.work_mode??'default')==='default') {
        if (isFresh) codexThread='new';
        else if (conversation.last_session_id && this.conversations.activePathLastTurnId?.(conversation.id)===conversation.last_session_id) {
          try { codexThread=this.sessions.codexStandbyTarget(conversation.id,conversation.project_id,snapshot,conversation.last_session_id); }
          catch { /* An unverified history can still use process-only prewarming. */ }
        }
      }
      const runtimeOptions = canonical(conversation.runtime_options);
      const nativeControls = canonical(conversation.settings.native_controls ?? null);
      const valid = () => {
        if (host.closed || (profile.node_id !== 'local' && !this.nodes.live.has(profile.node_id))) return false;
        if (mode === 'resume' && this.sessions.conversationRuntimes.hasAliveResident?.(conversation.id)) return false;
        const current = this.conversations.get(conversation.id);
        return eligible(current) && current.last_session_id === conversation.last_session_id && (current.checkout_id ?? PRIMARY_CHECKOUT_ID) === checkoutId &&
          (!checkout || host.checkouts.getOptional(checkoutId)?.generation === checkout.generation) &&
          (!codexThread || (current.settings.work_mode??'default')==='default') &&
          canonical(current.runtime_options) === runtimeOptions &&
          canonical(current.settings.native_controls ?? null) === nativeControls &&
          current.agent_profile_id === profile.id && this.agentProfiles.get(profile.id).revision === profile.revision;
      };
      this.recordClaudePrewarm({ conversation_id: conversation.id, node_id: profile.node_id,
        stage: 'selection', trigger, reason: 'eligible' });
      await this.sessions.conversationRuntimes.prepareFreshConversation({
        conversationId: conversation.id,
        host,
        profile: snapshot,
        history, codexThread,
        ...(conversation.settings.native_controls ? { nativeControls: conversation.settings.native_controls } : {}),
        mode,
        ...(checkout ? { checkout: { id: checkoutId, generation: checkout.generation,
          code_root: checkout.code_root, root_fs_id: checkout.root_fs_id } } : {}),
        valid,
      });
    })().catch(error => {
      if (!this.closing) try {
        this.db.prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
          .run('runtime.claude_prewarm_failed', JSON.stringify({conversation_id:conversation.id,
            node_id:profile.node_id,code:publicError(error).code}), new Date().toISOString());
      } catch { /* Optional preparation cannot fail the create request. */ }
    }).finally(() => {
      if (this.pendingPrewarmOpens.get(profile.node_id) === selection) this.pendingPrewarmOpens.delete(profile.node_id);
    });
  }
  private closeTask?: Promise<void>;
  readonly shutdownAbort = new AbortController();
  get shutdownSignal(): AbortSignal { return this.shutdownAbort.signal; }
  onShutdownStage?: (stage: string, phase: 'begin' | 'end') => void;
  connectionServiceDirectory: string;
  defaultConnectionService: boolean;
  private resourceTimer?: ReturnType<typeof setInterval>;
  private goalTimer?: ReturnType<typeof setInterval>;
  private usageLimitTimer?: ReturnType<typeof setInterval>;
  private streamPruneTimer?: ReturnType<typeof setTimeout>;
  catalogRefresh?: ModelCatalogRefreshLoop;
  accountRefresh?: ModelCatalogRefreshLoop<AgentProfileRecord>;
  antigravityLogins: AntigravityLoginSessionManager;
  private resourceSampling?: Promise<void>;
  private static readonly MAX_PROJECT_CONFIG_CACHE = 256;
  private parsedProjectConfigCache = new Map<string, HostConfig>();
  private boundGrantIds = new WeakMap<Host, Set<string>>();
  private closedPendingSummaryCache = new Map<
    string,
    { key: string; approvals: number; questions: number; reconciliation: number }
  >();
  /** Folder of the "No folder" project, created on first use (see no-folder-project.ts). */
  readonly noFolderRoot: string;
  constructor(
    host: Host,
    options: { connectionServiceDirectory?: string; allowQuotaReads?: boolean; noFolderRoot?: string } = {},
  ) {
    this.noFolderRoot = options.noFolderRoot ?? defaultNoFolderRoot();
    this.connectionServiceDirectory =
      options.connectionServiceDirectory ?? defaultServiceDirectory();
    this.defaultConnectionService = options.connectionServiceDirectory === undefined;
    this.root = path.join(host.config.state_dir, 'coordinator');
    this.primary = host.config.workspace.id;
    this.bootstrapHost = host;
    // The parent state directory was validated and is owned by this Host.
    this.db = openSqliteDatabase(path.join(host.config.state_dir, 'catalogue.sqlite'), { profile: 'catalogue' });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY,name TEXT NOT NULL,config_json TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS project_removals(project_id TEXT PRIMARY KEY NOT NULL,removed_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS management_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT NOT NULL,payload_json TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS management_requests(request_id TEXT PRIMARY KEY,request_hash TEXT NOT NULL,status TEXT NOT NULL,result_json TEXT);`);
    this.db.function(
      '_invalidate_project_config_cache',
      { deterministic: false, directOnly: false },
      (projectId) => {
        if (typeof projectId === 'string') this.parsedProjectConfigCache.delete(projectId);
        else this.parsedProjectConfigCache.clear();
        return 0;
      },
    );
    this.db.exec(`
      CREATE TEMP TRIGGER IF NOT EXISTS _projects_config_cache_ins
        AFTER INSERT ON projects
        BEGIN SELECT _invalidate_project_config_cache(NEW.id); END;
      CREATE TEMP TRIGGER IF NOT EXISTS _projects_config_cache_upd
        AFTER UPDATE OF id, config_json ON projects
        BEGIN
          SELECT _invalidate_project_config_cache(OLD.id);
          SELECT _invalidate_project_config_cache(NEW.id);
        END;
      CREATE TEMP TRIGGER IF NOT EXISTS _projects_config_cache_del
        AFTER DELETE ON projects
        BEGIN SELECT _invalidate_project_config_cache(OLD.id); END;`);
    this.agentAccounts = new AgentAccounts(this.db, scope=>this.accountChanged(scope));
    this.antigravityLogins = new AntigravityLoginSessionManager({
      onSucceeded: ({ executable, email, nodeId }) =>
        this.handleAntigravityLoginSucceeded(executable, email, nodeId ?? 'local'),
    });
    this.updates = new UpdateCoordinator({
      stateDirectory: host.config.state_dir, catalogue: this.db,
      projects: () => this.db.prepare('SELECT id FROM projects').all().map(row => {
        const id = String(row.id);
        const config = this.config(id);
        return { id, state_dir: config.state_dir, database: this.hosts.get(id)?.store.db,
          binding: { node_id: config.node_id, workspace_root: config.workspace.root } };
      }),
      blockers: () => this.updateBlockers(),
      externalBlockers: async () => {
        try {
          await serviceCall(this.connectionServiceDirectory, 'connections.list', {}, 3000);
          return [{ code: 'UPDATE_SHARED_SERVICE_RUNNING', count: 1,
            message: '共享连接服务仍在运行，请先停止服务后重试更新。' }];
        } catch (error) {
          if (!['ENOENT','ECONNREFUSED'].includes(String((error as NodeJS.ErrnoException).code)))
            return [{ code: 'SHARED_CONNECTIONS_UNCONFIRMED', count: 1, message: '尚未确认共享连接服务已停止。' }];
        }
        try {
          // ServiceControl.open takes the same lock before opening its catalogue.
          // Hold it across the prepared checkpoint/Host shutdown to prevent a new
          // supervisor from racing the install, even if no service existed yet.
          await fs.mkdir(this.connectionServiceDirectory, { recursive: true, mode: 0o700 });
          const stat = await fs.lstat(this.connectionServiceDirectory);
          if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe service state');
          this.updateServiceLock = await acquireHostLock(await fs.realpath(this.connectionServiceDirectory));
          void this.updateServiceLock.lost?.then(() => this.updates.cancel()).catch(() => {});
          return [];
        } catch { return [{ code: 'UPDATE_SHARED_SERVICE_RUNNING', count: 1, message: '共享连接服务仍占用运行目录。' }]; }
      },
      releaseExternal: async () => {
        // Closing retains the supervisor gate until the databases have closed.
        if (this.closing) return;
        const lock = this.updateServiceLock; await lock?.close();
        if (this.updateServiceLock === lock) this.updateServiceLock = undefined;
      },
    });
    this.preferences = new WorkbenchPreferences(this.db);
    this.memoryStore = new MemoryStore(this.db, {
      stateDir: host.config.state_dir,
      onChange: (entry) => this.emitMemoryUpdated(entry),
    });
    const savedPreferences = this.preferences.get();
    if (savedPreferences.last_route && this.isProjectRemoved(savedPreferences.last_route.project_id))
      this.preferences.set(savedPreferences.locale, null);
    const stored = this.db.prepare('SELECT config_json FROM projects WHERE id=?').get(this.primary);
    if (stored) {
      const config = hostConfigSchema.parse(JSON.parse(String(stored.config_json)));
      if (
        config.node_id !== host.config.node_id ||
        path.relative(config.workspace.root, host.files.root) !== '' ||
        path.relative(config.state_dir, host.config.state_dir) !== ''
      )
        fail('SCOPE_DENIED', 'Catalogue is bound to a different workspace.');
      host.config = config;
    } else
      this.db
        .prepare('INSERT INTO projects VALUES(?,?,?,?)')
        .run(this.primary, this.primary, JSON.stringify(host.config), new Date().toISOString());
    this.cacheProjectConfig(this.primary, host.config);
    this.bindGrants(host);
    const bootstrapRemoved = this.isProjectRemoved(this.primary);
    if (!bootstrapRemoved) this.hosts.set(this.primary, host);
    const clientInstanceId = loadOrCreateClientInstanceId(host.config.state_dir);
    this.nodes = new Nodes(this.db, { clientInstanceId });
    observeAgentModelCatalogs(this.nodes, (profile, catalog) => {
      if (this.closing) return;
      if (profile.provider === 'antigravity') {
        this.invalidateCommandSupportCache('antigravity');
        if (catalog.reason === 'AUTHENTICATION_REQUIRED') {
          this.recordAntigravityAuthRequired(profile);
        } else if (!catalog.reason && catalog.account?.signed_in) {
          this.recordAntigravityAvailable(profile, { subscription: catalog.account.plan ?? null });
        }
      }
      this.db.prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
        .run('model_catalog.updated', JSON.stringify({ node_id: profile.node_id, provider: profile.provider }), new Date().toISOString());
    });
    this.nodes.credentialVault = new CredentialVault(
      path.join(host.config.state_dir, 'ssh-credentials'),
    );
    this.connectionAuthentication = new ConnectionAuthentication(
      this.nodes,
      (method, params = {}, signal) =>
        serviceCall(
          this.connectionServiceDirectory,
          method,
          params,
          undefined,
          this.connectionSignal(signal),
        ),
    );
    this.nodeConnections = new NodeConnections(
      this.nodes,
      (method, params = {}, signal) =>
        serviceCall(
          this.connectionServiceDirectory,
          method,
          params,
          undefined,
          this.connectionSignal(signal),
        ),
      async (node, enabled) => {
        const directory = await serviceDirectory(this.connectionServiceDirectory);
        persistNodeLifecycle(directory, node, enabled);
      },
    );
    this.nodes.beforeAutomaticConnect = (id, signal) => {
      if (this.closing) fail('BUSY', 'Coordinator is shutting down.');
      this.updates.assertAvailable();
      return this.nodeConnections.assertAutomatic(id, signal);
    };
    this.nodeTelemetry = new NodeTelemetry(this.nodes, this.nodeConnections);
    this.connectionAuthentication.prepare = (id, signal) =>
      this.nodeConnections.prepareBridge(id, signal);
    this.connectionAuthentication.beforeRestore = (signal) =>
      this.nodeConnections.registerParents(signal);
    this.nodeOnboarding = new NodeOnboarding(this.db, this.nodes,{prepareRuntime:async options=>{
      const layout=await ensureRemoteRuntimeLayout(options);
      const files=Object.fromEntries(await Promise.all([...RUNTIME_BUNDLE_FILES].sort().map(async name=>
        [name,await readRemoteBundleBytes(name,new URL('../../../dist/remote/'+name,import.meta.url))] as const)));
      const hashes=Object.fromEntries(Object.entries(files).map(([name,bytes])=>[name,createHash('sha256').update(bytes).digest('hex')]));
      const sizes=Object.fromEntries(Object.entries(files).map(([name,bytes])=>[name,bytes.length]));
      const version=createHash('sha256').update(JSON.stringify(hashes)).digest('hex');
      const bundleDirectory=options.layout==='content_addressed'
        ?(await new RemoteRuntimeBundles().ensure({nodes:options.nodes,nodeId:options.nodeId,projectId:'onboarding',files,hashes,signal:options.signal})).directory
        :options.configuration.remote_root;
      let retained:RemoteControlClient|undefined, hello:RemoteControlHello|undefined, adopted=false;
      try {
        await ensureRemoteControlConnection({...options,bundleDirectory,
          clientInstanceId:this.nodes.clientInstanceId,
          controlBytes:files['crossnode-control-service.mjs'],controlVersion:hashes['crossnode-control-service.mjs'],executionUid:layout.uid??undefined,
          retainClient:(client,observed)=>{retained=client;hello=observed;}});
        if(!retained||!hello){
          if(options.layout==='content_addressed')fail('CNS_PREPARATION_UNAVAILABLE','The existing CNS components were not verified.');
          return;
        }
        const verified=await retained.verifyBundle({roots:[bundleDirectory],hashes,sizes},options.signal);
        if(verified?.directory!==bundleDirectory)
          fail('RUNTIME_BUNDLE_CHANGED','CNS installation changed during registration; inspect the installation again.');
        await publishCnsInstallation({...options,bundleDirectory,files,hashes});
        const client=retained;
        return {
          adopt:async(nodeId:string,signal:AbortSignal)=>{
            signal.throwIfAborted();
            const adoptedHello=adoptRemoteControlClient(this.nodes,nodeId,bundleDirectory,hashes['crossnode-control-service.mjs'],client);
            await this.sessions.conversationRuntimes.adoptCnsPreparation(nodeId,{
              layout,bundleDirectory,hello:adoptedHello,version,
            });
            signal.throwIfAborted();
            adopted=true;
          },
          dispose:()=>{if(!adopted)client.close();},
        };
      } catch(error) { if(!adopted)retained?.close();throw error; }
    }});
    this.agentProfiles = new AgentProfiles(this.db, {
      executable: (profile) => {
        if (profile.node_id === 'local') return undefined;
        const node = this.nodes.config(profile.node_id);
        return resolveRemoteProviderExecutable(profile.provider, node);
      },
    });
    this.agentDiscovery = new AgentDiscoveryService(this.db, this.nodes, {
      profiles: () => this.agentProfiles.list(),
      projectDirectories: () =>
        this.db
          .prepare('SELECT id FROM projects WHERE id NOT IN (SELECT project_id FROM project_removals)')
          .all()
          .map((row) => this.config(String(row.id)).workspace.root),
    });
    this.sessions = new Sessions(this.db, this.nodes, this.agentProfiles);
    this.codexNetwork = new CodexNetwork(this.agentProfiles,{nodes:this.nodes});
    this.sessions.conversationRuntimes.codexRoute = profile => this.codexNetwork.route(profile);
    this.sessions.conversationRuntimes.onCodexFallback = (id,node,binding,revision) => {
      if (node==='local') {this.codexNetwork.fallback(id);return false;}
      return !!binding && this.codexNetwork.remote?.fallback(id,node,binding,revision)===true;
    };
    this.sessions.conversationRuntimes.nodeMemoryBytes = (nodeId) => this.nodeTelemetry.memoryBytes(nodeId);
    this.sessions.conversationRuntimes.isSidecarConversation = (conversationId) =>
      this.isSidecarConversationId(conversationId);
    this.sessions.conversationRuntimes.onModelCatalog = (profile, catalog) => {
      if (!this.closing) {
        if (profile.provider === 'antigravity' && !catalog.reason && catalog.account?.signed_in) {
          this.recordAntigravityAvailable(profile, { subscription: catalog.account.plan ?? null });
        }
        void seedAgentModelCatalog(profile, catalog, this.nodes).catch(() => {});
      }
    };
    this.sessions.conversationRuntimes.onPrewarmDiagnostic = payload => this.recordClaudePrewarm(payload);
    this.sessions.conversationRuntimes.onElicitationCompleted=(scope,frame)=>{
      const host=this.hosts.get(scope.projectId);
      if(host&&!host.closed)applyNativeElicitationCompletion(this.db,host,scope,frame);
    };
    this.sessions.onDurableCancellationRequested=record=>{
      this.durableObservers.get(record.session_id)?.abort();
      this.reconcilePendingDurableTurns(record.node_id);
    };
    this.nodes.onConnect = (nodeId) => {
      this.sessions.scheduler.resetNode(nodeId,this.nodes.connectionGeneration(nodeId));
      this.prewarmRuntime(nodeId);
      this.reconcilePendingCompacts(nodeId);
      this.reconcilePendingDurableTurns(nodeId);
      this.reconcileSettledDurableRuntimes(nodeId);
      this.catalogRefresh?.notify(); this.accountRefresh?.notify();
      // Initial startup, manual connect and automatic reconnect share this boundary.
      this.nodes.onTransportEvent?.({kind:'runtime_connected', node_id:nodeId});
    };
    queueMicrotask(()=>{
      if(!this.closing){
        for(const nodeId of new Set(this.sessions.pendingCompactJobs().map(job=>job.node_id)))this.reconcilePendingCompacts(nodeId);
        for(const nodeId of new Set(this.sessions.pendingDurableTurns().map(record=>record.node_id)))this.reconcilePendingDurableTurns(nodeId);
      }
    });
    const readCpuTotals = () =>
      os.cpus().reduce(
        (n, c) => ({
          idle: n.idle + c.times.idle,
          total: n.total + Object.values(c.times).reduce((a, b) => a + b, 0),
        }),
        { idle: 0, total: 0 },
      );
    let previousCpu: { idle: number; total: number } | null = readCpuTotals();
    const sampleLocal = () => {
      const cpu = readCpuTotals();
      const prev = previousCpu;
      previousCpu = cpu;
      const total = prev ? cpu.total - prev.total : 0,
        idle = prev ? cpu.idle - prev.idle : 0;
      this.sessions.scheduler.sample('local', {
        received_at: new Date().toISOString(),
        cpu_percent: total > 0 ? Math.max(0, Math.min(100, 100 * (1 - idle / total))) : null,
        available_bytes: os.freemem(),
      });
    };
    this.sessions.prepareNode = async (nodeId, signal) => {
      if (nodeId === 'local') {
        signal.throwIfAborted();
        sampleLocal();
        return;
      }
      await this.nodes.ensureConnected(nodeId, signal);
      // Hardware telemetry is sampled by the background sampler. It must not
      // sit on the critical path for every chat message: the remote collector
      // can take several seconds and does not affect Agent readiness.
    };
    this.agentTests = new AgentConnectionTests(
      this.db,
      this.nodes,
      path.join(host.config.state_dir, 'agent-connection-tests'),
      {
        validate: (profile) => this.validateAgentStorage(profile),
        busy: (profile) =>
          [...this.sessions.live.keys()].some((id) => {
            const session = this.sessions.get(id);
            return session.node_id === profile.node_id && session.provider === profile.provider;
          }),
      },
    );
    this.sessions.externalRuntimeBusy = (nodeId, provider) =>
      this.agentTests.isRuntimeBusy(nodeId, provider);
    this.sessions.assertNewSession = () => this.updates.assertAvailable();
    const nodeBusy = this.nodes.isInUse;
    this.nodes.isInUse = (nodeId) => nodeBusy(nodeId) || this.agentTests.isNodeBusy(nodeId);
    const nodeDisconnect = this.nodes.onDisconnect;
    this.nodes.onDisconnect = (nodeId) => {
      nodeDisconnect(nodeId);
      this.codexNetwork.remote?.disconnected(nodeId);
      this.sessions.conversationRuntimes.onNodeDisconnected(nodeId);
      this.sessions.scheduler.resetNode(nodeId, this.nodes.connectionGeneration(nodeId));
      this.agentTests.cancelNode(nodeId);
      this.nodeTelemetry.invalidate(nodeId);
      void this.terminals?.closeNode(nodeId);
      void this.terminalPreviews?.closeNode(nodeId);
    };
    this.nodes.onTransportEvent = (event) => {
      if (this.closing) return;
      try {
        this.db
          .prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
          .run(`nodes.${event.kind}`, JSON.stringify(event), new Date().toISOString());
      } catch {
        /* Optional transport diagnostics must not affect node connection or shutdown. */
      }
    };
    this.extensionRegistry = new ExtensionRegistry(this.db);
    this.extensions = new ManagedExtensions(this.db, this.extensionRegistry);
    this.extensions.onElicitation = async (grant,request,signal) => {
      const projectHost = this.requireOpen(grant.workspace_id);
      const session = this.db.prepare('SELECT provider,node_id FROM agent_sessions WHERE id=? AND project_id=? AND grant_id=?').get(grant.session_id,grant.workspace_id,grant.id);
      if (!session || session.provider === 'antigravity' || session.provider === 'minimax' || session.provider === 'zcode' || session.provider === 'grok') return {action:'cancel'};
      const parent = projectHost.store.lookup(grant.id,request.parent_key);
      if (!parent || parent.tool !== 'mcp_call' || !['accepted','running'].includes(parent.status)) return {action:'cancel'};
      const intent = projectHost.store.operationRequest(parent.id) as {extension_id?:string;tool?:string};
      if (intent.extension_id !== request.extension_id || intent.tool !== request.tool) return {action:'cancel'};
      this.assertConversationGrant(grant.workspace_id,grant.id);
      return projectHost.awaitUserElicitation(grant,{
        idempotency_key:'elicitation-'+hash(canonical([request.extension_id,request.tool,request.parent_key,typeof request.request_id,request.request_id])),
        provider:session.provider === 'codex' ? 'codex' : session.provider === 'dsh' ? 'dsh' : 'claude',
        native_tool:'mcp_elicitation',execution_node:projectHost.config.node_id,questions:[],elicitation:request.elicitation,
        ...(projectHost.store.operationSource(parent.id) ? {source:projectHost.store.operationSource(parent.id)!} : {}),
      },signal,request.onCompletion);
    };
    this.skillInstalls = new SkillInstalls(this.db, this.extensionRegistry);
    this.extensions.installedSkills = (sessionId) => {
      const snapshot = this.extensions.sessionSnapshot(sessionId);
      const context = snapshot ? {...snapshot.context, provider: snapshot.context.provider} : undefined;
      const sourceIds = this.db.prepare(`SELECT DISTINCT installs.session_id FROM skill_installs installs
        JOIN conversation_turns original ON original.id=installs.session_id
        JOIN conversation_turns current ON current.conversation_id=original.conversation_id
        WHERE current.id=? AND installs.record_json IS NOT NULL`).all(sessionId);
      const ids = new Set([sessionId, ...sourceIds.map(row => String(row.session_id))]);
      return [...ids].flatMap(id => this.skillInstalls.sessionRecords(id, context));
    };
    this.sessions.extensions = this.extensions;
    setImmediate(() => {
      if (!this.closing) void this.extensions.probeMissingLocal().catch(() => {});
    }).unref();
    this.tasks = new Tasks(this.db, this.sessions);
    this.artifacts = new Artifacts(this.db);
    this.services = new Services(this.db);
    this.workspaces = new Workspaces(this.db);
    this.checkoutLeases = new CheckoutLeases(this.db);
    this.sessions.checkoutLeases = this.checkoutLeases;
    this.sessions.primaryWritePolicy = (projectId) =>
      this.workspaces.policyGet(projectId).primary_write_policy;
    this.checkoutStatusCache = new CheckoutStatusCache(this.db);
    this.browsers = new Browsers(this.artifacts, this.db, host.config.state_dir);
    this.sessions.onSessionClosed = sessionId => this.browsers.releaseSession(sessionId);
    this.taskBrowsers = new TaskBrowsers(this.db, this.browsers, this.services);
    this.taskBrowsers.isControlPort = (port) => [...this.hosts.values()].some(host => {
      const address = host.server?.address();
      return address && typeof address !== 'string' && address.port === port;
    });
    this.backups = new Backups(this.db, host.config.state_dir);
    this.appearances = new AppearanceStore(this.db, {
      assertAgentProfile: (profileId) => {
        this.agentProfiles.get(profileId);
      },
    });
    // Historical team rows still resolve existing approval, usage and session evidence.
    this.teamStore = new TeamStore(this.db);
    this.characters = new CharacterAssets(this.db);
    this.characterAnimations = new CharacterAnimations(this.db, {
      stateDirectory: host.config.state_dir,
      assertProfile: (id) => {
        this.agentProfiles.get(id);
      },
      onChange: (kind, payload) => {
        if (!this.closing)
          this.db
            .prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
            .run(kind, JSON.stringify(payload), new Date().toISOString());
      },
    });
    this.verifications = new Verifications(this.db, this.teamStore);
    this.teamService = new TeamService(this.db, this.teamStore, this.appearances, {
      host: (projectId) => this.requireOpen(projectId),
      profiles: this.agentProfiles,
      nodes: this.nodes,
      sessions: this.sessions,
      tasks: this.tasks,
      extensions: this.extensions,
      characterAsset: (id) => this.characters.optional(id),
      validateAgentStorage: (profileId) =>
        this.validateAgentStorage(this.agentProfiles.get(profileId)),
      issueGrant: async (input) =>
        (await this.dispatchProject('grants.issue', procedures['grants.issue'].parse(input))) as {
          id: string;
        },
    });
    this.swarmStore = new SwarmStore(this.db);
    this.swarmService = new SwarmService(this.db, this.swarmStore, {
      refreshDshConfiguration: (profileId) => this.refreshOwnerDshConfiguration(profileId),
      host: (projectId) => this.requireOpen(projectId),
      profiles: this.agentProfiles,
      sessions: this.sessions,
      workspaces: this.workspaces,
      checkoutLeases: this.checkoutLeases,
      getSwarmAutoBootstrapMode: () => this.preferences.get().swarm_auto_bootstrap,
      progressCommentary: () => this.preferences.get().interleaved_progress_commentary,
      scheduler: this.sessions.scheduler,
      issueGrant: async (input) =>
        (await this.dispatchProject('grants.issue', procedures['grants.issue'].parse(input))) as {
          id: string;
        },
      event: (kind, payload) => {
        this.db
          .prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
          .run(kind, JSON.stringify(payload), new Date().toISOString());
        const projectId = (payload as { project_id?: string } | null)?.project_id;
        const host = projectId ? this.hosts.get(projectId) : undefined;
        if (host && !host.closed) host.store.event('local-owner', null, kind, payload);
        if (kind === 'swarm.board.posted') {
          const p = payload as { swarm_id?: unknown; seq?: unknown } | null;
          if (typeof p?.swarm_id === 'string' && typeof p?.seq === 'number') {
            this.historySearch?.enqueueSwarmPost(p.swarm_id, p.seq);
          }
        } else if (
          kind === 'swarm.overview_updated' ||
          kind === 'swarm.started' ||
          kind === 'swarm.shutdown'
        ) {
          const p = payload as { swarm_id?: unknown } | null;
          if (typeof p?.swarm_id === 'string') {
            this.historySearch?.enqueueSwarmOverview(p.swarm_id);
          }
        }
      },
      attachCoordinatorMainTurn: (input) => this.conversations.attachSwarmCoordinatorTurn(input),
      failCoordinatorMainTurn: (sessionId, error) =>
        this.conversations.failSwarmCoordinatorTurn(sessionId, error),
      recoverHostConversationIfInterrupted: (conversationId) =>
        this.conversations.recoverInterruptedContextIfAvailable(conversationId),
      pendingHandoff: (id) => this.conversations.pendingHandoff(id),
      buildHostHandoffSummary: (conversationId) =>
        this.conversations.buildCompactHandoffSummaryText(conversationId),
      resolveHostConversationContext: (conversationId) => {
        try {
          const conv = this.conversations.get(conversationId);
          return {
            agent_profile_id: conv.agent_profile_id,
            agent_profile_name: conv.agent_profile?.name ?? conv.agent_profile_id,
            provider: conv.agent_profile?.provider ?? null,
            node_id: conv.agent_profile?.node_id ?? null,
            model: conv.runtime_options.model ?? conv.agent_profile?.model ?? null,
            reasoning_effort: conv.runtime_options.reasoning_effort ?? null,
            auto_compact: conv.runtime_options.auto_compact,
            last_session_id: conv.last_session_id,
            ...(conv.settings.extension_ids !== undefined
              ? { extension_ids: conv.settings.extension_ids }
              : {}),
            disabled_extension_ids: conv.settings.disabled_extension_ids,
            browser_ids: [...(conv.settings.authorization.browser_ids ?? [])],
            visual_origins: [...(conv.settings.authorization.visual_origins ?? [])],
            ...(conv.settings.authorization.permission_mode !== undefined
              ? { permission_mode: conv.settings.authorization.permission_mode }
              : {}),
          };
        } catch {
          return null;
        }
      },
      validateAttachments: (projectId, provider, attachments) => {
        if (attachments.length === 0) return;
        const artifactStore = new Artifacts(this.db);
        const infos = attachments.map(({ artifact_id }) => artifactStore.get(artifact_id, projectId));
        const normalizedProvider =
          provider === 'dsh' ||
          provider === 'codex' ||
          provider === 'claude' ||
          provider === 'antigravity' ||
          provider === 'minimax' ||
          provider === 'zcode' ||
          provider === 'grok'
            ? provider
            : 'claude';
        validateSessionAttachments(infos, imageLimitsForProvider(normalizedProvider));
      },
      listHostContextArtifactIds: (conversationId) =>
        this.conversations.listActiveContextArtifactIds(conversationId),
      listModels: async (profileId) => {
        const profile = this.agentProfiles.get(profileId);
        return await readAgentModels(
          { profile: catalogLookupProfile(profile), refresh: false, cached_only: false },
          this.nodes,
          {
            readResident: (p, signal) =>
              this.sessions.conversationRuntimes.readModelCatalog(p, signal),
          },
        );
      },
      syncCoordinatorRuntimeOptionsToHost: (conversationId, options) => {
        try {
          const row = this.db
            .prepare(
              'SELECT project_id, runtime_options_json, revision, deleted_at, archived_at FROM conversations WHERE id=?',
            )
            .get(conversationId) as
            | {
                project_id?: unknown;
                runtime_options_json?: unknown;
                revision?: unknown;
                deleted_at?: unknown;
                archived_at?: unknown;
              }
            | undefined;
          if (!row || row.deleted_at || row.archived_at) return;
          let existing: Record<string, unknown> = {};
          try {
            const parsed = JSON.parse(String(row.runtime_options_json ?? '{}'));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              existing = parsed as Record<string, unknown>;
            }
          } catch {
            existing = {};
          }
          const next: Record<string, unknown> = { ...existing };
          if (options.model !== null) {
            next.model = options.model;
          } else {
            delete next.model;
          }
          if (options.model_provider !== undefined) {
            if (options.model_provider !== null) {
              next.model_provider = options.model_provider;
            } else {
              delete next.model_provider;
            }
          }
          if (options.reasoning_effort !== null) {
            next.reasoning_effort = options.reasoning_effort;
          } else {
            delete next.reasoning_effort;
          }
          if (canonical(existing) === canonical(next)) return;
          const nextRevision = Number(row.revision ?? 0) + 1;
          const nowIso = new Date().toISOString();
          this.db
            .prepare(
              'UPDATE conversations SET runtime_options_json=?, revision=?, updated_at=? WHERE id=?',
            )
            .run(JSON.stringify(next), nextRevision, nowIso, conversationId);
          const projectId = String(row.project_id);
          const payload = {
            conversation_id: conversationId,
            project_id: projectId,
            revision: nextRevision,
          };
          this.db
            .prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
            .run('conversation.updated', JSON.stringify(payload), nowIso);
          const host = this.hosts.get(projectId);
          if (host && !host.closed) {
            host.store.event('local-owner', null, 'conversation.updated', payload);
          }
          void this.sessions.conversationRuntimes
            .discardFreshPreparation(conversationId)
            .catch(() => {});
        } catch {
          /* Non-fatal: host conversation may have been deleted or unavailable. */
        }
      },
      watchdogThresholds: { quiescent_stall_ms: 60_000 },
    });
    this.teamPermissions = new TeamPermissions(this.db, this.teamService, (id) =>
      this.requireOpen(id),
    );
    this.teamService.effectiveScope = (team, member) => this.teamPermissions.scope(team, member);
    this.teamService.permissionsView = (team) => this.teamPermissions.view(team);
    this.squads = new SquadService(this.db, {
      teams: this.teamService,
      profiles: this.agentProfiles,
      tasks: this.tasks,
      sessions: this.sessions,
      assertProject: (id) => this.requireOpen(id),
      updatePermissions: (input) => this.teamPermissions.update(input),
      event: (kind, payload) => {
        this.db
          .prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
          .run(kind, JSON.stringify(payload), new Date().toISOString());
      },
    });
    this.teamConversations = new TeamConversations(
      this.db,
      this.squads,
      this.tasks,
      this.agentProfiles,
      {
        host: (id) => this.requireOpen(id),
        event: (kind, payload) => {
          this.db
            .prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
            .run(kind, JSON.stringify(payload), new Date().toISOString());
          const projectId = (payload as { project_id?: string } | null)?.project_id;
          const host = projectId ? this.hosts.get(projectId) : undefined;
          if (host && !host.closed) host.store.event('local-owner', null, kind, payload);
        },
      },
    );
    this.teamConversations.permissionsService = this.teamPermissions;
    this.teamService.canAutoResumeJob = (teamId, jobId) =>
      !this.updates.gated && this.teamConversations.canAutoResumeJob(teamId, jobId);
    this.conversations = new Conversations(this.db, this.sessions, this.agentProfiles, {
      assertProject: (id) => {
        this.project(id);
      },
      host: (id) => this.requireOpen(id),
      nativeMetadata:(conversationId,sessionId)=>this.conversationMetadata(conversationId,true,sessionId),
      nativePlanSupported: async profile => (await this.readDshCommandSupport(profile)).plan,
      progressCommentary: () => this.preferences.get().interleaved_progress_commentary,
      prepareTurnPrompt: (context) =>
        this.conversationSideQuestions.prepareTurnPrompt(context) ??
        this.conversationCalls.prepareTurnPrompt(context),
      onTurnPrelaunchFailed: (turnId) => this.conversationCalls.releaseTurnSync(turnId),
      event: (kind, payload) => {
        this.db.prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
          .run(kind, JSON.stringify(payload), new Date().toISOString());
        const host = this.hosts.get(payload.project_id);
        if (host && !host.closed) host.store.event('local-owner', null, kind, payload);
        if (
          kind === 'conversation.updated' ||
          kind === 'conversation.archived' ||
          kind === 'conversation.unarchived'
        ) {
          const conversationId = (payload as { conversation_id?: unknown } | null)?.conversation_id;
          if (typeof conversationId === 'string') {
            this.historySearch?.enqueueConversation(conversationId);
          }
        }
      },
      validate: (profile) => this.validateAgentStorage(profile),
      checkExtensions: async ({ expected_extensions_hash, ...input }) => {
        await this.extensions.probeForTurn(input);
        if (expected_extensions_hash) this.extensions.prepare(input, expected_extensions_hash);
        else this.extensions.resolveTurn(input);
      },
      issueGrant: async (input) =>
        (await this.dispatchProject('grants.issue', procedures['grants.issue'].parse(input))) as {
          id: string;
        },
      abandonGrant: async (host, grantId, sessionId) => {
        if (this.db.prepare('SELECT 1 FROM agent_sessions WHERE id=?').get(sessionId)) return;
        host.store.revoke(grantId);
        for (const suffix of ['.token', '.bridge.json'])
          await fs
            .unlink(path.join(host.config.state_dir, 'capabilities', grantId + suffix))
            .catch(() => {});
      },
      launch: (input, host, requestThreadTitle) => {
        this.assertSessionGrantProject(String(input.project_id), String(input.grant_id));
        return this.sessions.create(input, host, requestThreadTitle);
      },
      materializeAntigravityFork: async ({
        project_id,
        fork_id,
        agent_profile_id,
        source_native_session_id,
      }) => {
        const profile = this.agentProfiles.get(agent_profile_id);
        const host = this.requireOpen(project_id);
        return await materializeAntigravityFork({
          profile,
          nodes: this.nodes,
          host,
          forkId: fork_id,
          sourceNativeSessionId: source_native_session_id,
        });
      },
    });
    this.sessions.conversationRuntimes.canHibernateRuntime = input =>
      this.closing ||
      this.conversationPermissionChanges.has(input.conversationId) ||
      this.conversationForksInFlight.has(input.conversationId)
        ? {allowed:false,reason:'host_or_permission_transition'} : this.conversations.canHibernateRuntime(input);
    this.sessions.conversationRuntimes.onCnsManifestDiagnostic = event => {
      this.db.prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
        .run('cns.installation.warning',JSON.stringify(event),new Date().toISOString());
    };
    this.sessions.conversationRuntimes.onControlDiagnostic = event => {
      this.db.prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
        .run('cns.control.diagnostic',JSON.stringify(event),new Date().toISOString());
    };
    this.trash = new Trash(
      this.db,
      { purge: (input) => this.purgeConversation(input) },
    );
    this.projections = new ProjectionStore({
      conversations: this.conversations,
      projectCursor: (projectId) => {
        const state = this.eventState({ source: 'project', project_id: projectId });
        return { epoch: state.epoch, sequence: state.last_sequence };
      },
      systemCursor: () => {
        const state = this.eventState({ source: 'system' });
        return { epoch: state.epoch, sequence: state.last_sequence };
      },
      checkoutSummary: (projectId, checkoutId): ThreadCheckoutSummary | null => {
        const targetId = checkoutId ?? PRIMARY_CHECKOUT_ID;
        const cached = this.checkoutStatusCache.get(projectId, targetId);
        if (cached) {
          const isPrimary = targetId === PRIMARY_CHECKOUT_ID;
          return {
            checkout_id: cached.checkout_id,
            kind: isPrimary ? 'primary' : 'managed_worktree',
            branch_label:
              cached.head_ref ??
              (cached.detached && cached.head_oid ? cached.head_oid.slice(0, 7) : null),
            state: cached.state,
            dirty: cached.dirty,
            stale: cached.stale,
          };
        }
        if (targetId !== PRIMARY_CHECKOUT_ID) {
          const row = this.db
            .prepare('SELECT id, branch_ref, base_commit, status FROM workspaces WHERE id=? AND project_id=?')
            .get(targetId, projectId);
          if (row) {
            const branchRef = row.branch_ref ? String(row.branch_ref) : null;
            const branchLabel = branchRef
              ? branchRef.replace(/^refs\/heads\//, '')
              : String(row.base_commit).slice(0, 7);
            return {
              checkout_id: targetId,
              kind: 'managed_worktree',
              branch_label: branchLabel,
              state: row.status === 'ready' || row.status === 'ready_degraded' ? 'ready' : 'unavailable',
              dirty: false,
              stale: true,
            };
          }
        }
        return null;
      },
    });
    this.conversationCalls = new ConversationCalls(
      this.db,
      this.conversations,
      this.sessions,
      this.agentProfiles,
      {
        host: (id) => this.requireOpen(id),
        refreshDshConfiguration: (profileId) => this.refreshOwnerDshConfiguration(profileId),
        checkExtensions: (input) => { this.extensions.resolveTurn(input); },
        closeSessionExtensions: (sessionId) => {
          void this.browsers.releaseSession(sessionId);
          return this.extensions.closeSession(sessionId, true);
        },
        closeSidecarRuntime: (conversationId) =>
          this.sessions.conversationRuntimes.closeConversation(conversationId),
        event: (kind, payload) => {
          this.db
            .prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
            .run(kind, JSON.stringify(payload), new Date().toISOString());
          const host = this.hosts.get(payload.project_id);
          if (host && !host.closed) host.store.event('local-owner', null, kind, payload);
        },
      },
    );
    this.conversationSideQuestions = new ConversationSideQuestions(
      this.db,
      this.conversations,
      this.agentProfiles,
      {
        checkExtensions: (input) => { this.extensions.resolveTurn(input); },
        closeSidecarRuntime: (conversationId) =>
          this.sessions.conversationRuntimes.closeConversation(conversationId),
        refreshDshConfiguration: (profileId) => this.refreshOwnerDshConfiguration(profileId),
        event: (kind, payload) => {
          this.db
            .prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
            .run(kind, JSON.stringify(payload), new Date().toISOString());
          const host = this.hosts.get(payload.project_id);
          if (host && !host.closed) host.store.event('local-owner', null, kind, payload);
        },
      },
    );
    this.conversationFeedback = new ConversationFeedback(this.db, this.conversations, {
      event: (kind, payload) => {
        this.db
          .prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
          .run(kind, JSON.stringify(payload), new Date().toISOString());
        const host = this.hosts.get(payload.project_id);
        if (host && !host.closed) host.store.event('local-owner', null, kind, payload);
      },
    });
    this.conversationGoals = new ConversationGoals(this.db, this.conversations, {
      host: (id) => this.requireOpen(id),
      canRun: () => !this.closing && !this.updates.gated,
      nativeGoalSupported: chat => {
        const profile = this.agentProfiles.get(chat.agent_profile_id);
        // Installed Codex capability is checked by its existing schema probe
        // before goal/set or model submission, not guessed from a version name.
        if(profile.provider==='codex')return true;
        return this.dshCommandSupport.get(profile.id + ':' + profile.revision)?.goal === true;
      },
      controlGoal: (sessionId,action,requestId,interrupt) => this.sessions.conversationRuntimes.controlGoal(sessionId,action,requestId,interrupt),
    });
    this.terminals = new Terminals(this.db, {
      nodes: this.nodes,
      resolveTarget: (projectId, target) => resolveTerminalTargets(this, projectId, target),
      ensureConnected: (nodeId, signal) => this.nodes.ensureConnected(nodeId, signal),
      openLocal: startLocalTerminal,
      onExit: (record) => {
        void this.terminalPreviews?.closeTerminal(record.id);
      },
    });
    this.terminalPreviews = new TerminalPreviews(this);
    this.taskBrowsers.resolvers = {
      terminalStatus: (scope, terminalId) => {
        try {
          const row = this.db
            .prepare(
              'SELECT record_json FROM user_terminals WHERE id=? AND project_id=? AND target_kind=? AND target_id=?',
            )
            .get(terminalId, scope.project_id, scope.target.kind, scope.target.id);
          if (!row) return null;
          const record = JSON.parse(String(row.record_json)) as {
            status?: string;
            name?: string;
            node_id?: string;
          };
          const nodeId = record.node_id || 'local';
          let nodeLabel: string | undefined;
          let nodeConnected = true;
          if (nodeId !== 'local') {
            try {
              const node = this.nodes.get(nodeId);
              nodeLabel = node.name;
              nodeConnected = node.connected;
            } catch {
              nodeConnected = false;
            }
          }
          return {
            alive: record.status === 'running' || record.status === 'starting',
            name: record.name,
            node_id: nodeId,
            node_label: nodeLabel,
            node_connected: nodeConnected,
          };
        } catch {
          return null;
        }
      },
      nodeStatus: (nodeId) => {
        try {
          const node = this.nodes.get(nodeId);
          return { name: node.name, connected: node.connected };
        } catch {
          return null;
        }
      },
      hasActiveForward: (projectId, browserId) =>
        this.terminalPreviews.hasActiveForward(projectId, browserId),
      retainForwardForChild: (projectId, parentBrowserId, childBrowserId, scope) =>
        this.terminalPreviews.retainForChildBrowser(projectId, parentBrowserId, childBrowserId, scope),
      releaseBrowserForward: (projectId, browserId) =>
        this.terminalPreviews.closeBrowser(projectId, browserId),
    };
    const existingNodeBusy = this.nodes.isInUse;
    this.nodes.isInUse = (nodeId) => existingNodeBusy(nodeId) || this.terminals.isNodeBusy(nodeId);
    this.conversations.canAutoResume = (id) =>
      !this.closing && !this.updates.gated &&
      !this.conversationPermissionChanges.has(id) &&
      !this.conversationForksInFlight.has(id) &&
      this.conversationGoals.canAutoResume(id);
    this.conversations.canAcceptInput = (id) =>
      !this.closing &&
      !this.updates.gated &&
      !this.conversationPermissionChanges.has(id) &&
      !this.conversationForksInFlight.has(id);
    this.conversations.routeInterjectionSend = async (input, queueId) => {
      const openSwarm = this.swarmService.findOpenSwarmForConversation(input.conversation_id);
      if (!openSwarm) return false;
      const convRow = this.db
        .prepare('SELECT id, deleted_at, archived_at FROM conversations WHERE id=?')
        .get(input.conversation_id) as
        | { id?: unknown; deleted_at?: unknown; archived_at?: unknown }
        | undefined;
      if (!convRow) fail('NOT_FOUND', 'Conversation not found.');
      if (convRow.deleted_at) fail('CONVERSATION_DELETED', '此会话已删除。');
      if (convRow.archived_at) fail('CONVERSATION_ARCHIVED', '此会话已归档，请取消归档后继续。');
      await this.swarmService.ownerInvoke('swarm.send', {
        swarm_id: openSwarm.id,
        text: input.text,
        attachments: input.attachments,
        from_main_chat: true,
        preferred_session_id: input.id,
        await_dispatch: true,
        idempotency_key: 'main_interject_' + queueId,
      });
      return true;
    };
    this.conversations.interjections.onChange = (event) => {
      if (!this.closing)
        this.db
          .prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
          .run('conversation.input.updated', JSON.stringify(event), new Date().toISOString());
    };
    this.conversations.onBackgroundContinuation = (conversationId, state) => {
      if (!this.closing)
        this.db
          .prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
          .run(
            'conversation.background.updated',
            JSON.stringify({ conversation_id: conversationId, ...state }),
            new Date().toISOString(),
          );
    };
    this.conversations.onUsageLimitContinue = (conversationId, state) => {
      if (!this.closing)
        this.db
          .prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
          .run(
            'conversation.usage_limit_continue.updated',
            JSON.stringify({ conversation_id: conversationId, state }),
            new Date().toISOString(),
          );
    };
    this.conversations.isUsageLimitAutoContinueEnabled = () =>
      this.preferences.get().usage_limit_auto_continue;
    this.conversations.peekCachedQuotaSync = (profileId) =>
      this.dashboardQuotas?.peekCachedByProfileSync(profileId) ?? null;
    this.conversations.peekCachedQuota = (profile) =>
      this.dashboardQuotas?.peekCachedQuota(profile) ?? Promise.resolve(null);
    this.conversations.verifyQuotaAfterReset = (profile, resetsAtMs) =>
      this.dashboardQuotas?.verifyQuotaAfterReset(profile, resetsAtMs) ?? Promise.resolve({ status: 'clear' });
    this.autoCompact = new AutoCompactController({
      triggerCompact: async ({ conversation_id, idempotency_key }) => {
        if (this.closing) return;
        const conv = this.conversations.get(conversation_id);
        if (conv.active_session_id) return;
        await this.conversations.compact(hostAutoCompactRequest(conversation_id, conv.revision, idempotency_key));
      },
    });
    this.dashboard = new Dashboard(this.db, {
      project: (id) => this.project(id),
      conversation: (id) => this.conversations.get(id),
      teamConversation: (id) => this.teamConversations.get(id),
      profile: (id) => this.agentProfiles.get(id),
      initialContext: (id) => this.sessions.conversationRuntimes.initialConversationContext(id),
      contextBreakdownHints: (hintInput) => this.buildContextBreakdownHints(hintInput),
      swarmMemberTelemetry: (query) =>
        this.swarmService.resolveMemberTelemetryTarget(query.projectId, query.swarmId, query.memberName),
    });
    if (options.allowQuotaReads !== false)
      this.dashboardQuotas = new DashboardQuotas(
        this.db,
        this.nodes,
        async (profile, signal, refresh) => {
          if (
            profile.provider === 'claude' &&
            (profile.node_id === 'local' || !this.nodes.poolStatus(profile.node_id).manually_stopped)
          ) {
            const resident = await this.sessions.conversationRuntimes
              .readResidentQuota(profile, signal)
              .catch(() => null);
            if (resident) return resident;
            if (signal.aborted) return unavailableQuota(profile.provider, 'read_failed');
          }
          if (profile.node_id === 'local') return readQuotaProfile(profile, signal, refresh);
          if (this.nodes.poolStatus(profile.node_id).manually_stopped)
            return unavailableQuota(profile.provider, 'node_disconnected');
          try {
            await this.nodes.ensureConnected(profile.node_id, signal);
          } catch {
            return unavailableQuota(profile.provider, 'node_disconnected');
          }
          return readRemoteQuota(profile, this.nodes, signal, refresh);
        },
        undefined,
        {
          isAuthBlocked: (profile) => this.isAntigravityAuthBlocked(profile),
          onAuthRequired: (profile) => this.recordAntigravityAuthRequired(profile),
          onSharedQuotaUpdated: (projectId, at) => this.dashboard.notifySharedQuota(projectId, at),
        },
      );
    this.usage = new TokenUsageStore(this.db);
    this.sessions.onDashboard = (id, update) => {
      if (!this.closing) {
        const receivedAt = new Date().toISOString();
        const observed = this.dashboard.observe(id, update, receivedAt);
        const parsed = dashboardUpdateSchema.safeParse(update);
        if (observed && this.dashboardQuotas) {
          if (parsed.success && parsed.data.quota?.windows.length) {
            void this.dashboardQuotas.observeNative(id, parsed.data, receivedAt).catch(() => {});
          }
        }
        if (parsed.success && typeof parsed.data.context?.used_tokens === 'number') {
          const turnRow = this.db
            .prepare('SELECT conversation_id FROM conversation_turns WHERE id=?')
            .get(id);
          if (turnRow?.conversation_id) {
            this.autoCompact.observePostCompactUsage(
              String(turnRow.conversation_id),
              parsed.data.context.used_tokens,
            );
          }
        }
        try {
          this.usage.observe(id, update);
        } catch {
          /* Token accounting must never disrupt inference. */
        }
      }
    };
    this.subagents = new NativeSubagents(this.db, {
      scope: (id) => {
        const session = this.sessions.get(id);
        const job = this.teamService.jobForSession(id);
        const conversation = this.db.prepare('SELECT conversation_id FROM conversation_turns WHERE id=?').get(id);
        let ownerName = session.provider;
        if (session.agent_profile?.profile_id) {
          try { ownerName = this.agentProfiles.get(session.agent_profile.profile_id).name; } catch { /* Recorded provider remains available. */ }
        }
        return { project_id: session.project_id, session_id: id,
          conversation_id: conversation ? String(conversation.conversation_id) : null,
          team_id: job?.team_id ?? null, member_id: job?.member_id ?? null,
          owner_name: ownerName, execution_node: session.node_id };
      },
      canControl: (id) => this.sessions.conversationRuntimes.canControlSession(id),
      stop: (id, nativeId, requestId, expectedAttemptId) =>
        this.sessions.conversationRuntimes.stopSubagent(id, nativeId, requestId, expectedAttemptId),
      changed: (record) => {
        const payload = {project_id:record.project_id, session_id:record.session_id, conversation_id:record.conversation_id,
          team_id:record.team_id, subagent_id:record.id, status:record.status, attempt_seq:record.attempt_seq ?? 1,
          observation_state:record.observation_state ?? 'live'};
        const host = this.hosts.get(record.project_id);
        if (host && !host.closed) host.store.event('local-owner', null, 'subagent.updated', payload);
      },
    });
    this.sessions.knownSubagents = (projectId, rootNativeId, scope) =>
      this.subagents.listForNativeRoot(projectId, rootNativeId, scope);
    this.sessions.onEvent = (id, kind, payload) => {
      if (
        kind === 'reasoning.delta' ||
        kind === 'stream.event' ||
        kind === 'message.delta' ||
        kind === 'tool.requested' ||
        kind === 'host.tool_result' ||
        kind === 'session.activity' ||
        kind === 'native.event' ||
        kind === 'session.started'
      ) {
        this.swarmService.recordSessionActivity(id);
      }
      this.subagents.observe(id, kind, payload);
      this.conversations.observe(id, kind, payload);
      if (kind === 'session.succeeded' || kind === 'session.failed') {
        this.historySearch?.enqueueTurn(id);
      }
      // Sessions.live still owns the turn at session.succeeded. Wait for release.
      if (kind === 'session.cleaned_up' && !this.closing) {
        this.maybeTriggerHostAutoCompact(id);
      }
      this.conversationCalls.observeSession(id, kind);
      this.conversationSideQuestions.observeSession(id, kind);
      if (kind === 'native.event') {
        const native = (
          payload as { native?: { method?: unknown; params?: { event?: unknown } } } | undefined
        )?.native;
        if (native?.method === 'crossnode/antigravity' && native?.params?.event === 'available_commands') {
          this.invalidateCommandSupportCache('antigravity');
        } else if (native?.method === 'crossnode/sessionConfigured') {
          this.invalidateCommandSupportCache('dsh');
        }
        this.conversationGoals.observeNativeState(id, payload);
      }
      try { this.observeAccountState(id,kind,payload); } catch { /* Display metadata never changes a running session. */ }
    };
    this.sessions.conversationRuntimes.onAccountChanged=profile=>{
      if(this.closing||profile.provider!=='codex')return;
      const scope=agentAccountScope(profile,this.nodes);
      if(this.agentAccounts.invalidate(scope,'ACCOUNT_LOGIN_CHANGED'))this.accountRefresh?.notify();
    };
    this.sessions.conversationForSession = (id) => {
      const row = this.db
        .prepare('SELECT conversation_id FROM conversation_turns WHERE id=?')
        .get(id);
      if (row) return String(row.conversation_id);
      return this.swarmService.conversationForSession(id);
    };
    this.sessions.swarmForkAllowed = (targetSessionId, sourceSessionId) =>
      this.swarmService.isAuthorizedFork(targetSessionId, sourceSessionId);
    this.sessions.conversationTitle = (conversationId) => {
      const row = this.db.prepare('SELECT title FROM conversations WHERE id=?').get(conversationId);
      return row ? String(row.title) : null;
    };
    this.sessions.memoryPromptContext = (input) =>
      this.preferences.get().memory_enabled ? this.memoryStore.buildPromptContext(input) : '';
    this.historySearch = new HistorySearch(this.db, {
      indexPath: path.join(host.config.state_dir, 'history-search.sqlite'),
    });
    this.historySearch.startBackgroundBackfill();
    // Restore durable checkout write leases on surviving sessions after restart (Batch D).
    this.sessions.restoreRecoveredCheckoutLeases();
    this.sessions.onDurableConnectionChanged = (sessionId, connected) =>
      this.swarmService.handleDurableConnectionChanged(sessionId, connected);
    this.sessions.conversationRuntimes.warmPoolEvictionScore = (conversationId) =>
      this.swarmService.warmPoolEvictionScore(conversationId);
    // Settled checkout write leases (including ones orphaned by a restart) are
    // released automatically instead of blocking every later writer forever.
    this.sessions.startCheckoutLeaseSweeper();
    this.bindResources(host);
    this.revokeUncertainSessions(host);
    void this.swarmService.recoverProject(host.config.workspace.id).catch(() => {});
    this.swarmService.startWatchdog();
    this.goalTimer = setInterval(() => {
      if (this.updates.gated) return;
      if (!this.closing)
        void this.conversations.reconcileBackgroundCommands().catch((error) => {
          if (!this.closing)
            try {
              this.db
                .prepare(
                  'INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)',
                )
                .run(
                  'conversation.background.error',
                  JSON.stringify(publicError(error)),
                  new Date().toISOString(),
                );
            } catch {}
        });
      if (!this.closing)
        void this.conversationGoals.tick().catch((error) => {
          if (!this.closing)
            try {
              this.db
                .prepare(
                  'INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)',
                )
                .run(
                  'conversation.goal_error',
                  JSON.stringify(publicError(error)),
                  new Date().toISOString(),
                );
            } catch {}
        });
    }, 1000);
    this.goalTimer.unref();
    this.usageLimitTimer = setInterval(() => {
      if (this.updates.gated || this.closing) return;
      void this.conversations.usageLimitContinue.reconcile().catch((error) => {
        if (!this.closing)
          try {
            this.db
              .prepare(
                'INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)',
              )
              .run(
                'conversation.usage_limit_continue.error',
                JSON.stringify(publicError(error)),
                new Date().toISOString(),
              );
          } catch {}
      });
    }, 10_000);
    this.usageLimitTimer.unref();
    this.resourceTimer = setInterval(() => {
      if (this.updates.gated) return;
      if (!this.closing) void this.conversations.interjections.reconcile().catch(() => {});
      if (!this.closing)
        void this.conversations.reconcileApprovals().catch((error) => {
          if (!this.closing)
            try {
              this.db
                .prepare(
                  'INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)',
                )
                .run(
                  'conversation.approval_resume_error',
                  JSON.stringify(publicError(error)),
                  new Date().toISOString(),
                );
            } catch {}
        });
      if (this.closing || this.resourceSampling) return;
      const trackedNodes = new Set<string>([
        ...[...this.sessions.live.values()].map((s) => s.node_id),
        ...this.sessions.scheduler.activeAndQueuedNodeIds(),
      ]);
      if (trackedNodes.has('local')) sampleLocal();
      const ids = [...trackedNodes].filter((id) => id !== 'local');
      this.resourceSampling = Promise.allSettled(
        ids.map(async (id) => {
          const generation = this.nodes.connectionGeneration(id);
          const view = await this.nodeTelemetry.get(id);
          if (view.snapshot && !view.stale && view.received_at && this.nodes.connectionGeneration(id) === generation)
            this.sessions.scheduler.sample(id, {
              received_at: view.received_at,
              cpu_percent: view.snapshot.cpu.used_percent,
              available_bytes: view.snapshot.memory?.available_bytes ?? null,
              generation,
            });
        }),
      )
        .then(() => {})
        .finally(() => {
          this.resourceSampling = undefined;
        });
    }, 5000);
    this.resourceTimer.unref();
    this.startup = bootstrapRemoved
      ? host.close()
      : this.pruneRevokedGrants(host).then(() => {}, () => {});
    void this.startup.catch(() => {});
    this.catalogRefresh = new ModelCatalogRefreshLoop({
      startupDelayMs: 5_000,
      profiles: () => this.agentProfiles.list().map(catalogLookupProfile),
      identity: profile => modelCatalogKey(profile, this.nodes),
      eligible: profile => !this.closing && !this.updates.gated &&
        (profile.node_id === 'local' || !this.nodes.poolStatus(profile.node_id).manually_stopped) &&
        !this.isAntigravityAuthBlocked(profile),
      // The ordinary reader applies the saved connection intent and service
      // lifecycle before using SSH. An idle enabled node still needs its launch
      // check; a missing task socket must not suppress it until the first chat.
      refresh: profile => readAgentModels({ profile, refresh: true }, this.nodes),
    });
    this.codexNetwork.onRouteChange = id => {
      this.sessions.conversationRuntimes.clearCodexRetention(id);
      const key = this.sessions.conversationRuntimes.unclaimedCodexPreparation(id);
      if (this.closing) return;
      const opening = this.pendingPrewarmOpens.get(this.agentProfiles.get(id).node_id);
      if (key && !this.closing && (!opening || opening.conversationId === key)) {
        try { void this.prepareFreshClaudeConversation(this.conversations.get(key), 'updated').catch(()=>{}); }
        catch { /* The conversation may have been removed during the check. */ }
      }
    };
    this.codexNetwork.start();
    this.catalogRefresh.start();
    this.accountRefresh = new ModelCatalogRefreshLoop({
      // Inspect only local expiry each minute; cloud reads remain five hours
      // apart from the last completed check, including across Host restarts.
      startupDelayMs: 8_000,
      intervalMs:60_000,
      profiles: () => this.agentProfiles.list().filter(profile=>
        ['claude','codex','antigravity','minimax','zcode','grok'].includes(profile.provider)),
      identity: async profile=>{const key=agentAccountScope(profile,this.nodes);return key+':'+this.agentAccounts.revision(key);},
      eligible: async profile=>{
        if(this.closing||this.updates.gated)return false;
        if(profile.node_id!=='local'&&!this.nodes.get(profile.node_id).connected)return false;
        if(profile.provider==='antigravity'&&this.antigravityLogins.hasActive(profile.executable,antigravityLoginScopeKey(profile,this.remotePlatformOf(profile.node_id))))return false;
        const scope=agentAccountScope(profile,this.nodes);
        await this.reconcileAccountCredentials(profile,scope);
        return this.agentAccounts.needsRefresh(scope);
      },
      refresh: profile=>this.refreshAccount(profile,false),
    });
    this.accountRefresh.start();
    const scheduleStreamPrune = (delayMs: number) => {
      if (this.closing) return;
      this.streamPruneTimer = setTimeout(() => {
        this.streamPruneTimer = undefined;
        if (this.closing) return;
        let nextDelay = 300_000;
        if (!this.updates.gated) {
          try {
            const result = this.sessions.pruneSettledStreamEvents({ maxSessions: 3 });
            if (result.remaining) nextDelay = 2000;
          } catch {
            /* Opportunistic retention cleanup never interrupts execution. */
          }
        }
        scheduleStreamPrune(nextDelay);
      }, delayMs);
      this.streamPruneTimer.unref();
    };
    scheduleStreamPrune(10_000);
    this.stopCompaction = enableIdleCompaction(this.db, () =>
      !this.closing && !this.updates.gated && !this.updateRpcCount && !this.updateToolCount &&
      !this.sessions.live.size && !this.opening.size &&
      [...this.hosts.values()].every(project => !project.busy && !project.maintenance && !project.commands.running.size),
    );
  }
  private isAntigravityAuthBlocked(profile: Pick<AgentProfile, 'provider' | 'node_id' | 'executable' | 'executable_args' | 'environment_keys' | 'native_config'>): boolean {
    if (profile.provider !== 'antigravity') return false;
    if (this.antigravityLogins.hasActive(profile.executable, antigravityLoginScopeKey(profile, this.remotePlatformOf(profile.node_id)))) return true;
    try {
      const key = agentAccountScope(profile as Parameters<typeof agentAccountScope>[0], this.nodes);
      const snapshot = this.agentAccounts.snapshot('antigravity-gate', key, 'antigravity');
      return snapshot.status === 'unauthenticated';
    } catch {
      return false;
    }
  }
  private antigravityProfilesMatching(
    matcher: (profile: AgentProfileRecord) => boolean,
  ): AgentProfileRecord[] {
    if (this.closing || !this.agentProfiles) return [];
    return this.agentProfiles.list().filter((profile) =>
      profile.provider === 'antigravity' && matcher(profile),
    );
  }
  recordAntigravityAuthRequired(profile: Parameters<typeof agentAccountScope>[0]): void {
    if (this.closing || profile.provider !== 'antigravity') return;
    const key = agentAccountScope(profile, this.nodes);
    this.agentAccounts.record(key, unauthenticatedAntigravityAccount('AUTHENTICATION_REQUIRED'));
    const normalized = profile.executable ? path.normalize(profile.executable) : null;
    for (const candidate of this.antigravityProfilesMatching(
      (p) => p.node_id === profile.node_id && (!normalized || !p.executable || path.normalize(p.executable) === normalized),
    )) {
      const candidateKey = agentAccountScope(candidate, this.nodes);
      if (candidateKey !== key) {
        this.agentAccounts.record(candidateKey, unauthenticatedAntigravityAccount('AUTHENTICATION_REQUIRED'));
      }
    }
  }
  recordAntigravityAvailable(
    profile: Parameters<typeof agentAccountScope>[0],
    details: { email?: string | null; subscription?: string | null; tier_id?: string | null } = {},
  ): void {
    if (this.closing || profile.provider !== 'antigravity') return;
    const key = agentAccountScope(profile, this.nodes);
    this.agentAccounts.record(key, availableAntigravityAccount(details));
  }
  private handleAntigravityLoginSucceeded(
    executable: string,
    email: string | null,
    nodeId = 'local',
  ): void {
    if (this.closing) return;
    const normalize = (value: string) => this.normalizeAntigravityExecutable(nodeId, value);
    const normalized = normalize(executable);
    const profiles = this.antigravityProfilesMatching(
      (profile) =>
        profile.node_id === nodeId &&
        (!profile.executable || normalize(profile.executable) === normalized),
    );
    const seen = new Set<string>();
    for (const profile of profiles) {
      const key = agentAccountScope(profile, this.nodes);
      if (seen.has(key)) continue;
      seen.add(key);
      this.agentAccounts.record(key, availableAntigravityAccount({ email }));
      void this.refreshAccount(profile, true).catch(() => {});
    }
    this.catalogRefresh?.notify();
    this.accountRefresh?.notify();
  }
  startAntigravityLogin(profile: Parameters<typeof prepareRemoteAntigravityLogin>[0]) {
    if (profile.node_id === 'local') {
      return resolveAntigravityLoginExecutable(profile).then((executable) =>
        this.antigravityLogins.start(executable),
      );
    }
    const launch = prepareRemoteAntigravityLogin(profile, this.nodes);
    return this.antigravityLogins.startCustom(launch);
  }
  async activeAntigravityLogin(profile: Parameters<typeof prepareRemoteAntigravityLogin>[0]) {
    if (profile.node_id === 'local') {
      const executable = await resolveAntigravityLoginExecutable(profile);
      return this.antigravityLogins.activeFor(executable);
    }
    if (profile.provider !== 'antigravity')
      fail('INVALID_REQUEST', 'Sign-in is only offered for Antigravity CLI.');
    this.nodes.config(profile.node_id);
    return this.antigravityLogins.activeFor(
      profile.executable,
      antigravityLoginScopeKey(profile, this.remotePlatformOf(profile.node_id)),
    );
  }
  accountChanged(scope:string,profileIds?:string[]) {
    if(this.closing||!this.agentProfiles)return;
    const profiles=this.agentProfiles.list().filter(profile=>{
      try{return ['claude','codex','antigravity','minimax','zcode','grok'].includes(profile.provider)&&agentAccountScope(profile,this.nodes)===scope;}catch{return false;}
    });
    this.db.prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
      .run('agent_account.updated',JSON.stringify({scope_key:scope,node_id:profiles[0]?.node_id??null,
        profile_ids:profileIds??profiles.map(profile=>profile.id)}),new Date().toISOString());
  }
  async reconcileAccountCredentials(profile:AgentProfileRecord,scope=agentAccountScope(profile,this.nodes)):Promise<boolean> {
    if(this.closing||profile.node_id!=='local')return false;
    const stamp=await localAccountCredentialStamp(profile).catch(()=>null);
    return this.agentAccounts.syncCredentialStamp(scope,stamp);
  }
  refreshAccount(profile:AgentProfileRecord,force:boolean) {
    const key=agentAccountScope(profile,this.nodes);
    const provider = profile.provider==='codex'?'codex':profile.provider==='antigravity'?'antigravity':profile.provider==='minimax'?'minimax':profile.provider==='zcode'?'zcode':profile.provider==='grok'?'grok':'claude';
    const credentialStamp = profile.node_id==='local' ? () => localAccountCredentialStamp(profile) : undefined;
    return this.agentAccounts.read(profile.id,key,()=>agentAccountScope(this.agentProfiles.get(profile.id),this.nodes),
      async()=>{
        if(profile.provider==='codex') {
          const resident=await this.sessions.conversationRuntimes.readResidentAccount(profile,this.shutdownAbort.signal).catch(()=>null);
          if(resident && (resident.status!=='unavailable'||resident.reason==='ACCOUNT_RUNTIME_SCOPED'))return resident;
        }
        return readAgentAccount(profile,this.nodes,this.shutdownAbort.signal);
      },force,provider,credentialStamp);
  }
  private observeAccountState(id:string,kind:string,payload:unknown) {
    if(this.closing||!payload||typeof payload!=='object')return;
    const value=payload as Record<string,any>,native=value.native;
    const row=this.db.prepare('SELECT provider,agent_profile_json,created_at FROM agent_sessions WHERE id=?').get(id);
    if(!row?.agent_profile_json)return;
    if(row.provider==='antigravity'){
      const authFailed = value.error?.code === 'AUTHENTICATION_REQUIRED';
      const succeeded = kind==='session.started'||kind==='session.succeeded';
      if(!authFailed && !succeeded) return;
      const saved=JSON.parse(String(row.agent_profile_json));
      if(!saved.profile_id)return;
      const profile=this.agentProfiles.get(saved.profile_id);
      if(profile.provider!=='antigravity')return;
      const key=agentAccountScope(profile,this.nodes);
      if(authFailed){
        this.recordAntigravityAuthRequired(profile);
      } else {
        const snapshot=this.agentAccounts.snapshot(profile.id,key,'antigravity');
        if(snapshot.status==='unauthenticated'){
          this.agentAccounts.invalidate(key,'ACCOUNT_LOGIN_CHANGED');
          this.accountRefresh?.notify();
        }
      }
      return;
    }
    const authenticationFailed=(native?.type==='assistant'&&native.error==='authentication_failed'&&native.is_api_error_message!==false)||
      ['CLAUDE_AUTHENTICATION_FAILED','CLAUDE_CLOUD_CREDENTIAL_ERROR'].includes(value.error?.code);
    const succeeded=kind==='session.started'||kind==='session.succeeded';
    if(!authenticationFailed&&!succeeded)return;
    if(row.provider!=='claude')return;
    const saved=JSON.parse(String(row.agent_profile_json));
    if(!saved.profile_id)return;
    const profile=this.agentProfiles.get(saved.profile_id);
    const recorded={...saved.runtime,id:profile.id,name:profile.name,provider:'claude',node_id:saved.node_id??profile.node_id,
      executable:saved.executable,executable_args:saved.executable_args??[]};
    const key=agentAccountScope(profile,this.nodes);
    if(agentAccountScope(recorded,this.nodes)!==key)return;
    const snapshot=this.agentAccounts.snapshot(profile.id,key);
    if(authenticationFailed){
      const timestamp=typeof native?.timestamp==='string'?Date.parse(native.timestamp):Date.parse(String(row.created_at));
      if(this.agentAccounts.invalidate(key,'ACCOUNT_AUTHENTICATION_UNCONFIRMED',Number.isFinite(timestamp)?timestamp:0))this.accountRefresh?.notify();
    }else if(snapshot.status==='unauthenticated'||snapshot.reason==='ACCOUNT_AUTHENTICATION_UNCONFIRMED'){
      this.agentAccounts.invalidate(key,'ACCOUNT_LOGIN_CHANGED');this.accountRefresh?.notify();
    }
  }
  /** The initial state Host may belong to a project removed before this launch. */
  async initialize(): Promise<void> { await this.startup; }
  private updateBlockers(): UpdateBlocker[] {
    const blockers: UpdateBlocker[] = [];
    const add = (code: string, count: number, message: string) => { if (count) blockers.push({ code, count, message }); };
    const rows = (table: string, where: string) => this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
      ? Number(this.db.prepare('SELECT COUNT(*) n FROM ' + table + ' WHERE ' + where).get()!.n) : 0;
    add('COORDINATOR_CLOSING', Number(this.closing), '应用正在关闭。');
    add('REQUESTS_IN_PROGRESS', this.updateRpcCount + this.updateToolCount + this.opening.size, '仍有请求或工具正在处理。');
    add('SESSION_ACTIVE', Math.max(this.sessions?.live.size ?? 0, rows('agent_sessions', "status IN ('accepted','preparing','running','cancelling')")), '会话仍在运行、排队或清理。');
    add('CONVERSATION_PREPARING', Number(this.conversations?.isBusy() ?? false), '会话消息正在准备。');
    add('GOAL_ACTIVE', rows('conversation_goals', "status='active'"), '目标任务尚未结束，请完成或明确暂停后更新。');
    add('INPUT_PENDING', rows('conversation_interjections', "status IN ('queued','dispatching','unknown')"), '仍有排队或投递未确认的消息。');
    add('BACKGROUND_PENDING', rows('conversation_background_continuations', "state IN ('waiting','preparing')"), '后台任务正在等待续接。');
    add('TERMINAL_ACTIVE', rows('user_terminals', "json_extract(record_json,'$.status') IN ('running','starting')"), '终端仍在运行，请先关闭终端。');
    add('BROWSER_ACTIVE', this.browsers?.live.size ?? 0, '浏览器预览仍在使用，请先关闭预览。');
    add('SERVICE_ACTIVE', [...(this.services?.managers.values() ?? [])].reduce((sum, manager) => sum + manager.running.size, 0), '项目服务仍在运行。');
    add('DISCOVERY_ACTIVE', this.agentDiscovery?.activeCount ?? 0, 'Agent 扫描尚未完成。');
    add('MEDIA_IMPORT_ACTIVE', rows('character_animation_imports', "json_extract(record_json,'$.status') IN ('queued','processing')"), '媒体导入尚未完成。');
    add('SETUP_ACTIVE', (this.agentTests?.activeCount ?? 0) + (this.nodeOnboarding?.activeCount ?? 0), 'Agent 测试或节点设置正在运行。');
    add('SKILL_INSTALL_ACTIVE', this.skillInstalls?.list().filter(job => ['downloading','authentication_required'].includes(job.state)).length ?? 0, '技能安装尚未完成。');
    const scheduler = this.sessions?.scheduler.status();
    add('EXECUTION_QUEUE', scheduler?.queued.length ?? 0, '执行队列尚未完成。');
    for (const host of this.hosts.values()) {
      if (host.closed) continue;
      add('PROJECT_WORK_ACTIVE', host.commands.running.size + Number(host.busy || host.maintenance), '项目命令或文件操作仍在运行。');
      const pending = Number(host.store.db.prepare("SELECT COUNT(*) n FROM operations WHERE status IN ('accepted','running','awaiting_approval')").get()!.n);
      add('OPERATIONS_PENDING', pending, '仍有命令、审批或用户问题等待处理。');
    }
    return blockers;
  }
  async invoke(input: unknown): Promise<unknown> {
    const receivedAt = performance.now();
    await this.initialize();
    if (this.closing) {
      const error = new CrossnodeError('BUSY', 'Coordinator is shutting down.');
      markRequestRejected(error);
      throw error;
    }
    const request = rpcSchema.parse(input);
    const updateStatus = (request.method as string) === 'system.update.status';
    if (!updateStatus) this.updates.assertAvailable();
    if (!updateStatus) this.updateRpcCount++;
    // Keep normal mutation ordering. Reads and revocations must remain responsive
    // while an approved external tool is awaiting a remote response.
    const readOnly =
      (request.method.startsWith('dashboard.') && request.method !== 'dashboard.quota.consume_reset_credit') ||
      request.method.startsWith('background_tasks.') ||
      request.method.startsWith('usage.') ||
      request.method.startsWith('subagents.') ||
      request.method === 'conversations.prepare_handoff' ||
      request.method === 'conversations.goal.get' ||
      request.method === 'conversations.goal.update' ||
      request.method === 'conversations.usage_limit_continue.get' ||
      request.method.startsWith('task_browsers.') ||
      request.method.startsWith('terminals.') ||
      request.method === 'conversations.prepare' ||
      request.method === 'conversations.delete' ||
      request.method === 'conversations.update' ||
      /^conversations\.changes_(summary|detail)$/.test(request.method) ||
      (request.method.startsWith('swarm.') &&
        /\.(snapshot|list|board_read|inspect_evidence|land_plan|pause|shutdown|member_cancel)$/.test(request.method)) ||
      request.method.startsWith('history.') ||
      (request.method.startsWith('memory.') &&
        /\.(list|get|revisions)$/.test(request.method)) ||
      request.method.startsWith('connections.') ||
      request.method.startsWith('connection_service.') ||
      [
        'system.capabilities',
        'projections.thread_shells',
        'projections.unread_summary',
        'conversations.unread_counts',
        'system.preferences.get',
        'system.preferences.set',
        'system.fonts.list',
        'system.minimax_plan_quota.get',
        'system.minimax_plan_quota.set',
        'nodes.pool.get',
        'scheduler.status',
        'agent_profiles.list',
        'agent_profiles.discover',
        'agent_profiles.discovery.start',
        'agent_profiles.discovery.get',
        'agent_profiles.discovery.cancel',
        'agent_profiles.models',
        'agent_profiles.antigravity_login',
        'agent_profiles.antigravity_login.start',
        'agent_profiles.antigravity_login.status',
        'agent_profiles.antigravity_login.submit',
        'agent_profiles.antigravity_login.cancel',
        'agent_profiles.controls',
        'agent_profiles.load',
        'system.select_file',
        'agent_profiles.codex_network.get',
        'agent_profiles.codex_network.check',
        'agent_profiles.test.get',
        'agent_profiles.test.cancel',
        'nodes.credentials.status',
        'nodes.onboarding.host_key',
        'nodes.onboarding.get',
        'nodes.onboarding.cancel',
        'agent_profiles.get',
        'agent_profiles.history',
        'agent_profiles.preview',
        'agent_profiles.probe',
        'agent_profiles.diagnose',
        'agent_profiles.account',
        'appearances.get',
        'characters.get',
        'characters.list',
        'character_animations.catalogue',
        'character_media.import_status',
        'character_media.import_cancel',
        'character_packs.get',
        'character_packs.history',
        'character_bindings.resolve',
        'verifications.get',
        'verifications.list',
        'appearances.list',
        'appearances.history',
        'teams.get',
        'teams.list',
        'teams.presence',
        'teams.jobs',
        'teams.get_job',
        'teams.messages',
        'teams.chat',
        'teams.interjections',
        'teams.reports',
        'teams.history',
        'teams.reviews',
        'events.state',
        'teams.events',
        'teams.pause',
        'teams.stop',
        'teams.cancel',
        'teams.cancel_job',
        'teams.set_supervisor',
        'sessions.cancel',
        'conversations.cancel',
        'conversations.interject',
        'conversations.interjections',
        'conversations.interjection.get',
        'conversations.interjection.cancel',
        'conversations.interjection.resume',
        'conversations.interjection.pause',
        'conversations.interjection.edit',
        'conversations.interjection.send_now',
        'grants.revoke',
        'extensions.update',
        'extensions.archive',
        'extension_bindings.create',
        'extension_bindings.update',
        'extension_bindings.archive',
        'extensions.list',
        'skills.install_status',
        'skills.installs',
        'skills.install_cancel',
        'skills.open_login',
        'extensions.get',
        'extensions.history',
        'extensions.preview',
        'extensions.probe',
        'extension_bindings.list',
        'extension_bindings.get',
        'extension_bindings.history',
        'system.diagnostics',
        'system.events',
        'projects.list',
        'projects.get',
        'projects.inspect',
        'nodes.list',
        'nodes.telemetry.get',
        'nodes.telemetry.history',
        'nodes.history',
        'sessions.list',
        'conversations.list',
        'conversations.list_deleted',
        'conversations.list_archived',
        'trash.list',
        'trash.count',
        'conversations.get',
        'conversations.metadata',
        'conversations.mcp.status',
        'conversations.mcp.reconnect.get',
        'conversations.mcp.reload.get',
        'conversations.mcp.oauth.get',
        // Per-runtime maintenance serialization must not stall unrelated chats.
        'conversations.mcp.reconnect',
        'conversations.mcp.reload',
        'conversations.mcp.oauth.login',
        // Eager Antigravity session/fork runs outside the global write queue and
        // guards only the source conversation via conversationForksInFlight.
        'conversations.fork',
        'conversations.messages',
        'conversations.calls.list',
        'conversations.calls.cancel',
        'conversations.side_questions.list',
        'conversations.side_questions.cancel',
        'conversations.feedback.list',
        'conversations.edit_preview',
        'conversations.rewind_preview',
        'conversations.branches',
        'sessions.get',
        'sessions.events',
        'commands.list',
        'grants.list',
        'grants.get',
        'approvals.list',
        'approvals.browser_upload_grants.list',
        'questions.list',
        // Replies must reach an MCP call even while its approval RPC awaits it.
        // Durable request identity and authorization are still enforced below.
        'questions.respond',
        'questions.cancel',
        'pending.summary',
        'operations.lookup',
        'operations.list',
        'operations.get',
        'operations.page',
        'events.list',
        'files.preview',
        'files.list',
        'files.locate',
        'files.locate_batch',
        'files.external_capabilities',
        'files.open_external',
        'backups.list',
        'tasks.list',
        'tasks.get',
        'workspaces.list',
        'git.status',
        'git.diff',
        'git.summary',
        'git.worktrees',
        'git.branches',
        'git.log',
        'artifacts.list',
        'browsers.list',
        'browsers.events',
        'services.list',
        'swarm.member_sessions',
      ].includes(request.method) ||
      (request.method === 'tools.invoke' &&
        ['commands_output', 'commands_status', 'changes_get', 'operations_get'].includes(
          String((request.params.request as { tool?: string } | undefined)?.tool),
        ));
    let resolve!: (value: unknown) => void, reject!: (error: unknown) => void;
    const result = new Promise((a, b) => {
      resolve = a;
      reject = b;
    });
    let sendGeneration: symbol | undefined;
    const run = async () => {
      let ownsRequest = false;
      let dispatched = false;
      let preserveUnknown = false;
      try {
        if (!updateStatus) this.updates.assertAvailable();
        if (this.closing)
          fail('BUSY', 'Coordinator is shutting down; queued work was not started.');
        const params = procedures[request.method].parse(request.params) as any;
        const durable =
          (request.method.startsWith('team_conversations.') &&
            !/\.(get|list|list_deleted|list_archived|send|changes_summary|changes_detail)$/.test(request.method)) ||
          (request.method.startsWith('squads.') &&
            !/\.(get|list|history|contributions|taxonomy|detail|resolve_team)$/.test(request.method)) ||
          (request.method.startsWith('swarm.') &&
            !/\.(snapshot|list|board_read|inspect_evidence|land_plan|member_sessions)$/.test(request.method)) ||
          (request.method.startsWith('memory.') &&
            !/\.(list|get|revisions)$/.test(request.method)) ||
          [
            'agent_profiles.create',
            'task_browsers.open',
            'task_browsers.open_file',
            'task_browsers.configure',
            'task_browsers.close',
            'terminals.create',
            'terminals.ensure',
            'terminals.close',
            'terminals.preview',
            'agent_profiles.update',
            'agent_profiles.permission_default.set',
            'agent_profiles.codex_network.set',
            'agent_profiles.archive',
            'agent_profiles.delete',
            'sessions.options.set',
            'conversations.create',
            'conversations.prepare',
            'conversations.mcp.reconnect',
            'conversations.mcp.reload',
            'conversations.mcp.oauth.login',
            'conversations.update',
            'conversations.delete',
            'conversations.calls.set_included',
            'conversations.calls.dismiss_seat',
            'conversations.side_questions.create',
            'conversations.side_questions.delete',
            'conversations.feedback.set',
            'conversations.restore',
            'conversations.purge',
            'conversations.archive',
            'trash.clear',
            'conversations.fork',
            'conversations.branch.select',
            'conversations.rewind',
            'conversations.goal.set',
            'conversations.goal.update',
            'conversations.interject',
            'conversations.interjection.cancel',
            'conversations.interjection.resume',
            'conversations.interjection.pause',
            'conversations.interjection.edit',
            'conversations.interjection.send_now',
            'conversations.usage_limit_continue.cancel',
            'teams.member_options.set',
            'appearances.set',
            'characters.import',
            'characters.archive',
            'character_media.import',
            'character_media.import_cancel',
            'character_media.archive',
            'character_packs.save',
            'character_packs.archive',
            'character_bindings.set',
            'verifications.run',
            'teams.create',
            'teams.update',
            'teams.permissions.update',
            'teams.start',
            'teams.pause',
            'teams.stop',
            'teams.resume',
            'teams.cancel',
            'teams.set_supervisor',
            'teams.enqueue',
            'teams.send',
            'teams.cancel_job',
            'teams.post_message',
            'teams.interject',
            'teams.report',
            'teams.request_review',
            'teams.review',
            'teams.reconcile_job',
            'extensions.create',
            'skills.install',
            'skills.install_cancel',
            'skills.open_login',
            'extensions.update',
            'extensions.archive',
            'extension_bindings.create',
            'extension_bindings.update',
            'extension_bindings.archive',
            'connections.update',
            'connections.archive',
            'nodes.pool.configure',
            'nodes.pool.clear_legacy_limits',
            'connection_service.pool.configure',
            'scheduler.configure',
            'scheduler.limit.set',
            'projects.register',
            'projects.ensure_scratch',
            'projects.remove',
            'projects.update_settings',
            'commands.register',
            'grants.issue',
            'grants.revoke',
            'approvals.decide',
            'approvals.browser_upload_grants.clear',
            'questions.answer',
            'questions.respond',
            'questions.cancel',
            'subagents.stop',
            'approvals.revalidate',
            'nodes.register',
            'nodes.update',
            'nodes.remove',
            'tasks.create',
            'tasks.link_session',
            'tasks.handoff',
            'tasks.review',
            'artifacts.register',
            'artifacts.import_image',
            'artifacts.import_file',
            'services.register',
            'workspaces.create',
            'backups.create',
            'backups.restore',
          ].includes(request.method);
        const requestHash = hash(canonical({ method: request.method, params }));
        if (durable) {
          const previous = this.db
            .prepare('SELECT * FROM management_requests WHERE request_id=?')
            .get(request.request_id);
          if (previous) {
            if (previous.request_hash !== requestHash)
              fail(
                'IDEMPOTENCY_CONFLICT',
                'Management request ID is already used for a different intent.',
              );
            // A stored result can be corrupted; that does not undo prior effects.
            preserveUnknown = true;
            if (previous.status === 'rejected') {
              const error = JSON.parse(String(previous.result_json));
              const failure = new CrossnodeError(error.code, error.message);
              // Legacy records were classified by code, without effect evidence.
              preserveUnknown = error.outcome !== 'rejected';
              if (!preserveUnknown) markRequestRejected(failure);
              throw failure;
            }
            if (previous.status !== 'completed') {
              preserveUnknown = true;
              fail(
                'STATE_UNKNOWN',
                'This management request did not record a final result. Inspect current state before another intent.',
              );
            }
            const data = JSON.parse(String(previous.result_json));
            resolve({ api_version: '1', request_id: request.request_id, ok: true, data });
            return;
          }
          this.db
            .prepare('INSERT INTO management_requests VALUES(?,?,?,NULL)')
            .run(request.request_id, requestHash, 'accepted');
          ownsRequest = true;
        }
        let catalogConnectionChanged: boolean | undefined;
        if (request.method === 'nodes.update') {
          const { node_id, expected_revision: _revision, confirm_identity_change: _confirm, ...fields } = params;
          catalogConnectionChanged = canonical({ ...this.nodes.config(node_id), name: '' }) !==
            canonical({ ...nodeSchema.parse({ id: node_id, ...fields }), name: '' });
        }
        dispatched = true;
        const started = performance.now();
        const data = request.method === 'conversations.send'
          ? await dispatchManagementProcedure(this, request.method, params, request.request_id, work => {
              const ready = performance.now();
              const assertCurrent = () => {
                if (this.sendGenerations.get(params.conversation_id) === sendGeneration) return;
                // A cancellation cannot undo an already recorded request.
                if (this.db.prepare('SELECT 1 FROM conversation_turns WHERE id=? OR (conversation_id=? AND key=?)')
                    .get(params.id,params.conversation_id,params.idempotency_key)) return;
                const swarm = this.swarmService.findOpenSwarmForConversation(params.conversation_id);
                if (swarm && this.swarmStore.lookupIntent(swarm.id,'__owner__','main_send_'+params.idempotency_key)) return;
                const error = new CrossnodeError('CANCELLED','The message was cancelled before submission.');
                markRequestRejected(error);
                throw error;
              };
              // Only the independent checks overlap. Commit worktrees, grants, history
              // and swarm deliveries in order, with a fresh check at admission.
              const committed = this.admission.then(async () => {
                if (this.closing) fail('BUSY','Coordinator is shutting down.');
                this.updates.assertAvailable();
                assertCurrent();
                const admitted = performance.now();
                this.sessions.sendAdmission.set(params.id, {
                  conversation:params.conversation_id, receivedAt, started, ready, admitted,
                });
                try { return await work(assertCurrent); } finally { this.sessions.sendAdmission.delete(params.id); }
              });
              this.admission = committed.then(()=>{},()=>{});
              return committed;
            })
          : await this.dispatch(request.method, params, request.request_id);
        if (durable)
          this.db
            .prepare(
              "UPDATE management_requests SET status='completed',result_json=? WHERE request_id=?",
            )
            .run(JSON.stringify(data), request.request_id);
        if (
          durable ||
          [
            'nodes.connect',
            'nodes.disconnect',
            'nodes.share.import',
            'sessions.create',
            'conversations.send',
            'conversations.calls.send',
            'conversations.side_questions.send',
            'conversations.resend',
            'conversations.cancel',
          ].includes(request.method)
        )
          this.db
            .prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
            .run(
              request.method,
              JSON.stringify({
                request_id: request.request_id,
                project_id: params.project_id,
                node_id:
                  (request.method as string) === 'nodes.share.import'
                    ? (data as { node?: { id?: string } } | null)?.node?.id
                    : params.node_id,
                session_id: params.session_id,
                conversation_id: params.conversation_id,
                ...(catalogConnectionChanged === undefined ? {} : { connection_changed: catalogConnectionChanged }),
                 ...(request.method === 'trash.clear' ? { summary: data } : {}),
              }),
              new Date().toISOString(),
            );
        resolve({ api_version: '1', request_id: request.request_id, ok: true, data });
      } catch (error) {
        const safe = publicError(error);
        const outcome = preserveUnknown
          ? 'unknown'
          : !dispatched || requestErrorOutcome(error) === 'rejected'
            ? 'rejected'
            : 'unknown';
        if (ownsRequest && outcome === 'rejected') {
          this.db
            .prepare(
              "UPDATE management_requests SET status='rejected',result_json=? WHERE request_id=? AND status='accepted'",
            )
            .run(JSON.stringify({ ...safe, outcome }), request.request_id);
        }
        recordRequestOutcome(error, outcome);
        reject(error);
      } finally {
        if (!updateStatus) this.updateRpcCount--;
      }
    };
    if (readOnly) {
      const running = run();
      this.reads.add(running);
      void running.finally(() => this.reads.delete(running));
    } else if (request.method === 'conversations.send' && typeof request.params.conversation_id === 'string') {
      // Each chat waits only for earlier mutations and its own previous send.
      // Subsequent global mutations still form a barrier across all open lanes.
      const key = request.params.conversation_id;
      sendGeneration = this.sendGenerations.get(key) ?? Symbol();
      this.sendGenerations.set(key,sendGeneration);
      const pending = Promise.all([this.queue, this.sendLanes.get(key)]).then(run);
      this.sendLanes.set(key, pending);
      void pending.finally(() => {
        if (this.sendLanes.get(key) !== pending) return;
        this.sendLanes.delete(key);
        this.sendGenerations.delete(key);
      });
    } else this.queue = Promise.all([this.queue, ...this.sendLanes.values()]).then(run);
    return result;
  }
  private connectionSignal(signal?: AbortSignal) {
    return signal
      ? AbortSignal.any([signal, this.shutdownAbort.signal])
      : this.shutdownAbort.signal;
  }
  requireOpen(id: string) {
    this.config(id);
    this.assertProjectListed(id);
    const host = this.hosts.get(id);
    if (!host || host.closed)
      fail('PROJECT_CLOSED', 'Open this project explicitly before reading its runtime state.');
    return host;
  }
  assertConversationInput(conversationId: string) {
    const row = this.db.prepare('SELECT deleted_at,archived_at FROM conversations WHERE id=?').get(conversationId);
    if (!row) fail('NOT_FOUND', 'Conversation not found.');
    if (row.deleted_at) fail('CONVERSATION_DELETED', 'Restore this conversation before sending input.');
    if (row.archived_at) fail('CONVERSATION_ARCHIVED', 'Unarchive this conversation before sending input.');
  }
  private conversationGrantStates(projectId: string, grantIds: string[]) {
    if (!grantIds.length) return [];
    const grants = JSON.stringify(grantIds);
    return this.db.prepare(`
      SELECT COALESCE(t.grant_id,s.grant_id) AS grant_id,c.archived_at,c.deleted_at
      FROM conversation_turns t JOIN conversations c ON c.id=t.conversation_id
      LEFT JOIN agent_sessions s ON s.id=t.id
      WHERE c.project_id=? AND COALESCE(t.grant_id,s.grant_id) IN (SELECT value FROM json_each(?))
      UNION ALL
      SELECT j.grant_id,json_extract(c.payload_json,'$.archived_at'),json_extract(c.payload_json,'$.deleted_at')
      FROM team_jobs j JOIN squad_runs r ON r.team_id=j.team_id
      JOIN team_conversations c ON json_extract(c.payload_json,'$.run_id')=r.id
      WHERE c.project_id=? AND j.grant_id IN (SELECT value FROM json_each(?))
    `).all(projectId, grants, projectId, grants);
  }
  assertConversationGrant(projectId: string, grantId: string) {
    const states = this.conversationGrantStates(projectId, [grantId]);
    if (states.some(state => state.deleted_at))
      fail('CONVERSATION_DELETED', 'Restore this conversation before continuing its operation.');
    if (states.some(state => state.archived_at))
      fail('CONVERSATION_ARCHIVED', 'Unarchive this conversation before continuing its operation.');
  }
  async purgeConversation(input: unknown): Promise<{ id: string; purged: true }> {
    const conversationId =
      input && typeof input === 'object' && typeof (input as { conversation_id?: unknown }).conversation_id === 'string'
        ? (input as { conversation_id: string }).conversation_id
        : undefined;
    const projectRow = conversationId
      ? ((this.db.prepare('SELECT project_id FROM conversations WHERE id=?').get(conversationId) ??
          this.db.prepare('SELECT project_id FROM conversation_purges WHERE conversation_id=?').get(conversationId)) as
          | { project_id?: unknown }
          | undefined)
      : undefined;
    const purged = this.conversations.purge(input);
    this.conversationFeedback.purgeConversation(purged.id);
    this.historySearch?.enqueuePurgeConversation(purged.id);
    const tasks: Promise<unknown>[] = [
      this.sessions.conversationRuntimes.closeConversation(purged.id),
      this.conversationCalls.onHostPurged(purged.id),
      this.conversationSideQuestions.onHostPurged(purged.id),
    ];
    if (projectRow?.project_id) {
      const scope = {
        project_id: String(projectRow.project_id),
        target: { kind: 'conversation' as const, id: purged.id },
      };
      tasks.push(this.terminals.closeTarget(scope), this.terminalPreviews.closeTarget(scope));
    }
    const settled = await Promise.allSettled(tasks);
    for (const entry of settled) {
      if (entry.status === 'rejected' && !this.closing) {
        try {
          this.db
            .prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
            .run(
              'conversation.purge_cleanup_failed',
              JSON.stringify({ conversation_id: purged.id, error: publicError(entry.reason) }),
              new Date().toISOString(),
            );
        } catch {}
      }
    }
    return purged;
  }
  async purgeTeamConversation(input: unknown): Promise<{ id: string; purged: true }> {
    const conversationId =
      input && typeof input === 'object' && typeof (input as { conversation_id?: unknown }).conversation_id === 'string'
        ? (input as { conversation_id: string }).conversation_id
        : undefined;
    const projectRow = conversationId
      ? ((this.db.prepare('SELECT project_id FROM team_conversations WHERE id=?').get(conversationId) ??
          this.db.prepare('SELECT project_id FROM team_conversation_purges WHERE conversation_id=?').get(conversationId)) as
          | { project_id?: unknown }
          | undefined)
      : undefined;
    const purged = this.teamConversations.purge(input);
    if (projectRow?.project_id) {
      const scope = {
        project_id: String(projectRow.project_id),
        target: { kind: 'team_conversation' as const, id: purged.id },
      };
      const settled = await Promise.allSettled([
        this.terminals.closeTarget(scope),
        this.terminalPreviews.closeTarget(scope),
      ]);
      for (const entry of settled) {
        if (entry.status === 'rejected' && !this.closing) {
          try {
            this.db
              .prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
              .run(
                'team_conversation.purge_cleanup_failed',
                JSON.stringify({ conversation_id: purged.id, error: publicError(entry.reason) }),
                new Date().toISOString(),
              );
          } catch {}
        }
      }
    }
    return purged;
  }
  private closedPendingStatKey(filename: string): string | null {
    let dbStat: fsSync.Stats;
    try {
      dbStat = fsSync.statSync(filename);
    } catch {
      return null;
    }
    let walMtimeMs = -1;
    let walSize = -1;
    try {
      const walStat = fsSync.statSync(filename + '-wal');
      walMtimeMs = walStat.mtimeMs;
      walSize = walStat.size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') return null;
    }
    return `${filename}\0${dbStat.mtimeMs}\0${dbStat.size}\0${walMtimeMs}\0${walSize}`;
  }
  async pendingSummary() {
    const projects: Array<{
      project_id: string;
      open: boolean;
      approvals: number | null;
      questions: number | null;
      reconciliation: number | null;
      error: string | null;
    }> = [];
    let sliceStarted = performance.now();
    for (const row of this.db.prepare('SELECT id FROM projects WHERE id NOT IN (SELECT project_id FROM project_removals) ORDER BY id').all()) {
      // Yield between project transactions only. A cached zero also takes this
      // path and no SQLite read lock is held while servicing other requests.
      if (performance.now() - sliceStarted >= 8) {
        await new Promise<void>(resolve => setImmediate(resolve));
        sliceStarted = performance.now();
      }
      const id = String(row.id),
        host = this.hosts.get(id);
      let owned: DatabaseSync | undefined;
      try {
        const filename = path.join(this.config(id).state_dir, 'operations.sqlite');
        let closedStatKey: string | null = null;
        if (host) {
          this.closedPendingSummaryCache.delete(id);
        } else {
          closedStatKey = this.closedPendingStatKey(filename);
          if (closedStatKey) {
            const cached = this.closedPendingSummaryCache.get(id);
            if (
              cached &&
              cached.key === closedStatKey &&
              cached.approvals === 0 &&
              cached.questions === 0
            ) {
              projects.push({
                project_id: id,
                open: false,
                approvals: 0,
                questions: 0,
                reconciliation: cached.reconciliation,
                error: null,
              });
              continue;
            }
          } else {
            this.closedPendingSummaryCache.delete(id);
          }
        }
        // Registration creates the state database. A missing closed project's
        // database is unavailable evidence, never proof that its queues are empty.
        const db = host?.store.db ?? (owned = openSqliteDatabase(filename, { profile: 'readonly' }));
        db.exec('BEGIN');
        try {
          const pending = db.prepare(`SELECT o.grant_id,COUNT(*) AS n FROM approvals a
            LEFT JOIN operations o ON o.id=a.operation_id WHERE a.state='pending' GROUP BY o.grant_id`).all();
          const archived = new Set(this.conversationGrantStates(id, pending
            .filter(entry => typeof entry.grant_id === 'string').map(entry => String(entry.grant_id)))
            .filter(state => state.archived_at).map(state => String(state.grant_id)));
          const approvals = pending.reduce((count, entry) => count +
            (archived.has(String(entry.grant_id)) ? 0 : Number(entry.n)), 0);
          const questionGroups = db.prepare("SELECT grant_id,COUNT(*) n FROM operations WHERE tool='agent_user_input' AND status IN ('accepted','running') GROUP BY grant_id").all();
          const hiddenQuestions = new Set(this.conversationGrantStates(id, questionGroups.map(row => String(row.grant_id)))
            .filter(state => state.archived_at || state.deleted_at).map(state => String(state.grant_id)));
          const questions = questionGroups.reduce((n, row) => n + (hiddenQuestions.has(String(row.grant_id)) ? 0 : Number(row.n)),0);
          const reconciliation = Number(
            db
              .prepare(
                "SELECT COUNT(*) AS n FROM operations o WHERE o.status IN ('unknown','partial') AND NOT EXISTS(SELECT 1 FROM reconciliations r WHERE r.operation_id=o.id)",
              )
              .get()?.n ?? 0,
          );
          if (!host) {
            if (closedStatKey && pending.length === 0 && questionGroups.length === 0) {
              this.closedPendingSummaryCache.set(id, {
                key: closedStatKey,
                approvals: 0,
                questions: 0,
                reconciliation,
              });
            } else {
              this.closedPendingSummaryCache.delete(id);
            }
          }
          projects.push({ project_id: id, open: !!host, approvals, questions, reconciliation, error: null });
        } finally {
          db.exec('COMMIT');
        }
      } catch {
        this.closedPendingSummaryCache.delete(id);
        projects.push({
          project_id: id,
          open: !!host,
          approvals: null,
          questions: null,
          reconciliation: null,
          error: 'STATE_UNAVAILABLE',
        });
      } finally {
        owned?.close();
      }
    }
    return {
      projects,
      complete: projects.every((p) => p.error === null),
      approvals: projects.reduce((n, p) => n + (p.approvals ?? 0), 0),
      questions: projects.reduce((n, p) => n + (p.questions ?? 0), 0),
      reconciliation: projects.reduce((n, p) => n + (p.reconciliation ?? 0), 0),
      observed_at: new Date().toISOString(),
    };
  }
  managementEvents(after = 0, limit = 100, latest = false) {
    const rows = this.db
      .prepare(
        'SELECT * FROM management_events WHERE seq>? ORDER BY seq ' +
          (latest ? 'DESC' : 'ASC') +
          ' LIMIT ?',
      )
      .all(after, limit);
    return (latest ? rows.reverse() : rows).map((e) => ({
      sequence: Number(e.seq),
      kind: String(e.kind),
      payload: JSON.parse(String(e.payload_json)),
      created_at: String(e.created_at),
    }));
  }
  project(id: string) {
    this.assertProjectListed(id);
    const row = this.db.prepare('SELECT name,created_at FROM projects WHERE id=?').get(id);
    const cfg = this.config(id);
    const gitSummary = this.checkoutStatusCache.getPrimaryBatch([id]).get(id) ?? null;
    const activeWorktreeCount = this.checkoutStatusCache.getWorktreeCountsBatch([id]).get(id) ?? 0;
    return {
      id,
      name: String(row!.name),
      no_folder: id === NO_FOLDER_PROJECT_ID,
      root: cfg.workspace.root,
      node_id: cfg.node_id,
      open: this.hosts.has(id),
      created_at: String(row!.created_at),
      sandbox_mode: cfg.sandbox_mode ?? null,
      allow_project_env_files: Boolean(cfg.allow_project_env_files),
      git_summary: gitSummary,
      active_worktree_count: activeWorktreeCount,
    };
  }
  projectsList() {
    const rows = this.db
      .prepare(
        'SELECT id,name,created_at FROM projects WHERE id NOT IN (SELECT project_id FROM project_removals) ORDER BY created_at',
      )
      .all();
    const ids = rows.map((r) => String(r.id));
    const gitSummaries = this.checkoutStatusCache.getPrimaryBatch(ids);
    const worktreeCounts = this.checkoutStatusCache.getWorktreeCountsBatch(ids);
    return rows.map((row) => {
      const id = String(row.id);
      const cfg = this.config(id);
      return {
        id,
        name: String(row.name),
        no_folder: id === NO_FOLDER_PROJECT_ID,
        root: cfg.workspace.root,
        node_id: cfg.node_id,
        open: this.hosts.has(id),
        created_at: String(row.created_at),
        sandbox_mode: cfg.sandbox_mode ?? null,
        allow_project_env_files: Boolean(cfg.allow_project_env_files),
        git_summary: gitSummaries.get(id) ?? null,
        active_worktree_count: worktreeCounts.get(id) ?? 0,
      };
    });
  }
  private cacheProjectConfig(id: string, config: HostConfig): void {
    this.parsedProjectConfigCache.delete(id);
    if (this.parsedProjectConfigCache.size >= Backend.MAX_PROJECT_CONFIG_CACHE) {
      const oldest = this.parsedProjectConfigCache.keys().next().value;
      if (oldest !== undefined) this.parsedProjectConfigCache.delete(oldest);
    }
    this.parsedProjectConfigCache.set(id, config);
  }
  config(id: string): HostConfig {
    const open = this.hosts.get(id);
    if (open) return open.config;
    const cached = this.parsedProjectConfigCache.get(id);
    if (cached) {
      this.parsedProjectConfigCache.delete(id);
      this.parsedProjectConfigCache.set(id, cached);
      return cached;
    }
    const row = this.db.prepare('SELECT config_json FROM projects WHERE id=?').get(id);
    if (!row) fail('NOT_FOUND', 'Project is not registered.');
    const parsed = hostConfigSchema.parse(JSON.parse(String(row.config_json)));
    this.cacheProjectConfig(id, parsed);
    return parsed;
  }
  isProjectRemoved(id: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM project_removals WHERE project_id=?').get(id));
  }
  private assertProjectListed(id: string) {
    if (this.isProjectRemoved(id))
      fail('NOT_FOUND', 'Project was removed from the project list. Open its folder to restore it.');
  }
  private static readonly DEFAULT_GRANT_PRUNE_MIN_AGE_MS = 60 * 60 * 1000;
  private static readonly SAVE_GRANT_PRUNE_THRESHOLD = 128;
  private filterPrunableRevokedGrants(
    host: Host,
    grants: readonly Grant[],
    minAgeMs: number,
  ): { kept: Grant[]; prunedIds: string[] } {
    if (!grants.length || host.closed) return { kept: [...grants], prunedIds: [] };
    const revokedAt = new Map<string, string | null>();
    for (const row of host.store.db
      .prepare(
        `SELECT r.grant_id, g.created_at AS revoked_at
         FROM revoked r
         LEFT JOIN grant_revocation_reasons g ON g.grant_id=r.grant_id`,
      )
      .all()) {
      revokedAt.set(String(row.grant_id), row.revoked_at ? String(row.revoked_at) : null);
    }
    if (!revokedAt.size) return { kept: [...grants], prunedIds: [] };
    const pendingApprovalGrants = new Set<string>(
      host.store.db
        .prepare(
          `SELECT DISTINCT o.grant_id
           FROM approvals a
           JOIN operations o ON o.id=a.operation_id
           LEFT JOIN approval_intents i ON i.operation_id=a.operation_id
           WHERE a.state='pending'
              OR (a.state='approved' AND i.execution_state='not_started' AND o.status='accepted')`,
        )
        .all()
        .map((row) => String(row.grant_id)),
    );
    const activeSessionGrants = new Set<string>(
      this.db
        .prepare(
          `SELECT DISTINCT grant_id
           FROM agent_sessions
           WHERE project_id=? AND status NOT IN ('succeeded','failed','cancelled')`,
        )
        .all(host.config.workspace.id)
        .map((row) => String(row.grant_id)),
    );
    for (const live of this.sessions?.live.values() ?? []) {
      activeSessionGrants.add(live.grant_id);
    }
    const cutoffMs = Date.now() - Math.max(0, minAgeMs);
    const kept: Grant[] = [];
    const prunedIds: string[] = [];
    for (const grant of grants) {
      if (
        !revokedAt.has(grant.id) ||
        pendingApprovalGrants.has(grant.id) ||
        activeSessionGrants.has(grant.id)
      ) {
        kept.push(grant);
        continue;
      }
      const revokedTimestamp = revokedAt.get(grant.id);
      const revokedMs = revokedTimestamp ? Date.parse(revokedTimestamp) : Number.NaN;
      const expiresMs = Date.parse(grant.expires_at);
      const referenceMs = Number.isFinite(revokedMs) ? revokedMs : expiresMs;
      if (Number.isFinite(referenceMs) && referenceMs <= cutoffMs) {
        prunedIds.push(grant.id);
      } else {
        kept.push(grant);
      }
    }
    return { kept, prunedIds };
  }
  private async unlinkGrantCapabilities(stateDir: string, grantIds: readonly string[]): Promise<void> {
    if (!grantIds.length) return;
    const folder = path.join(stateDir, 'capabilities');
    const entries = await fs.readdir(folder).catch(() => null);
    if (!entries?.length) return;
    const existing = new Set(entries);
    const targets: string[] = [];
    for (const grantId of grantIds) {
      for (const suffix of ['.token', '.bridge.json']) {
        const name = grantId + suffix;
        if (existing.has(name)) targets.push(path.join(folder, name));
      }
    }
    const concurrency = 16;
    for (let i = 0; i < targets.length; i += concurrency) {
      await Promise.all(
        targets.slice(i, i + concurrency).map((file) => fs.unlink(file).catch(() => {})),
      );
    }
  }
  private async pruneRevokedGrants(
    host: Host,
    options?: { minAgeMs?: number },
  ): Promise<number> {
    if (host.closed || this.closing || !host.config.grants.length) return 0;
    const minAgeMs = options?.minAgeMs ?? Backend.DEFAULT_GRANT_PRUNE_MIN_AGE_MS;
    const { kept, prunedIds } = this.filterPrunableRevokedGrants(host, host.config.grants, minAgeMs);
    if (!prunedIds.length) return 0;
    this.save(host, { ...host.config, grants: kept }, true);
    const bound = this.boundGrantIds.get(host);
    if (bound) {
      for (const id of prunedIds) bound.delete(id);
    }
    await this.unlinkGrantCapabilities(host.config.state_dir, prunedIds);
    return prunedIds.length;
  }
  save(host: Host, config: HostConfig, skipGrantPrune = false) {
    let nextConfig = config;
    let prunedIds: string[] = [];
    if (
      !skipGrantPrune &&
      !host.closed &&
      !this.closing &&
      config.grants.length > Backend.SAVE_GRANT_PRUNE_THRESHOLD
    ) {
      const filtered = this.filterPrunableRevokedGrants(
        host,
        config.grants,
        Backend.DEFAULT_GRANT_PRUNE_MIN_AGE_MS,
      );
      if (filtered.prunedIds.length) {
        nextConfig = { ...config, grants: filtered.kept };
        prunedIds = filtered.prunedIds;
      }
    }
    this.db
      .prepare('UPDATE projects SET config_json=? WHERE id=?')
      .run(JSON.stringify(nextConfig), nextConfig.workspace.id);
    host.config = nextConfig;
    this.cacheProjectConfig(nextConfig.workspace.id, nextConfig);
    if (prunedIds.length) {
      const bound = this.boundGrantIds.get(host);
      if (bound) {
        for (const id of prunedIds) bound.delete(id);
      }
      void this.unlinkGrantCapabilities(nextConfig.state_dir, prunedIds).catch(() => {});
    }
    this.bindGrants(host);
  }
  private bindGrants(host: Host) {
    let bound = this.boundGrantIds.get(host);
    if (!bound) {
      bound = new Set<string>();
      this.boundGrantIds.set(host, bound);
    }
    const pending = host.config.grants.filter((grant) => !bound.has(grant.id));
    if (!pending.length) return;
    const apply = () => {
      for (const grant of pending) {
        if (grant.checkout) {
          host.store.bind(
            'grant-v2:' + grant.id,
            hash(
              canonical({
                token_hash: grant.token_hash,
                workspace_id: grant.workspace_id,
                session_id: grant.session_id,
                checkout: grant.checkout,
              }),
            ),
          );
        } else {
          host.store.bind(
            'grant:' + grant.id,
            hash(
              canonical({
                token_hash: grant.token_hash,
                workspace_id: grant.workspace_id,
                session_id: grant.session_id,
              }),
            ),
          );
        }
      }
    };
    if (pending.length > 1 && !host.store.db.isTransaction) host.store.transaction(apply);
    else apply();
    for (const grant of pending) bound.add(grant.id);
  }
  bindResources(host: Host) {
    host.store.publicBrowserNavigationScope=id=>this.taskBrowsers.isPublicNavigationScope(host,id);
    host.store.projectFilePreviewScope=id=>this.taskBrowsers.isProjectFilePreviewScope(host,id);
    host.beginOwnerOperation = () => {
      if (this.closing) {
        const error = new CrossnodeError('BUSY', 'Coordinator is shutting down; this tool was not started.');
        markRequestRejected(error); throw error;
      }
      this.updates.assertAvailable(); this.updateToolCount++;
      return () => { this.updateToolCount--; };
    };
    const evidence = new ConversationEvidence(this.db);
    host.canReadHistoricalOperation = (grant, operationId) =>
      evidence.canRead(host, grant, operationId);
    host.onToolReceipt = async (grant, tool, args, result, context) => {
      // Preserve real outcomes, not tool bodies, credentials, file contents or binary payloads.
      const value = result && typeof result === 'object' ? (result as Record<string, any>) : {};
      const data =
        value.data && typeof value.data === 'object' ? (value.data as Record<string, any>) : value;
      const run =
        data.result && typeof data.result === 'object'
          ? (data.result as Record<string, any>)
          : data;
      const operation =
        data.operation && typeof data.operation === 'object' ? data.operation : data;
      const input = Object.fromEntries(
        [
          'operation_id',
          'artifact_id',
          'path',
          'paths',
          'overwrite',
          'crop',
          'query',
          'profile_id',
          'executable',
          'args',
          'script',
          'shell',
          'browser_id',
          'extension_id',
          'tool',
          'idempotency_key',
        ]
          .filter((key) => args[key] !== undefined)
          .map((key) => [key, args[key]]),
      );
      if (Array.isArray(args.files))
        input.files = args.files.map((file: any) => ({ path: file?.path }));
      const error = value.error ?? run.error;
      if (['changes_apply', 'changes_restore', 'artifacts_save', 'commands_start', 'commands_exec'].includes(tool)) {
        this.checkoutStatusCache.markStale(host.config.workspace.id);
      }
      // Preserve the exact authorized Host image/media bytes as immutable artifacts for all
      // providers so step previews survive temp-file deletion, overwrites, external
      // paths, worktree checkouts, and conversation switches.
      let projection;
      let projectionError;
      if ((tool === 'images_read' || tool === 'media_read') && !error) {
        const session = this.db
          .prepare('SELECT provider FROM agent_sessions WHERE grant_id=? ORDER BY created_at DESC LIMIT 1')
          .get(grant.id);
        if (session) {
          try {
            projection =
              tool === 'images_read'
                ? await captureToolImageReceipt(this.artifacts, host, {
                    tool, input: args, result, request_id: context.request_id, grant_id: grant.id,
                  })
                : await captureToolMediaReceipt(this.artifacts, host, {
                    tool, result, request_id: context.request_id, grant_id: grant.id,
                  });
          } catch (failure) {
            projectionError = publicError(failure);
          }
        }
      }
      this.sessions.recordToolReceipt(grant.id, {
        tool,
        input,
        ...(context.source ? { source: context.source } : {}),
        ...(projection ? {projection} : {}),
        ...(projectionError ? {projection_error: projectionError} : {}),
        result: {
          data: {
            ...(typeof operation.id === 'string' ? { id: operation.id } : {}),
            ...(typeof data.operation_id === 'string' ? { operation_id: data.operation_id } : {}),
            ...(typeof data.status === 'string' ? { status: data.status } : {}),
            ...(typeof operation.status === 'string' ? { status: operation.status } : {}),
            ...(tool === 'media_read' && !error
              ? {
                  ...(typeof data.media_kind === 'string' ? { media_kind: data.media_kind } : {}),
                  ...(typeof data.mime_type === 'string' ? { mime_type: data.mime_type } : {}),
                  ...(typeof data.bytes === 'number' ? { bytes: data.bytes } : {}),
                  ...(typeof data.sha256 === 'string' ? { sha256: data.sha256 } : {}),
                  ...(typeof data.source_path === 'string' ? { source_path: data.source_path } : {}),
                  ...(data.duration_ms === null || typeof data.duration_ms === 'number'
                    ? { duration_ms: data.duration_ms }
                    : {}),
                  ...(typeof data.has_audio === 'boolean' ? { has_audio: data.has_audio } : {}),
                  ...(typeof data.has_video === 'boolean' ? { has_video: data.has_video } : {}),
                }
              : {}),
            ...(tool === 'plan_update' && !error && data.plan && typeof data.plan === 'object'
              ? { plan: data.plan }
              : {}),
            ...(run.exit_code === null || typeof run.exit_code === 'number'
              ? { exit_code: run.exit_code }
              : {}),
            ...(error
              ? {
                  error: {
                    code: String(error.code ?? 'TOOL_FAILED'),
                    message: String(error.message ?? '').slice(0, 500),
                  },
                }
              : {}),
          },
          ...(value.error
            ? {
                error: {
                  code: String(value.error.code ?? 'TOOL_FAILED'),
                  message: String(value.error.message ?? '').slice(0, 500),
                },
              }
            : {}),
        },
      });
    };
    host.scopedBrowserInfo = (grant) =>
      this.browsers
        .list(host)
        .filter((tab) => this.taskBrowsers.canAccess(host, grant, tab.id))
        .map((tab) => ({
          id: tab.id,
          browser_id: tab.id,
          url: tab.url,
          execution_node_id: host.config.node_id,
        }));
    host.projectName = () => {
      const row = this.db
        .prepare('SELECT name FROM projects WHERE id=?')
        .get(host.config.workspace.id);
      return row?.name ? String(row.name) : null;
    };
    host.scopedSwarmTool = (grant, tool, args) => this.swarmService.invoke(grant, tool, args);
    host.scopedSwarmHint = (grant) => this.swarmService.scopedSwarmHint(grant);
    host.scopedSessionProvider = (grant) => {
      const row = this.db
        .prepare('SELECT provider FROM agent_sessions WHERE id=? OR grant_id=? ORDER BY created_at DESC LIMIT 1')
        .get(grant.session_id, grant.id);
      const provider = typeof row?.provider === 'string' ? row.provider : null;
      return provider === 'claude' ||
        provider === 'codex' ||
        provider === 'dsh' ||
        provider === 'antigravity' ||
        provider === 'minimax' ||
        provider === 'zcode' ||
        provider === 'grok'
        ? provider
        : null;
    };
    host.extensionSnapshotHash = (id) => {
      const snapshot = this.extensions.sessionSnapshot(id);
      if (!snapshot || snapshot.context.session_id !== id || snapshot.context.project_id !== host.config.workspace.id) return;
      // snapshot_hash includes a fresh session ID on every turn. Validate it first, then
      // hash all effective fields and the actual MCP catalog, excluding only that nonce.
      const { snapshot_hash: _digest, context, ...records } = this.extensions.registry.validateSnapshot(snapshot);
      const { session_id: _session, ...selection } = context;
      return hash(canonical({ ...records, selection, catalog: this.extensions.sessionCatalog(id)?.catalog_hash ?? null }));
    };
    host.scopedToolProfile = (grant) => {
      let isCallSidecar = false;
      let hasCalls = false;
      const turnRow = this.db
        .prepare('SELECT conversation_id,text,kind FROM conversation_turns WHERE grant_id=? ORDER BY sequence DESC LIMIT 1')
        .get(grant.id);
      if (turnRow?.conversation_id) {
        const conversationId = String(turnRow.conversation_id);
        const convRow = this.db
          .prepare('SELECT sidecar_of FROM conversations WHERE id=?')
          .get(conversationId);
        isCallSidecar = Boolean(convRow?.sidecar_of);
        if (!isCallSidecar) {
          const callRow = this.db
            .prepare('SELECT 1 FROM conversation_call_runs WHERE host_conversation_id=? LIMIT 1')
            .get(conversationId);
          hasCalls = Boolean(callRow);
        }
      }
      const snapshot = this.extensions.sessionSnapshot(grant.session_id);
      const hasMcpExtensions = Boolean(
        snapshot?.extensions.some((record) => record.definition.kind === 'mcp'),
      );
      const prefs = this.preferences.get();
      const bootstrappedSwarm = !grant.swarm
        ? this.swarmService.findBootstrappedSwarmForGrant(grant.id)
        : null;
      const currentTurnText = String(turnRow?.text ?? '');
      const requestedSwarmRecently =
        prefs.swarm_auto_bootstrap === 'on_user_request' &&
        !declinesSwarm(currentTurnText) &&
        (requestsSwarm(currentTurnText) ||
          (Boolean(turnRow?.conversation_id) &&
            (
              this.db
                .prepare(
                  "SELECT text FROM conversation_turns WHERE conversation_id=? AND kind='message' ORDER BY sequence DESC LIMIT 3",
                )
                .all(String(turnRow!.conversation_id)) as Array<{ text?: unknown }>
            ).some((row) => requestsSwarm(String(row.text ?? '')))));
      const canAutoBootstrap =
        !grant.swarm &&
        !bootstrappedSwarm &&
        Boolean(turnRow?.conversation_id) &&
        !isCallSidecar &&
        turnRow?.kind === 'message' &&
        (prefs.swarm_auto_bootstrap === 'always' || requestedSwarmRecently);
      const browserTargetId =
        turnRow?.conversation_id !== undefined
          ? String(turnRow.conversation_id)
          : this.taskBrowsers.targetForGrant(host, grant)?.id;
      const browserSettings = browserTargetId
        ? this.db.prepare("SELECT enabled FROM task_browser_settings WHERE project_id=? AND kind='conversation' AND target_id=?")
            .get(grant.workspace_id, browserTargetId)
        : undefined;
      const hasTabs = Boolean(host.scopedBrowserInfo?.(grant).length);
      return {
        ...(browserTargetId ? {
          browser_enabled: hasTabs || !browserSettings || Boolean(browserSettings.enabled),
          has_open_browser_tabs: hasTabs,
        } : {}),
        is_call_sidecar: isCallSidecar,
        has_calls: hasCalls,
        has_mcp_extensions: hasMcpExtensions,
        memory_enabled: prefs.memory_enabled,
        ...(grant.swarm
          ? { swarm_role: grant.swarm.role, swarm_depth: grant.swarm.depth }
          : bootstrappedSwarm
            ? { swarm_role: 'coordinator' as const, swarm_depth: 0 }
            : { swarm_auto_bootstrap: canAutoBootstrap }),
      };
    };
    host.scopedResourcePolicy = (grant, tool, args) => {
      if (tool !== 'mcp_call') fail('UNSUPPORTED', 'No dynamic policy exists for this resource.');
      return this.extensions.policy(grant, args);
    };
    host.approvalResourcePolicy = (grant, tool, args) => {
      if (tool !== 'mcp_call')
        fail('UNSUPPORTED', 'No dynamic approval policy exists for this resource.');
      return this.extensions.policy(grant, args, true);
    };
    host.approvalResourceTool = (grant, tool, args) =>
      tool === 'mcp_call'
        ? this.extensions.invokeApproved(grant, tool, args)
        : host.scopedResourceTool!(grant, tool, args);
    const browserActor = (session_id: string) => {
      let label = 'AI';
      try {
        const session = this.sessions.get(session_id);
        const providers: Record<string, string> = {
          antigravity: 'Gemini', gemini: 'Gemini', claude: 'Claude', codex: 'Codex',
          minimax: 'MiniMax', dsh: 'DeepSeek', deepseek: 'DeepSeek', grok: 'Grok',
        };
        label = providers[session.provider] ?? session.provider;
        const id = session.agent_profile?.profile_id;
        if (id) label = this.agentProfiles.get(id).name.trim() || label;
      } catch { /* A missing display profile does not affect tool access. */ }
      return { session_id, label: label.slice(0, 20) };
    };
    host.onBrowserUploadPending = (grant, id) => {
      if (this.taskBrowsers.canAccess(host, grant, id))
        void this.browsers.indicateAgent(host, id, browserActor(grant.session_id), true).catch(() => {});
    };
    host.browserTargetInfo = id => this.browsers.targetInfo(host, id);
    host.browserUploadScopeKey = grant => this.taskBrowsers.targetForGrant(host, grant)?.id ?? null;
    host.scopedResourceTool = async (grant, tool, args, beforeAction, options) => {
      if (tool === 'skills_install') {
        const session = this.extensions.sessionSnapshot(grant.session_id);
        if (!session) fail('SCOPE_DENIED', 'Skill installation requires a managed Crossnode session.');
        return this.skillInstalls.install({ source: String(args.source),
          scope: { type: 'project', target_id: grant.workspace_id } }, {
          session_id: grant.session_id, project_id: grant.workspace_id, provider: session.context.provider,
          agent_profile_id: session.context.agent_profile_id,
          disabled_extension_ids: session.context.disabled_extension_ids,
          assertAuthorized: () => {
            const current = this.db.prepare('SELECT project_id,grant_id,status FROM agent_sessions WHERE id=?').get(grant.session_id);
            if (!current || current.project_id !== grant.workspace_id || current.grant_id !== grant.id)
              fail('SCOPE_DENIED', 'The Agent session ended before skill installation completed.');
            // A normal reply containing the login link may finish before the user signs in.
            // Preserve that explicitly started background job, but never a cancelled/revoked one.
            if (current.status === 'succeeded' && !host.closed &&
                [null, 'session_finished'].includes(host.store.revocationReason(grant.id))) return;
            beforeAction?.();
            if (!['accepted', 'preparing', 'running'].includes(String(current.status)))
              fail('SCOPE_DENIED', 'The Agent session was interrupted before skill installation completed.');
          },
        });
      }
      if (tool === 'skills_install_status') return this.skillInstalls.status(String(args.install_id),
        this.skillInstallSession(String(args.install_id), grant.session_id));
      if (tool === 'skills_install_cancel') return this.skillInstalls.cancel(String(args.install_id),
        this.skillInstallSession(String(args.install_id), grant.session_id));
      if (tool === 'browser_tabs') return this.taskBrowsers.agentList(host, grant, args);
      if (tool === 'browser_open') {
        const opened = await this.taskBrowsers.agentOpen(
          host,
          grant,
          args as Parameters<TaskBrowsers['agentOpen']>[2],
          beforeAction,
        );
        await this.browsers.indicateAgent(host, opened.browser_id, browserActor(grant.session_id)).catch(() => {});
        if (!this.sessions.conversationRuntimes.refreshToolCatalogForSession(grant.session_id)) {
          const convRow = this.db
            .prepare('SELECT conversation_id FROM conversation_turns WHERE id=?')
            .get(grant.session_id) as { conversation_id?: string } | undefined;
          if (convRow?.conversation_id) {
            this.sessions.conversationRuntimes.refreshToolCatalog(String(convRow.conversation_id));
          }
        }
        return opened;
      }
      if (tool === 'host_conversation_read')
        return this.conversationCalls.readHostConversation(grant, args as Parameters<ConversationCalls['readHostConversation']>[1]);
      if (tool === 'call_result_read')
        return this.conversationCalls.readCallResult(grant, args as Parameters<ConversationCalls['readCallResult']>[1]);
      if (tool === 'history_search') {
        const scope = String(args.scope ?? 'all');
        const kinds: HistorySourceKind[] | undefined =
          scope === 'conversations'
            ? ['conversation_turn']
            : scope === 'swarms'
              ? ['swarm_board', 'swarm_decision']
              : scope === 'decisions'
                ? ['swarm_decision']
                : undefined;
        const explicitProjectId =
          typeof args.project_id === 'string' && args.project_id.trim()
            ? args.project_id.trim()
            : undefined;
        const allProjects = args.all_projects !== false;
        const projectId = explicitProjectId ?? (allProjects ? undefined : grant.workspace_id);
        return this.historySearch.search({
          ...(projectId ? { project_id: projectId } : {}),
          ...(typeof args.query === 'string' ? { query: args.query } : {}),
          ...(typeof args.conversation_id === 'string'
            ? { conversation_id: args.conversation_id }
            : {}),
          ...(kinds ? { kinds } : {}),
          include_archived: args.include_archived !== false,
          limit: typeof args.limit === 'number' ? args.limit : 10,
          offset: typeof args.offset === 'number' ? args.offset : 0,
        });
      }
      if (tool === 'history_read') {
        const explicitProjectId =
          typeof args.project_id === 'string' && args.project_id.trim()
            ? args.project_id.trim()
            : undefined;
        return this.historySearch.readDocument({
          ...(explicitProjectId ? { project_id: explicitProjectId } : {}),
          ...(typeof args.doc_id === 'string' ? { doc_id: args.doc_id } : {}),
          ...(typeof args.conversation_id === 'string'
            ? { conversation_id: args.conversation_id }
            : {}),
          offset: typeof args.offset === 'number' ? args.offset : 0,
          limit: typeof args.limit === 'number' ? args.limit : 8192,
        });
      }
      if (
        ['memory_list', 'memory_read', 'memory_upsert', 'memory_revert'].includes(tool) &&
        !this.preferences.get().memory_enabled
      ) {
        fail('SCOPE_DENIED', 'Persistent memory is disabled in Workstation Settings.');
      }
      if (tool === 'memory_list') {
        const ctx = this.resolveSessionMemoryContext(grant);
        const scopeKind = args.scope_kind as MemoryScopeKind | undefined;
        const includeArchived = Boolean(args.include_archived);
        const query =
          typeof args.query === 'string' && args.query.trim() ? args.query.trim() : undefined;
        const limit = typeof args.limit === 'number' ? args.limit : 50;
        let entries: MemoryEntryRecord[];
        if (scopeKind === 'project') {
          entries = this.memoryStore.list({
            scope_kind: 'project',
            scope_id: ctx.project_id,
            include_archived: includeArchived,
            ...(query ? { query } : {}),
            limit,
          });
        } else if (scopeKind === 'profile') {
          entries = ctx.agent_profile_id
            ? this.memoryStore.list({
                scope_kind: 'profile',
                scope_id: ctx.agent_profile_id,
                include_archived: includeArchived,
                ...(query ? { query } : {}),
                limit,
              })
            : [];
        } else if (scopeKind === 'global') {
          entries = this.memoryStore.list({
            scope_kind: 'global',
            include_archived: includeArchived,
            ...(query ? { query } : {}),
            limit,
          });
        } else {
          entries = this.memoryStore.list({
            project_id: ctx.project_id,
            ...(ctx.agent_profile_id ? { agent_profile_id: ctx.agent_profile_id } : {}),
            include_archived: includeArchived,
            ...(query ? { query } : {}),
            limit,
          });
        }
        return {
          total: entries.length,
          entries: entries.map(({ content: _content, ...summary }) => summary),
        };
      }
      if (tool === 'memory_read') {
        const ctx = this.resolveSessionMemoryContext(grant);
        const scopeKind = args.scope_kind as MemoryScopeKind;
        const scopeId =
          scopeKind === 'project'
            ? ctx.project_id
            : scopeKind === 'profile'
              ? ctx.agent_profile_id
              : 'owner';
        if (!scopeId) {
          fail(
            'SCOPE_DENIED',
            'This session is not bound to an Agent profile for profile-scoped memory.',
          );
        }
        const entry = this.memoryStore.get({
          scope_kind: scopeKind,
          scope_id: scopeId,
          slug: String(args.slug),
        });
        if (!entry) fail('NOT_FOUND', 'Memory entry was not found.');
        return entry;
      }
      if (tool === 'memory_upsert' || tool === 'memory_revert') {
        if (grant.permission_mode === 'read_only') {
          fail('SCOPE_DENIED', 'Persistent memory writes are unavailable in read-only mode.');
        }
        if (grant.swarm?.role === 'worker') {
          fail('SCOPE_DENIED', 'Swarm workers have read-only access to persistent memory.');
        }
        const isCallSidecar = Boolean(
          grant.session_id &&
            this.db
              .prepare(
                `SELECT 1 FROM conversation_turns t
                 JOIN conversations c ON c.id = t.conversation_id
                 WHERE t.id=? AND c.sidecar_of IS NOT NULL`,
              )
              .get(grant.session_id),
        );
        if (isCallSidecar) {
          fail('SCOPE_DENIED', 'Call sidecar sessions have read-only access to persistent memory.');
        }
        beforeAction?.();
        const ctx = this.resolveSessionMemoryContext(grant);
        const scopeKind = (args.scope_kind ?? 'project') as MemoryScopeKind;
        const scopeId =
          scopeKind === 'project'
            ? ctx.project_id
            : scopeKind === 'profile'
              ? ctx.agent_profile_id
              : 'owner';
        if (!scopeId) {
          fail(
            'SCOPE_DENIED',
            'This session is not bound to an Agent profile for profile-scoped memory.',
          );
        }
        const meta = {
          actor: ctx.actor,
          caller_key: grant.session_id ? String(grant.session_id) : grant.workspace_id,
          source_kind: 'agent_auto' as const,
          source_conversation_id: ctx.conversation_id,
          source_swarm_id: ctx.swarm_id,
          source_session_id: grant.session_id ? String(grant.session_id) : null,
        };
        if (tool === 'memory_upsert') {
          return this.memoryStore.upsert(
            {
              scope_kind: scopeKind,
              scope_id: scopeId,
              slug: String(args.slug),
              title: String(args.title),
              summary: String(args.summary),
              content: String(args.content),
              tags: Array.isArray(args.tags) ? args.tags.map(String) : [],
              ...(typeof args.reason === 'string' ? { reason: args.reason } : {}),
              idempotency_key: String(args.idempotency_key),
            },
            meta,
          );
        }
        return this.memoryStore.revert(
          {
            scope_kind: scopeKind,
            scope_id: scopeId,
            slug: String(args.slug),
            ...(typeof args.target_rev === 'number' ? { target_rev: args.target_rev } : {}),
            ...(typeof args.reason === 'string' ? { reason: args.reason } : {}),
            idempotency_key: String(args.idempotency_key),
          },
          meta,
        );
      }
      if (['extensions_list', 'skills_read', 'mcp_call'].includes(tool))
        return this.extensions.invoke(grant, tool, args);
      if (tool === 'media_read') {
        const id = String(args.artifact_id);
        if (!host.grantHasArtifact(grant, id))
          fail('SCOPE_DENIED', 'This media attachment is not granted to this Agent session.');
        beforeAction?.();
        const { filename, info } = await this.artifacts.openVerifiedFile(host, id);
        return {
          filename,
          name: info.name ?? path.posix.basename(info.path.replaceAll('\\', '/')),
          sha256: info.hash,
          artifact_id: info.id,
        };
      }
      if (tool === 'documents_read') {
        const id = String(args.artifact_id);
        if (!host.grantHasArtifact(grant, id))
          fail('SCOPE_DENIED', 'This document attachment is not granted to this Agent session.');
        beforeAction?.();
        const { filename, info } = await this.artifacts.documentSource(host, id);
        if (args.expected_hash && args.expected_hash !== info.hash)
          fail('VERSION_CONFLICT', 'This attachment does not match the requested document version.');
        const document = await host.documents.read({ filename, name: info.name ?? info.path },
          { ...args, expected_hash: info.hash }, () => {
            beforeAction?.();
            if (!host.grantHasArtifact(grant, id)) fail('SCOPE_DENIED', 'Document attachment authorization changed.');
          });
        return { ...document, artifact_id: id };
      }
      if (tool === 'artifacts_read') {
        const id = String(args.artifact_id);
        if (!host.grantHasArtifact(grant, id))
          fail('SCOPE_DENIED', 'This artifact is not granted to this Agent session.');
        return this.artifacts.read(
          host,
          id,
          Number(args.offset),
          Number(args.limit),
          args.encoding as 'base64' | 'utf8',
        );
      }
      if (tool === 'artifacts_save') {
        const id = String(args.artifact_id);
        if (!host.grantHasArtifact(grant, id))
          fail('SCOPE_DENIED', 'This artifact is not granted to this Agent session.');
        beforeAction?.();
        return this.artifacts.readBytes(host, id);
      }
      const id = String(args.browser_id);
      if (grant.id !== 'local-owner' && !this.taskBrowsers.canAccess(host, grant, id))
        fail('SCOPE_DENIED', 'This browser is not granted to this Agent session.');
      const actor =
        grant.id === 'local-owner'
          ? undefined
          : {
              ...browserActor(grant.session_id),
              expected_revision: args.expected_revision as number | undefined,
              approvedUploadPaths: options?.approvedUploadPaths,
              protectedDirs: [host.config.state_dir],
              resolveUploadFiles: async () => {
                if (!grant.modes.includes('read')) fail('SCOPE_DENIED', 'Browser uploads require read access.');
                return (await host.checkouts.resolveContext(grant)).files;
              },
              resolveDownloadFiles: async () => {
                if (grant.permission_mode === 'read_only' || !grant.modes.includes('edit'))
                  fail('SCOPE_DENIED', 'Browser downloads require edit access.');
                if (grant.approval_tools?.includes('changes_apply'))
                  fail('SCOPE_DENIED', 'Browser auto-download is disabled when file edits require explicit approval.');
                return (await host.checkouts.resolveContext(grant)).files;
              },
              before_action: () => {
                beforeAction?.();
                if (!this.taskBrowsers.canAccess(host, grant, id))
                  fail('SCOPE_DENIED', 'Browser task scope changed while this action was queued.');
              },
            };
      if (tool === 'browser_release') return this.browsers.releaseAgent(host, id, grant.session_id);
      host.store.event(grant.id, null, 'browser.' + tool, { browser_id: id, action: args.action });
      if (tool === 'browser_snapshot') {
        const { browser_id, ...options } = args;
        return this.browsers.snapshot(host, id, browserSnapshotOptionsSchema.parse(options), actor);
      }
      if (tool === 'browser_eval') {
        return this.browsers.evaluate(
          host,
          id,
          {
            expression: String(args.expression),
            ...(args.await_promise !== undefined ? { await_promise: Boolean(args.await_promise) } : {}),
            ...(args.timeout_ms !== undefined ? { timeout_ms: Number(args.timeout_ms) } : {}),
          },
          actor,
        );
      }
      if (tool === 'browser_emulate') {
        const { browser_id: _b, idempotency_key: _k, ...emulateArgs } = args;
        return this.browsers.emulate(
          host,
          id,
          emulateArgs as Parameters<Browsers['emulate']>[2],
          actor,
        );
      }
      if (tool === 'browser_navigate' || tool === 'browser_action' || tool === 'browser_batch')
        return this.browsers.withPreflightRecovery(host, id, actor, () => {
          beforeAction?.();
          if (grant.id !== 'local-owner' && !this.taskBrowsers.canAccess(host, grant, id))
            fail('SCOPE_DENIED', 'Browser task scope changed before recovery observation.');
        }, async () => {
          const legacySelectorOnly =
            tool === 'browser_navigate' ||
            (tool === 'browser_action' &&
              !args.ref &&
              !args.point &&
              ['click', 'fill', 'select', 'press'].includes(String(args.action ?? '')));
          if (actor && args.expected_revision === undefined && legacySelectorOnly &&
              this.db.prepare('SELECT 1 FROM task_browser_tabs WHERE browser_id=?').get(id)) {
            const error = new CrossnodeError('BROWSER_SNAPSHOT_REQUIRED',
              'This action was not executed. Review the returned recovery snapshot or read browser_snapshot, then send its page_revision as expected_revision with a new intent key.');
            markRequestRejected(error);
            throw error;
          }
          if (tool === 'browser_navigate')
            return this.browsers.navigate(host, id,
              await this.taskBrowsers.navigationUrl(host, id, String(args.url)),
              args.snapshot as Parameters<Browsers['navigate']>[3], actor);
          if (tool === 'browser_batch')
            return this.browsers.batch(
              host,
              id,
              {
                steps: args.steps as Parameters<Browsers['batch']>[2]['steps'],
                stop_on_error: args.stop_on_error !== false,
              },
              args.snapshot as Parameters<Browsers['batch']>[3],
              actor, options?.approvedUploadPaths,
            );
          const {
            browser_id: _browserId,
            expected_revision: _expectedRev,
            idempotency_key: _idem,
            snapshot: snapshotOpts,
            response_detail: _detail,
            ...stepArgs
          } = args;
          return this.browsers.action(host, id,
            stepArgs as unknown as Parameters<Browsers['action']>[2],
            snapshotOpts as Parameters<Browsers['action']>[3], actor, options?.approvedUploadPaths);
        });
      const { browser_id: _shotBrowserId, ...shotOpts } = args;
      const artifact = await this.browsers.screenshot(
        host,
        id,
        actor,
        shotOpts as Parameters<Browsers['screenshot']>[3],
      );
      if (artifact?.id && grant.id !== 'local-owner') {
        host.authorizeSessionProducedArtifact(grant.id, grant.session_id, artifact.id);
      }
      if (artifact.bytes > MAX_IMAGE_BYTES)
        fail('OUTPUT_LIMIT', 'Browser screenshot exceeds 1 MiB. Reduce the browser viewport.');
      const image = await this.artifacts.read(host, artifact.id, 0, MAX_IMAGE_BYTES);
      return {
        ...artifact,
        frames: [
          {
            offset_ms: 0,
            actual_offset_ms: 0,
            mime_type: artifact.mime_type,
            sha256: artifact.hash,
            bytes: artifact.bytes,
            image_base64: image.content,
          },
        ],
      };
    };
  }
  async open(id: string) {
    await this.initialize();
    this.assertProjectListed(id);
    const existing = this.hosts.get(id);
    if (existing) return existing;
    const pending = this.opening.get(id);
    if (pending) return pending;
    const promise = this.openNew(id);
    this.opening.set(id, promise);
    try {
      return await promise;
    } finally {
      this.opening.delete(id);
    }
  }
  async openNew(id: string) {
    let cfg = this.config(id);
    if (cfg.command_slots === 2) {
      cfg = { ...cfg, command_slots: DEFAULT_PROJECT_COMMAND_SLOTS };
      this.db.prepare('UPDATE projects SET config_json=? WHERE id=?').run(JSON.stringify(cfg), id);
      this.cacheProjectConfig(id, cfg);
    }
    const host = await Host.open(cfg);
    this.boundGrantIds.set(host, new Set(host.config.grants.map((grant) => grant.id)));
    try {
      await host.checkouts.ensurePrimary();
      await host.listen();
      this.revokeUncertainSessions(host);
      await this.pruneRevokedGrants(host);
      this.bindResources(host);
      this.hosts.set(id, host);
      // Swarm crash recovery resolves this project's Host, so it runs only once it is registered.
      void this.swarmService.recoverProject(id).catch(() => {});
      this.closedPendingSummaryCache.delete(id);
      await this.refreshBridges(host);
      this.hosts.set(id, host);
      void this.swarmService.recoverProject(id).catch(() => {});
      return host;
    } catch (error) {
      await host.close();
      if (this.hosts.get(id) === host) this.hosts.delete(id);
      throw error;
    }
  }
  revokeUncertainSessions(host: Host) {
    const projectId = host.config.workspace.id;
    const lostGrants = [
      ...this.db
        .prepare("SELECT grant_id FROM agent_sessions WHERE project_id=? AND status='unknown'")
        .all(projectId)
        .map((row) => String(row.grant_id)),
      // Restart recovery observes old output only. It cannot revive a previous
      // Host's capability even when the detached Agent is still running.
      ...this.db
        .prepare(
          'SELECT s.grant_id FROM session_durable_turns d JOIN agent_sessions s ON s.id=d.session_id WHERE s.project_id=? AND d.detached_by_restart=1',
        )
        .all(projectId)
        .map((row) => String(row.grant_id)),
    ];
    // Scope retirement to grants still configured on this project's Host.
    const configuredGrants = JSON.stringify(host.config.grants.map((grant) => grant.id));
    const retiredTeamGrants = this.db
      .prepare(`SELECT j.grant_id FROM team_jobs j JOIN teams t ON t.id=j.team_id
        WHERE t.project_id=? AND j.grant_id IN (SELECT value FROM json_each(?))`)
      .all(projectId, configuredGrants)
      .map((row) => String(row.grant_id))
      .filter((id) => host.store.revocationReason(id) !== 'permission_changed');
    const nodeRevocations = this.db
      .prepare('SELECT grant_id FROM node_grant_revocations WHERE project_id=?')
      .all(projectId)
      .map((row) => String(row.grant_id));
    if (!lostGrants.length && !retiredTeamGrants.length && !nodeRevocations.length) return;
    host.store.transaction(() => {
      for (const grantId of lostGrants) host.store.revoke(grantId, 'session_lost');
      for (const grantId of retiredTeamGrants) host.store.revoke(grantId, 'permission_changed');
      for (const grantId of nodeRevocations) host.store.revoke(grantId);
    });
  }
  async refreshBridges(host: Host) {
    const address = host.server?.address();
    if (!address || typeof address === 'string' || !host.config.grants.length) return;
    const folder = path.join(host.config.state_dir, 'capabilities');
    const entries = await fs.readdir(folder).catch(() => null);
    if (!entries?.length) return;
    const files = new Set(entries);
    const endpoint = 'http://127.0.0.1:' + address.port;
    const targets = host.config.grants.filter(
      (grant) => files.has(grant.id + '.token') && !host.store.revoked(grant.id),
    );
    const concurrency = 16;
    for (let i = 0; i < targets.length; i += concurrency) {
      await Promise.all(
        targets.slice(i, i + concurrency).map((grant) => {
          const tokenFile = path.join(folder, grant.id + '.token');
          return fs.writeFile(
            path.join(folder, grant.id + '.bridge.json'),
            JSON.stringify({ endpoint, token_file: tokenFile }),
            { mode: 0o600 },
          );
        }),
      );
    }
  }
  diagnostics() {
    return {
      api_version: '1',
      platform: process.platform,
      node_version: process.version,
      catalogue_integrity: this.db.prepare('PRAGMA quick_check').get(),
      project_count: Number(this.db.prepare('SELECT COUNT(*) AS n FROM projects WHERE id NOT IN (SELECT project_id FROM project_removals)').get()?.n),
      open_projects: this.hosts.size,
      connected_nodes: this.nodes.live.size,
      active_sessions: this.sessions.live.size,
      active_agent_tests: this.agentTests.activeCount,
      active_node_onboardings: this.nodeOnboarding.activeCount,
      active_browsers: this.browsers.live.size,
      unresolved_projects: [] as string[],
      sensitive_content_included: false,
    };
  }
  private async dispatch(method: keyof typeof procedures, p: any, requestId?: string): Promise<unknown> {
    const group = method==='conversations.messages' ? 'messages' :
      method==='conversations.get' ? 'detail' :
      method==='conversations.list' || method==='projections.thread_shells' || method==='projections.unread_summary' ||
        method==='conversations.unread_counts' ? 'lists' : undefined;
    if (!group) {
    const result = await dispatchManagementProcedure(this, method, p, requestId);
    if (['task_browsers.open', 'task_browsers.open_file', 'task_browsers.configure', 'task_browsers.close'].includes(method)
        && p.target?.kind === 'conversation')
      this.sessions.conversationRuntimes.refreshToolCatalog(p.target.id);
    return result;
    }
    const begin=performance.now();
    try {
      // No await here. Count only synchronous work that occupied the Host
      // event loop, never the time another I/O operation was outstanding.
      return dispatchManagementProcedure(this,method,p,requestId);
    } finally { this.sessions.presentationTime[group]+=performance.now()-begin; }
  }
  capabilities() {
    return buildBackendCapabilities({ dashboardQuotas: !!this.dashboardQuotas });
  }
  validateExtension(definition: ExtensionDefinition) {
    if (definition.kind === 'mcp' && definition.node_id !== 'local')
      this.nodes.config(definition.node_id);
  }
  private skillInstallSession(installId: string, sessionId: string): string {
    const source = this.db.prepare('SELECT session_id FROM skill_installs WHERE id=?').get(installId);
    if (source?.session_id === sessionId) return sessionId;
    // Subsequent turns of this same chat can finish a device-login workflow.
    const sameChat = source?.session_id && this.db.prepare(`SELECT 1 FROM conversation_turns original
      JOIN conversation_turns current ON current.conversation_id=original.conversation_id
      WHERE original.id=? AND current.id=?`).get(String(source.session_id), sessionId);
    if (sameChat) return String(source!.session_id);
    fail('NOT_FOUND', 'This skill installation belongs to another conversation.');
  }
  validateExtensionBinding(binding: ExtensionBinding) {
    if (binding.scope.type === 'project') this.config(binding.scope.target_id);
    if (binding.scope.type === 'agent') this.agentProfiles.get(binding.scope.target_id);
    for (const extensionId of [...binding.allow, ...binding.deny])
      this.extensionRegistry.get(extensionId);
  }
  async revokeInvalidExtensions() {
    const ids = new Set([
      ...this.sessions.live.keys(),
      ...this.extensions.approvedSourceSessions(),
      ...this.extensions.retainedMcpSessions(),
    ]);
    for (const sessionId of ids) {
      const live = this.sessions.live.get(sessionId);
      const row = live
        ? null
        : this.db
            .prepare('SELECT project_id,grant_id FROM agent_sessions WHERE id=?')
            .get(sessionId);
      const host = live?.host ?? (row ? this.hosts.get(String(row.project_id)) : undefined);
      const grantId = live?.grant_id ?? (row ? String(row.grant_id) : undefined);
      if (!host || !grantId) continue;
      const snapshot = this.extensions.sessionSnapshot(sessionId);
      if (!snapshot) continue;
      try {
        this.extensionRegistry.validateSnapshot(snapshot);
      } catch (error) {
        await host.revokeGrant(grantId, 'permission_changed');
        this.extensions.event('session.extensions_revoked', {
          session_id: sessionId,
          error: publicError(error),
        });
        void this.browsers.releaseSession(sessionId);
        await this.extensions.closeSession(sessionId, true);
        if (this.sessions.live.has(sessionId)) await this.sessions.cancel(sessionId);
      }
    }
  }
  async refreshOwnerDshConfiguration(profileId: string) {
    try {
      return await refreshDshAgentConfiguration(this.agentProfiles, profileId,
        (profile) => {
          // Only coalesce overlapping reads of the exact same configuration.
          const key = hash(canonical([profile, this.agentProfiles.get(profileId).revision,
            profile.node_id === 'local' ? null : nodeRuntimeHash(this.nodes.config(profile.node_id))]));
          const current = this.dshReads.get(key);
          if (current) return current;
          const read = loadAgent({profile},this.nodes,undefined,{signal:this.shutdownAbort.signal});
          this.dshReads.set(key,read);
          const release = () => { this.dshReads.delete(key); };
          void read.then(release,release);
          return read;
        });
    } catch (error) {
      // Metadata loading never starts a turn; profile updates are transactionally rejected.
      markRequestRejected(error);
      throw error;
    }
  }

  async refreshOwnerConversationConfiguration(input: {
    conversation_id: string; id: string; idempotency_key: string; expected_revision: number;
  }) {
    // Replaying any recorded/unknown intent must go straight to its existing receipt.
    if (this.db.prepare('SELECT 1 FROM conversation_turns WHERE id=? OR (conversation_id=? AND key=?)')
      .get(input.id, input.conversation_id, input.idempotency_key)) return;
    const conversation = this.conversations.get(input.conversation_id);
    if (conversation.revision !== input.expected_revision || conversation.active_session_id ||
      conversation.deleted || conversation.archived || !conversation.agent_profile) return;
    const selected = this.agentProfiles.get(conversation.agent_profile_id);
    if (!this.agentProfiles.matchesExecutionRevision(selected, conversation.expected_profile_revision)) return;
    await this.refreshOwnerDshConfiguration(selected.id);
  }

  async validateAgentStorage(profile: AgentProfile) {
    for (const location of await this.agentStoragePaths(profile))
      for (const row of this.db.prepare('SELECT id FROM projects').all()) {
        const root = this.config(String(row.id)).workspace.root;
        if (inside(root, location) || inside(location, root))
          fail(
            'SCOPE_DENIED',
            'Native Agent configuration, credentials and session history must not overlap a registered project.',
          );
      }
  }
  async agentStoragePaths(profile: AgentProfile) {
    if (profile.node_id !== 'local') return [];
    const references: string[] = [];
    const native = profile.native_config;
    if (profile.dsh) references.push(profile.dsh.home);
    if (native?.kind === 'dsh') references.push((native.provider_file ?? native.home)!);
    if (profile.provider === 'codex')
      references.push(
        native?.kind === 'codex' && native.home
          ? native.home
          : path.join(executionHome().directory, '.codex'),
      );
    if (profile.provider === 'claude')
      references.push(
        native?.kind === 'claude'
          ? native.config_dir
          : path.join(executionHome().directory, '.claude'),
      );
    if (profile.provider === 'antigravity')
      references.push(native?.kind === 'antigravity' && native.gemini_dir
        ? native.gemini_dir : path.join(executionHome().directory, '.gemini'));
    if (profile.provider === 'minimax')
      references.push(minimaxDataDirectory(native?.kind === 'minimax' ? native : { kind: 'minimax' }, process.env));
    if (profile.provider === 'zcode')
      references.push(zcodeDataDirectory(native?.kind === 'zcode' ? native : { kind: 'zcode' }, process.env));
    if (profile.provider === 'grok')
      references.push(grokHomeDirectory(native?.kind === 'grok' ? native : { kind: 'grok' }, process.env));
    return Promise.all(references.map((location) => prospectiveDirectory(location)));
  }
  async dispatchProject(method: keyof typeof procedures, p: any, requestId?: string): Promise<unknown> {
    return dispatchProjectProcedure(this, method, p, requestId);
  }
  assertSessionGrantProject(projectId: string, grantId: string) {
    const host = this.requireOpen(projectId);
    const grant = host.config.grants.find((entry) => entry.id === grantId);
    if (!grant || grant.workspace_id !== projectId)
      fail('SCOPE_DENIED', 'The session grant does not belong to this project.');
  }
  approvalTeamContext(sessionId: string | null, projectId: string) {
    const empty = { team_id: null, job_id: null, member_id: null, task_id: null };
    if (!sessionId) return empty;
    const job = this.teamService.jobForSession(sessionId);
    if (!job) return empty;
    const team = this.teamStore.get(job.team_id);
    if (team.definition.project_id !== projectId) return empty;
    return {
      team_id: job.team_id,
      job_id: job.id,
      member_id: job.member_id,
      task_id: team.definition.task_id,
    };
  }
  async conversationMetadata(id:string,title:boolean,expectedSession?:string){
    const conversation=this.conversations.get(id);
    this.requireOpen(conversation.project_id);
    const completedCleanup=!!expectedSession&&conversation.active_session_id===expectedSession&&conversation.last_session_id===expectedSession&&this.sessions.get(expectedSession).status==='succeeded';
    const provider = conversation.agent_profile?.provider;
    if (provider !== 'claude' && !(title && (provider === 'codex' || provider === 'minimax' || provider === 'zcode' || provider === 'grok'))) return null;
    if(conversation.deleted||conversation.archived||conversation.active_session_id&&!completedCleanup||!conversation.last_session_id)return null;
    const sessionId=conversation.last_session_id;
    if(expectedSession&&sessionId!==expectedSession)return null;
    const session=this.sessions.get(sessionId),profile=this.agentProfiles.get(conversation.agent_profile_id);
    if(session.project_id!==conversation.project_id||!session.native_session_id||profile.archived_at||
       !session.agent_profile||session.agent_profile.profile_id!==profile.id||!this.agentProfiles.matchesExecutionRevision(profile,session.agent_profile.profile_revision))return null;
    const metadataSignal = AbortSignal.any([AbortSignal.timeout(5000),this.shutdownAbort.signal]);
    let metadata=await this.sessions.conversationRuntimes.readNativeMetadata(
      id,sessionId,session.native_session_id,title,metadataSignal,
    );
    if (!metadata?.title && title && provider === 'minimax' && profile.node_id === 'local') {
      const nativeConfig =
        profile.native_config && profile.native_config.kind === 'minimax'
          ? profile.native_config
          : undefined;
      const localTitle = await readMinimaxSessionTitle(
        session.native_session_id,
        nativeConfig,
        process.env,
        metadataSignal,
      );
      if (localTitle) {
        metadata = {
          source: 'minimax_session_store',
          native_session_id: session.native_session_id,
          title: localTitle,
        };
      }
    }
    if (!metadata?.title && title && provider === 'grok' && profile.node_id === 'local') {
      const nativeConfig =
        profile.native_config && profile.native_config.kind === 'grok'
          ? profile.native_config
          : undefined;
      const localTitle = await readGrokSessionTitle(
        session.native_session_id,
        undefined,
        nativeConfig,
        process.env,
        metadataSignal,
      );
      if (localTitle) {
        metadata = {
          source: 'grok_session_store',
          native_session_id: session.native_session_id,
          title: localTitle,
        };
      }
    }
    const current=this.conversations.get(id);
    return current.revision===conversation.revision&&this.agentProfiles.get(profile.id).revision===profile.revision&&(!current.active_session_id||completedCleanup&&current.active_session_id===sessionId&&this.sessions.get(sessionId).status==='succeeded')&&current.last_session_id===sessionId&&!current.deleted&&!current.archived?metadata:null;
  }
  userInputRecord(host: Host, projectId: string, operation: Operation, input?: unknown): UserInputRecord {
    const request = userInputRequestSchema.parse(input ?? host.store.operationRequest(operation.id));
    const session = this.db.prepare('SELECT id FROM agent_sessions WHERE project_id=? AND grant_id=?').get(projectId, operation.grant_id);
    const sessionId = session ? String(session.id) : host.config.grants.find(g => g.id === operation.grant_id)?.session_id ?? null;
    const conversation = sessionId ? this.db.prepare('SELECT conversation_id FROM conversation_turns WHERE id=?').get(sessionId) : null;
    const team = this.approvalTeamContext(sessionId, projectId);
    return {
      id:operation.id, project_id:projectId, session_id:sessionId,
      conversation_id:conversation ? String(conversation.conversation_id) : null,
      team_id:team.team_id, member_id:team.member_id, job_id:team.job_id,
      provider:request.provider, native_tool:request.native_tool, execution_node:request.execution_node,
      ...(request.source ? {source:request.source} : {}),
      status:operation.status === 'succeeded' ? 'answered' : ['accepted','running'].includes(operation.status) ? 'pending' : 'cancelled',
      ...(host.store.elicitationCompletion(operation.id) ? {elicitation_completion:host.store.elicitationCompletion(operation.id)} : {}),
      questions:request.questions,
      answers:operation.status === 'succeeded' ? (operation.result as {answers?:UserAnswer[]}).answers ?? null : null,
      ...(request.elicitation ? {elicitation:request.elicitation} : {}),
      ...(operation.status === 'succeeded' && request.elicitation ? {elicitation_response:(operation.result as {elicitation_response:ElicitationResponse}).elicitation_response} : {}),
      created_at:operation.created_at, updated_at:operation.updated_at,
    };
  }
  eventState(p: { source: string; project_id?: string; team_id?: string; session_id?: string }) {
    if (p.source === 'team') fail('NOT_FOUND', 'Fixed team events are no longer available.');
    const expected =
      p.source === 'project'
        ? 'project_id'
          : p.source === 'session'
            ? 'session_id'
            : null;
    for (const key of ['project_id', 'team_id', 'session_id'] as const)
      if ((key === expected) !== Boolean(p[key]))
        fail('INVALID_REQUEST', 'An event source requires exactly its matching identifier.');
    const target = expected ? p[expected as 'project_id' | 'team_id' | 'session_id']! : null;
    if (p.source === 'project')
      return {
        source: p.source,
        target,
        ...eventState(this.requireOpen(target!).store.db, 'events'),
      };
    if (p.source === 'session') {
      this.sessions.assertExists(target!);
      return { source: p.source, target, ...eventState(this.db, 'session_events', target!) };
    }
    return { source: p.source, target, ...eventState(this.db, 'management_events') };
  }
  close(): Promise<void> {
    return (this.closeTask ??= this.closeOwnedWork());
  }
  private async shutdownStage<T>(name: string, work: () => T | Promise<T>): Promise<T> {
    const notify = (phase: 'begin' | 'end') => {
      try {
        this.onShutdownStage?.(name, phase);
      } catch {
        /* diagnostics cannot interrupt cleanup */
      }
    };
    notify('begin');
    try {
      return await work();
    } finally {
      notify('end');
    }
  }
  private async closeOwnedWork() {
    this.closing = true;
    const compacted = this.stopCompaction();
    this.codexNetwork.close();
    this.catalogRefresh?.stop();
    this.accountRefresh?.stop();
    this.agentAccounts.stop();
    await this.updates.close();
    await this.initialize();
    const goalClosing = this.conversationGoals.close();
    // Cancel only this backend's IPC sockets. The supervisor owns the remote
    // operations and the desktop lease release still waits for its cleanup ACK.
    this.shutdownAbort.abort();
    for (const host of this.hosts.values()) host.interruptWaits();
    await Promise.allSettled([...this.durableReconciliations.values()]);
    await Promise.allSettled([...this.settledRetirements.values()]);
    await Promise.allSettled([...this.compactReconciliations.values()]);
    this.nodes.stopRecovery();
    this.conversations.stopPending();
    clearInterval(this.resourceTimer);
    clearInterval(this.goalTimer);
    clearInterval(this.usageLimitTimer);
    if (this.streamPruneTimer) clearTimeout(this.streamPruneTimer);
    await this.shutdownStage('resource_sampling', async () => {
      // The in-flight sampler may itself be waiting on telemetry; stop the
      // owned channel before joining it rather than waiting for its 8s timeout.
      await this.nodeTelemetry.close();
      await this.resourceSampling;
    });
    await this.shutdownStage('teams', () => this.teamService.close());
    await this.shutdownStage('swarms', () => this.swarmService.close());
    // Interrupt owned work before waiting for an approval RPC or HTTP call that
    // may itself be awaiting that work. Queued actions cannot start while closing.
    await this.shutdownStage('owned_work', () =>
      Promise.all([
        closeAgentModelCatalogs(this.nodes),
        this.agentDiscovery.close(),
        this.antigravityLogins.close(),
        this.dashboardQuotas?.close(),
        this.nodeOnboarding.close(),
        this.agentTests.close(),
        this.characterAnimations.close(),
        this.sessions.close(),
        this.terminals.closeAll(),
        this.terminalPreviews.close(),
        this.nativeMcpControls?.close(),
        goalClosing,
        this.extensions.close(),
        this.skillInstalls.close(),
      ]),
    );
    await this.conversations.interjections.close();
    await this.catalogRefresh?.settled();
    await this.accountRefresh?.settled();
    await this.agentAccounts.settled();
    await this.shutdownStage('mutation_queue', async () => {
      await Promise.all([this.queue,...this.sendLanes.values()]);
    });
    const surfaceResults = [
      ...(await Promise.allSettled([this.shutdownStage('services', () => this.services.close())])),
      ...(await Promise.allSettled([this.shutdownStage('browsers', () => this.browsers.closeAll())])),
      ...(await Promise.allSettled([this.shutdownStage('file_previews', () => this.taskBrowsers.closeFilePreviews())])),
    ];
    await this.shutdownStage('reads', () => Promise.allSettled([...this.reads]));
    await this.shutdownStage('nodes', () => this.nodes.close());
    const projectResults = await this.shutdownStage('projects', () => {
      // The application owns only the original bootstrap Host. Reopening that
      // project creates a new runtime owned here, just like any other project.
      // Each project is independent: an unconfirmed runtime stop in one must
      // not strand another project's server or the shared management store.
      return Promise.allSettled([...this.hosts.values()]
        .filter(host => host !== this.bootstrapHost).map(host => host.close()));
    });
    this.conversations.releaseChangeCache();
    this.teamConversations.releaseChangeCache();
    this.parsedProjectConfigCache.clear();
    this.closedPendingSummaryCache.clear();
    await Promise.allSettled([
      this.shutdownStage('history_search', () => this.historySearch?.close()),
    ]);
    const finalResults = await Promise.allSettled([
      this.shutdownStage('database', async () => { await compacted; this.db.close(); }),
    ]);
    const updateLock = this.updateServiceLock; this.updateServiceLock = undefined;
    finalResults.push(...await Promise.allSettled([Promise.resolve().then(() => updateLock?.close())]));
    const errors = [...surfaceResults, ...projectResults, ...finalResults]
      .flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, 'Backend shutdown incomplete: ' + errors.map(String).join('; '));
  }
  private emitMemoryUpdated(entry: MemoryEntryRecord): void {
    if (this.closing) return;
    const payload = {
      id: entry.id,
      scope_kind: entry.scope_kind,
      scope_id: entry.scope_id,
      slug: entry.slug,
      status: entry.status,
      current_rev: entry.current_rev,
    };
    try {
      this.db
        .prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
        .run('memory.updated', JSON.stringify(payload), new Date().toISOString());
    } catch {
      // Event stream notification is best-effort.
    }
    if (entry.scope_kind === 'project') {
      const host = this.hosts.get(entry.scope_id);
      if (host && !host.closed) {
        try {
          host.store.event('local-owner', null, 'memory.updated', payload);
        } catch {}
      }
      return;
    }
    for (const host of this.hosts.values()) {
      if (!host.closed) {
        try {
          host.store.event('local-owner', null, 'memory.updated', payload);
        } catch {}
      }
    }
  }
  private resolveSessionMemoryContext(grant: {
    session_id?: string | null;
    workspace_id: string;
    swarm?: { swarm_id: string; member_name: string; role: 'coordinator' | 'worker' } | null;
  }): {
    project_id: string;
    agent_profile_id: string | null;
    conversation_id: string | null;
    swarm_id: string | null;
    actor: string;
  } {
    let agentProfileId: string | null = null;
    let conversationId: string | null = null;
    const sessionId = grant.session_id ? String(grant.session_id) : null;
    if (sessionId) {
      try {
        const row = this.db
          .prepare(
            `SELECT json_extract(agent_profile_json, '$.profile_id') AS snapshot_profile_id,
                    json_extract(request_json, '$.agent_profile_id') AS req_profile_id
             FROM agent_sessions WHERE id=?`,
          )
          .get(sessionId) as
          | { snapshot_profile_id?: unknown; req_profile_id?: unknown }
          | undefined;
        const resolved = row?.snapshot_profile_id ?? row?.req_profile_id;
        if (typeof resolved === 'string' && resolved.length > 0) agentProfileId = resolved;
      } catch {
        // Best-effort lookup; fall back to null profile scope.
      }
      conversationId = this.sessions.conversationForSession?.(sessionId) ?? null;
    }
    const swarmId = grant.swarm?.swarm_id ?? null;
    const actor = grant.swarm?.member_name
      ? `swarm:${grant.swarm.member_name}`
      : sessionId
        ? `session:${sessionId}`
        : 'owner';
    return {
      project_id: grant.workspace_id,
      agent_profile_id: agentProfileId,
      conversation_id: conversationId,
      swarm_id: swarmId,
      actor,
    };
  }
}
