import type {ClaudeNativeMetadata} from '../../agent-host/src/claude-metadata.ts';
import type {AgentAccount} from '../../agent-host/src/agent-account-contracts.ts';
import type { HostConfig } from '../../contracts/src/index.ts';
import type { UserInputRecord } from '../../contracts/src/user-input.ts';
import type { ConversationMcpStatus, ConversationMcpReconnectResult,ConversationMcpReloadResult } from '../../contracts/src/native-mcp.ts';
import type {ConversationMcpOAuthResult} from '../../contracts/src/native-mcp-oauth.ts';
import type { NativeSubagents } from '../../coordinator/src/native-subagents.ts';
import type { agentControlCapabilities } from '../../agent-host/src/native-controls.ts';
import type { Operation } from '../../p0-host/src/store.ts';
import type { LocalControl } from '../../p0-host/src/control.ts';
import type { Sessions } from '../../coordinator/src/sessions.ts';
import type { ConversationInterjection } from '../../coordinator/src/conversation-interjections.ts';
import type { ConversationGoal } from '../../coordinator/src/conversation-goals.ts';
import type { ConversationCalls, ConversationCallRun, ConversationCallSeatSummary } from '../../coordinator/src/conversation-calls.ts';
import type { ConversationSideQuestions, ConversationSideQuestion } from '../../coordinator/src/conversation-side-questions.ts';
import type { ConversationFeedback, ConversationFeedbackSetResult } from '../../coordinator/src/conversation-feedback.ts';
import type {
  ConversationUsageLimitContinueState,
  UsageLimitAutoContinueState,
  UsageLimitFailureMeta,
  UsageLimitWindow,
} from '../../contracts/src/usage-limit.ts';
export type {
  ConversationUsageLimitContinueState,
  UsageLimitAutoContinueState,
  UsageLimitFailureMeta,
  UsageLimitWindow,
};
import type {
  Conversations,
  Conversation as StoredConversation,
  ConversationTurn,
} from '../../coordinator/src/conversations.ts';
export type Conversation = Omit<StoredConversation, 'native_fork_pending' | 'fork_parent_id' | 'fork_root_id'> & {
  archived: boolean;
  archived_at: string | null;
  native_fork_pending?: boolean;
  fork_parent_id?: string | null;
  fork_root_id?: string | null;
};
export type {
  CcCompactSection,
  ConversationAgentEndpointSummary,
  ConversationAgentHandoffMeta,
  ConversationHandoffSummary,
  ConversationPreparedHandoff,
  ConversationTurn,
  ConversationTurnSwarmMeta,
  PostCompactRecoveryInfo,
} from '../../coordinator/src/conversations.ts';
import type { TrashItem, TrashClearResult } from '../../coordinator/src/trash-contracts.ts';
import type { Tasks } from '../../coordinator/src/tasks.ts';
import type { TeamConversations } from '../../coordinator/src/team-conversations.ts';
import type { TeamPermissions } from '../../coordinator/src/team-permissions.ts';
import type { Artifacts } from '../../coordinator/src/artifacts.ts';
import type { Nodes } from '../../coordinator/src/nodes.ts';
import type { NodeTelemetry } from '../../coordinator/src/node-telemetry.ts';
import type { NodeOnboarding } from '../../coordinator/src/node-onboarding.ts';
import type { HostIdentities } from '../../coordinator/src/ssh-host-identity.ts';
import type {
  exportNodeShare,
  previewNodeShare,
  importNodeShare,
} from '../../coordinator/src/node-share.ts';
export type {
  SharedNode,
  SharedAgent,
  NodeSharePayload,
  NodeShareEncryptedEnvelope,
  NodeShareExportResult,
  NodeSharePreviewLocked,
  NodeSharePreviewUnlocked,
  NodeSharePreviewResult,
  NodeShareImportResult,
} from '../../coordinator/src/node-share.ts';
import type { Services } from '../../coordinator/src/services.ts';
import type { Browsers } from '../../coordinator/src/browsers.ts';
import type { TaskBrowsers } from '../../coordinator/src/task-browsers.ts';
import type { Terminals } from '../../coordinator/src/terminals.ts';
import type { Workspaces } from '../../coordinator/src/workspaces.ts';
import type { CheckoutLeases } from '../../coordinator/src/checkout-leases.ts';
import type { Backups } from '../../coordinator/src/backups.ts';
import type { Procedure } from '../../coordinator/src/contracts.ts';
import type { Backend } from '../../coordinator/src/backend.ts';
import type { Store } from '../../p0-host/src/store.ts';
import type { Files } from '../../p0-host/src/files.ts';
import type { discoverLocalAgents } from '../../coordinator/src/agent-discovery.ts';
import type { AgentDiscoveryJob } from '../../coordinator/src/agent-discovery-service.ts';
import type { readAgentModels, openAgentLogin } from '../../coordinator/src/agent-models.ts';
import type { loadAgent } from '../../coordinator/src/agent-loading.ts';
import type { selectLocalFile } from '../../coordinator/src/file-picker.ts';
import type { AgentConnectionTests } from '../../coordinator/src/agent-connection-tests.ts';
import type {
  gitBranches,
  gitDiff,
  gitDiscoverWorktrees,
  gitLog,
  gitStatus,
  gitSummary,
} from '../../p0-host/src/git.ts';
import type { ProjectGitSummary } from '../../coordinator/src/checkout-status-cache.ts';
import type { locateProjectFile, locateProjectFiles, ProjectDirectoryListing, ProjectFilePreview } from '../../coordinator/src/file-preview-read.ts';
import type { externalCapabilities, openProjectFileExternally } from '../../coordinator/src/file-open-external.ts';
import type { ConnectionServiceResults } from '../../connection-service/src/protocol.ts';
import type { CodexNetwork } from '../../coordinator/src/codex-network.ts';
import type { AgentProfiles } from '../../coordinator/src/agent-profiles.ts';
import type {
  previewAgentProfile,
  probeAgentProfile,
  diagnoseAgentProfile,
} from '../../coordinator/src/agent-runtime.ts';
import type { ExtensionRegistry } from '../../extensions/src/registry.ts';
import type { ManagedExtensions } from '../../coordinator/src/extensions.ts';
import type { SkillInstalls } from '../../coordinator/src/skill-installs.ts';
import type { TeamService } from '../../coordinator/src/team-service.ts';
import type { TeamStore } from '../../teams/src/store.ts';
import type { AppearanceStore } from '../../teams/src/appearance.ts';
import type { CharacterAssets } from '../../coordinator/src/character-assets.ts';
import type { AnimationCatalogue, AnimationMedia, AnimationImport, AnimationPack, AnimationBinding } from '../../teams/src/animation-contracts.ts';
import type { Verifications } from '../../coordinator/src/verifications.ts';
import type { SquadStore } from '../../squads/src/store.ts';
import type { FeedbackStore } from '../../squads/src/feedback.ts';
import type { SquadService } from '../../coordinator/src/squad-service.ts';
import type {
  SwarmMemberMessageResult,
  SwarmMemberSessionsResult,
} from '../../coordinator/src/swarm-service.ts';
import type {
  InspectSwarmMemberEvidenceResult,
  SwarmAbortLandingResult,
  SwarmBoardMessage,
  SwarmConfirmHeldLandingResult,
  SwarmDeliveryReceipt,
  SwarmLandExecuteResult,
  SwarmLandPlanResult,
  SwarmMemberRecord,
  SwarmPendingModelSwitch,
  SwarmProfileBadgeSummary,
  SwarmProvider,
  SwarmReadBoardResult,
  SwarmRecord,
  SwarmScheduleRecord,
  SwarmSnapshot,
  SwarmTimelineRun,
} from '../../swarm/src/index.ts';
import type {
  BackgroundTaskAction,
  BackgroundTaskCategory,
  BackgroundTaskItem,
  BackgroundTaskNavigation,
  BackgroundTaskStatus,
  BackgroundTaskStopResult,
  BackgroundTasksListResult,
} from '../../coordinator/src/background-tasks.ts';
export type {
  BackgroundTaskAction,
  BackgroundTaskCategory,
  BackgroundTaskItem,
  BackgroundTaskNavigation,
  BackgroundTaskStatus,
  BackgroundTaskStopResult,
  BackgroundTasksListResult,
};
import type {
  HistoryDocumentResult,
  HistorySearchHit,
  HistorySearchResult,
  HistorySourceKind,
} from '../../coordinator/src/history-search.ts';
import type {
  MemoryDeleteResult,
  MemoryEntryRecord,
  MemoryPromoteSwarmDecisionsResult,
  MemoryRevertResult,
  MemoryRevisionAction,
  MemoryRevisionRecord,
  MemoryScopeKind,
  MemorySourceKind,
  MemoryStatus,
  MemoryStatusChangeResult,
  MemoryUpsertResult,
} from '../../coordinator/src/memory-store.ts';
export type {
  SwarmProfileBadgeSummary,
  SwarmTimelineRun,
};
export type {
  HistoryDocumentResult,
  HistorySearchHit,
  HistorySearchResult,
  HistorySourceKind,
  MemoryDeleteResult,
  MemoryEntryRecord,
  MemoryPromoteSwarmDecisionsResult,
  MemoryRevertResult,
  MemoryRevisionAction,
  MemoryRevisionRecord,
  MemoryScopeKind,
  MemorySourceKind,
  MemoryStatus,
  MemoryStatusChangeResult,
  MemoryUpsertResult,
};
export type ProjectSummary = {
  id: string;
  name: string;
  /** Used for conversations started without choosing a folder; named "No folder". */
  no_folder?: boolean;
  root: string;
  node_id: string;
  open: boolean;
  created_at: string;
  sandbox_mode?: 'host_contained' | 'workspace_sandbox' | 'strict_offline' | null;
  allow_project_env_files?: boolean;
  git_summary?: ProjectGitSummary | null;
  active_worktree_count?: number;
};
export type Session = ReturnType<Sessions['get']>;
export type Task = ReturnType<Tasks['get']>;
export type Artifact = ReturnType<Artifacts['get']>;
export type Node = Awaited<ReturnType<Backend['nodeConnections']['list']>>[number];
export type WorkspaceSnapshot = ReturnType<LocalControl['snapshot']>;
export type Event = {
  sequence: number;
  kind: string;
  payload: unknown;
  created_at: string;
  operation_id?: string | null;
  grant_id?: string;
};
export type StreamEvent = ReturnType<Store['localEvents']>[number];
export type SessionEvent = ReturnType<Sessions['events']>[number];
type KnownResults = {
  'terminals.targets': Awaited<ReturnType<Terminals['targets']>>;
  'terminals.list': Awaited<ReturnType<Terminals['list']>>;
  'terminals.create': Awaited<ReturnType<Terminals['create']>>;
  'terminals.ensure': Awaited<ReturnType<Terminals['create']>>;
  'terminals.get': Awaited<ReturnType<Terminals['get']>>;
  'terminals.close': Awaited<ReturnType<Terminals['close']>>;
  'terminals.preview': Awaited<ReturnType<Backend['terminalPreviews']['open']>>;
  'dashboard.get': import('../../contracts/src/dashboard.ts').DashboardSnapshot;
  'dashboard.quota.consume_reset_credit': import('../../contracts/src/dashboard.ts').ResetCreditResponse,
  'dashboard.quota.refresh': import('../../contracts/src/dashboard.ts').DashboardSnapshot;
  'dashboard.profile_quota': import('../../contracts/src/dashboard.ts').DashboardSnapshot;
  'dashboard.events': ReturnType<Backend['dashboard']['events']>;
  'dashboard.capabilities': ReturnType<Backend['dashboard']['capabilities']>;
  'background_tasks.list': BackgroundTasksListResult;
  'background_tasks.stop': BackgroundTaskStopResult;
  'usage.summary': import('../../coordinator/src/usage.ts').UsageSummary;
  'teams.chat': import('../../teams/src/contracts.ts').TeamChatPage;
  'team_conversations.create': ReturnType<TeamConversations['get']>;
  'team_conversations.permissions': Awaited<ReturnType<TeamConversations['setPermissions']>>;
  'teams.permissions.update': Awaited<ReturnType<TeamPermissions['update']>>;
  'team_conversations.get': ReturnType<TeamConversations['get']>;
  'team_conversations.mark_read': { read_at: string };
  'team_conversations.changes_summary': ReturnType<TeamConversations['changesSummary']>;
  'team_conversations.changes_detail': ReturnType<TeamConversations['changesDetail']>;
  'team_conversations.from_run': ReturnType<TeamConversations['get']>;
  'team_conversations.archive': ReturnType<TeamConversations['get']>;
  'team_conversations.delete': ReturnType<TeamConversations['get']>;
  'team_conversations.restore': ReturnType<TeamConversations['get']>;
  'team_conversations.purge': ReturnType<TeamConversations['purge']>;
  'team_conversations.list': ReturnType<TeamConversations['list']>;
  'team_conversations.list_deleted': ReturnType<TeamConversations['listDeleted']>;
  'team_conversations.list_archived': ReturnType<TeamConversations['list']>;
  'team_conversations.update': ReturnType<TeamConversations['get']>;
  'team_conversations.send': Awaited<ReturnType<TeamConversations['send']>>;
  'squads.create': ReturnType<SquadStore['create']>;
  'squads.get': ReturnType<SquadStore['get']>;
  'squads.list': ReturnType<SquadStore['list']>;
  'squads.update': ReturnType<SquadStore['update']>;
  'squads.archive': ReturnType<SquadStore['archive']>;
  'squads.history': ReturnType<SquadStore['history']>;
  'squads.runs.create': ReturnType<SquadStore['createRun']>;
  'squads.runs.get': ReturnType<SquadService['getRun']>;
  'squads.runs.list': ReturnType<SquadService['getRun']>[];
  'squads.runs.start': ReturnType<SquadService['getRun']>;
  'squads.runs.detail': ReturnType<SquadService['getRunDetail']>;
  'squads.runs.resolve_team': ReturnType<SquadService['resolveTeam']>;
  'squads.runs.stop': Awaited<ReturnType<SquadService['stopRun']>>;
  'squads.runs.set_supervisor': Awaited<ReturnType<SquadService['setRunSupervisor']>>;
  'squads.runs.permissions': Awaited<ReturnType<SquadService['updateRunPermissions']>>;
  'squads.runs.contributions': ReturnType<SquadService['contributions']>;
  'squads.live.get': ReturnType<SquadService['liveSnapshot']>;
  'squads.taxonomy': ReturnType<FeedbackStore['taxonomy']>;
  'squads.feedback.record': Awaited<ReturnType<FeedbackStore['record']>>;
  'squads.feedback.revise': ReturnType<FeedbackStore['revise']>;
  'squads.feedback.withdraw': ReturnType<FeedbackStore['withdraw']>;
  'squads.feedback.get': ReturnType<FeedbackStore['get']>;
  'squads.feedback.history': ReturnType<FeedbackStore['history']>;
  'squads.feedback.list': ReturnType<FeedbackStore['list']>;
  'squads.attributes.get': ReturnType<FeedbackStore['attributes']>;
  'squads.allocation_context.get': ReturnType<FeedbackStore['context']>;
  'squads.preferences.get': ReturnType<FeedbackStore['preferencesGet']>;
  'squads.preferences.set': ReturnType<FeedbackStore['preferencesSet']>;
  'squads.conventions.list': ReturnType<FeedbackStore['conventionsList']>;
  'squads.conventions.save': ReturnType<FeedbackStore['conventionsSave']>;
  'squads.conventions.archive': ReturnType<FeedbackStore['conventionsArchive']>;
  'conversations.create': Conversation;
  'conversations.get': Conversation;
  'conversations.prepare': { status: 'requested' | 'stale' };
  'conversations.mark_read': { read_at: string };
  'conversations.changes_summary': ReturnType<Conversations['changesSummary']>;
  'conversations.changes_detail': ReturnType<Conversations['changesDetail']>;
  'conversations.unread_counts': Array<{ project_id: string; unread: number; attention: number }>;
  'conversations.interject': ConversationInterjection;
  'conversations.interjections': ConversationInterjection[];
  'conversations.interjection.get': ConversationInterjection;
  'conversations.interjection.cancel': ConversationInterjection;
  'conversations.interjection.resume': ConversationInterjection;
  'conversations.interjection.pause': ConversationInterjection;
  'conversations.interjection.edit': ConversationInterjection;
  'conversations.interjection.send_now': ConversationInterjection;
  'conversations.list': Conversation[];
  'conversations.list_deleted': Conversation[];
  'conversations.list_archived': Conversation[];
  'conversations.archive': Conversation;
  'trash.list': { items: TrashItem[]; next_cursor: string | null };
  'trash.count': { archived: number; deleted: number };
  'trash.clear': TrashClearResult;
  'conversations.update': Conversation;
  'conversations.delete': Conversation;
  'conversations.restore': Conversation;
  'conversations.purge': Awaited<ReturnType<Conversations['purge']>>;
  'conversations.fork': Conversation;
  'conversations.messages': ConversationTurn[];
  'conversations.send': Awaited<ReturnType<Conversations['send']>>;
  'conversations.calls.list': ReturnType<ConversationCalls['list']>;
  'conversations.calls.send': Awaited<ReturnType<ConversationCalls['send']>>;
  'conversations.calls.set_included': ConversationCallRun;
  'conversations.calls.cancel': ConversationCallRun;
  'conversations.calls.dismiss_seat': ConversationCallSeatSummary;
  'conversations.side_questions.list': ReturnType<ConversationSideQuestions['list']>;
  'conversations.side_questions.create': ConversationSideQuestion;
  'conversations.side_questions.send': Awaited<ReturnType<ConversationSideQuestions['send']>>;
  'conversations.side_questions.cancel': ConversationSideQuestion;
  'conversations.side_questions.delete': Awaited<ReturnType<ConversationSideQuestions['delete']>>;
  'conversations.feedback.list': ReturnType<ConversationFeedback['list']>;
  'conversations.feedback.set': ConversationFeedbackSetResult;
  'conversations.usage_limit_continue.get': ConversationUsageLimitContinueState | null;
  'conversations.usage_limit_continue.cancel': ConversationUsageLimitContinueState | null;
  'conversations.usage_limit_continue.resume_now': Awaited<ReturnType<Conversations['send']>>;
  'conversations.compact': Awaited<ReturnType<Conversations['compact']>>;
  'conversations.prepare_handoff': Awaited<ReturnType<Conversations['prepareHandoff']>>;
  'conversations.switch_agent': Awaited<ReturnType<Conversations['switchAgent']>>;
  'conversations.goal.get': ConversationGoal | null;
  'conversations.goal.set': ConversationGoal;
  'conversations.goal.update': ConversationGoal;
  'conversations.edit_preview': ReturnType<Conversations['editPreview']>;
  'conversations.branches': ReturnType<Conversations['branches']>;
  'conversations.branch.select': Awaited<ReturnType<Conversations['selectBranch']>>;
  'conversations.rewind_preview': ReturnType<Conversations['rewindPreview']>;
  'conversations.rewind': Awaited<ReturnType<Conversations['rewind']>>;
  'conversations.resend': Awaited<ReturnType<Conversations['resend']>>;
  'conversations.cancel': Conversation;
  'nodes.ensure': Node;
  'nodes.pool.get': ReturnType<Nodes['poolStatus']>;
  'nodes.pool.configure': ReturnType<Nodes['poolStatus']>;
  'nodes.pool.clear_legacy_limits': ReturnType<Nodes['clearLegacyPoolLimits']>;
  'scheduler.status': ReturnType<Sessions['scheduler']['status']>;
  'scheduler.configure': ReturnType<Sessions['scheduler']['status']>;
  'scheduler.limit.set': ReturnType<Sessions['scheduler']['setLimit']>;
  'characters.import': ReturnType<CharacterAssets['import']>;
  'characters.get': ReturnType<CharacterAssets['get']>;
  'characters.list': ReturnType<CharacterAssets['list']>;
  'characters.archive': ReturnType<CharacterAssets['archive']>;
  'character_animations.catalogue': AnimationCatalogue;
  'character_media.import': AnimationImport;
  'character_media.import_status': AnimationImport;
  'character_media.import_cancel': AnimationImport;
  'character_media.archive': AnimationMedia;
  'character_packs.save': AnimationPack;
  'character_packs.get': AnimationPack;
  'character_packs.history': AnimationPack[];
  'character_packs.archive': AnimationPack;
  'character_bindings.set': AnimationBinding;
  'character_bindings.resolve': { binding: AnimationBinding | null; pack: AnimationPack | null };
  'verifications.run': Awaited<ReturnType<Verifications['run']>>;
  'verifications.get': Awaited<ReturnType<Verifications['get']>>;
  'verifications.list': Awaited<ReturnType<Verifications['list']>>;
  'appearances.get': ReturnType<AppearanceStore['get']>;
  'appearances.list': ReturnType<AppearanceStore['list']>;
  'appearances.set': ReturnType<AppearanceStore['set']>;
  'appearances.history': ReturnType<AppearanceStore['history']>;
  'teams.create': ReturnType<TeamStore['create']>;
  'teams.update': ReturnType<TeamStore['update']>;
  'teams.get': ReturnType<TeamService['get']>;
  'teams.list': Array<ReturnType<TeamService['get']>>;
  'teams.presence': ReturnType<TeamService['presence']>;
  'teams.start': ReturnType<TeamStore['start']>;
  'teams.pause': ReturnType<TeamStore['pause']>;
  'teams.stop': ReturnType<TeamStore['stopReply']>;
  'teams.resume': ReturnType<TeamStore['resume']>;
  'teams.cancel': ReturnType<TeamStore['cancel']>;
  'teams.set_supervisor': ReturnType<TeamStore['setSupervisor']>;
  'teams.enqueue': ReturnType<TeamStore['enqueue']>;
  'teams.send': ReturnType<TeamStore['enqueue']>;
  'teams.jobs': ReturnType<TeamStore['jobs']>;
  'teams.get_job': ReturnType<TeamStore['getJob']>;
  'teams.cancel_job': ReturnType<TeamStore['cancelJob']>;
  'teams.messages': ReturnType<TeamStore['messages']>;
  'teams.post_message': ReturnType<TeamStore['postMessage']>;
  'teams.interject': ReturnType<TeamStore['interject']>;
  'teams.interjections': ReturnType<TeamStore['interjections']>;
  'teams.report': ReturnType<TeamStore['report']>;
  'teams.reports': ReturnType<TeamStore['reports']>;
  'teams.request_review': ReturnType<TeamStore['requestReview']>;
  'teams.review': ReturnType<TeamStore['review']>;
  'teams.reconcile_job': ReturnType<TeamStore['reconcileJob']>;
  'teams.events': ReturnType<TeamStore['events']>;
  'teams.history': ReturnType<TeamStore['history']>;
  'teams.reviews': ReturnType<TeamStore['reviews']>;
  'events.state': ReturnType<Backend['eventState']>;
  'agent_profiles.create': ReturnType<AgentProfiles['create']>;
  'agent_profiles.list': ReturnType<AgentProfiles['list']>;
  'agent_profiles.discover': Awaited<ReturnType<typeof discoverLocalAgents>>;
  'agent_profiles.discovery.start': AgentDiscoveryJob;
  'agent_profiles.discovery.get': AgentDiscoveryJob;
  'agent_profiles.discovery.cancel': AgentDiscoveryJob;
  'agent_profiles.models': Awaited<ReturnType<typeof readAgentModels>>;
  'agent_profiles.antigravity_login': Awaited<ReturnType<typeof openAgentLogin>>;
  'agent_profiles.antigravity_login.start': import('../../agent-host/src/antigravity-login.ts').AntigravityLoginSessionView;
  'agent_profiles.antigravity_login.status': import('../../agent-host/src/antigravity-login.ts').AntigravityLoginSessionView | null;
  'agent_profiles.antigravity_login.submit': import('../../agent-host/src/antigravity-login.ts').AntigravityLoginSessionView;
  'agent_profiles.antigravity_login.cancel': import('../../agent-host/src/antigravity-login.ts').AntigravityLoginSessionView | null;
  'agent_profiles.load': Awaited<ReturnType<typeof loadAgent>>;
  'system.select_file': Awaited<ReturnType<typeof selectLocalFile>>;
  'agent_profiles.test.start': Awaited<ReturnType<AgentConnectionTests['start']>>;
  'agent_profiles.test.get': ReturnType<AgentConnectionTests['get']>;
  'agent_profiles.test.cancel': ReturnType<AgentConnectionTests['cancel']>;
  'agent_profiles.get': ReturnType<AgentProfiles['get']>;
  'agent_profiles.codex_network.get': ReturnType<CodexNetwork['get']>;
  'agent_profiles.codex_network.set': ReturnType<CodexNetwork['set']>;
  'agent_profiles.codex_network.check': Awaited<ReturnType<CodexNetwork['check']>>;
  'agent_profiles.controls': ReturnType<typeof agentControlCapabilities>;
  'agent_profiles.permission_default.set': { agent_profile_id: string; permission_id: string | null };
  'agent_profiles.update': ReturnType<AgentProfiles['update']>;
  'agent_profiles.archive': ReturnType<AgentProfiles['archive']>;
  'agent_profiles.delete': ReturnType<AgentProfiles['delete']>;
  'agent_profiles.history': ReturnType<AgentProfiles['history']>;
  'agent_profiles.preview': ReturnType<typeof previewAgentProfile>;
  'agent_profiles.probe': Awaited<ReturnType<typeof probeAgentProfile>> & { stale: boolean };
  'agent_profiles.diagnose': Awaited<ReturnType<typeof diagnoseAgentProfile>> & { stale: boolean };
  'agent_profiles.account': AgentAccount;
  'extensions.create': ReturnType<ExtensionRegistry['create']>;
  'skills.install': ReturnType<SkillInstalls['install']>;
  'skills.install_status': ReturnType<SkillInstalls['status']>;
  'skills.install_cancel': ReturnType<SkillInstalls['cancel']>;
  'skills.open_login': Awaited<ReturnType<SkillInstalls['openLogin']>>;
  'skills.installs': ReturnType<SkillInstalls['list']>;
  'extensions.get': ReturnType<ExtensionRegistry['get']>;
  'extensions.list': ReturnType<ExtensionRegistry['list']>;
  'extensions.update': ReturnType<ExtensionRegistry['update']>;
  'extensions.archive': ReturnType<ExtensionRegistry['archive']>;
  'extensions.history': ReturnType<ExtensionRegistry['history']>;
  'extensions.preview': ReturnType<ManagedExtensions['preview']>;
  'extensions.probe': Awaited<ReturnType<ManagedExtensions['probe']>>;
  'extensions.probe_draft': Awaited<ReturnType<ManagedExtensions['probeDraft']>>;
  'extensions.probe_all': Awaited<ReturnType<ManagedExtensions['probeAll']>>;
  'extensions.probe_cache': ReturnType<ManagedExtensions['probeCache']>;
  'extensions.discover_local': Awaited<ReturnType<ManagedExtensions['discoverLocal']>>;
  'extensions.parse_mcp_json': Awaited<ReturnType<ManagedExtensions['parseMcpJson']>>;
  'extensions.import_local': Awaited<ReturnType<ManagedExtensions['importLocal']>>;
  'extensions.set_providers': ReturnType<ExtensionRegistry['setExtensionProviders']>;
  'extension_bindings.create': ReturnType<ExtensionRegistry['createBinding']>;
  'extension_bindings.get': ReturnType<ExtensionRegistry['getBinding']>;
  'extension_bindings.list': ReturnType<ExtensionRegistry['listBindings']>;
  'extension_bindings.update': ReturnType<ExtensionRegistry['updateBinding']>;
  'extension_bindings.archive': ReturnType<ExtensionRegistry['archiveBinding']>;
  'extension_bindings.history': ReturnType<ExtensionRegistry['bindingHistory']>;
  'pending.summary': Awaited<ReturnType<Backend['pendingSummary']>>;
  'questions.list': UserInputRecord[];
  'questions.answer': UserInputRecord;
  'questions.respond': UserInputRecord;
  'questions.cancel': UserInputRecord;
  'conversations.metadata':ClaudeNativeMetadata|null,
  'conversations.mcp.status': ConversationMcpStatus;
  'conversations.mcp.reconnect': ConversationMcpReconnectResult;
  'conversations.mcp.reconnect.get': ConversationMcpReconnectResult;
  'conversations.mcp.oauth.login': ConversationMcpOAuthResult;
  'conversations.mcp.oauth.get': ConversationMcpOAuthResult;
  'conversations.mcp.reload':ConversationMcpReloadResult;
  'conversations.mcp.reload.get':ConversationMcpReloadResult;
  'subagents.list': ReturnType<NativeSubagents['list']>;
  'subagents.get': ReturnType<NativeSubagents['get']>;
  'subagents.stop': Awaited<ReturnType<NativeSubagents['stop']>>;
  'operations.lookup': {
    found: boolean;
    operation: Operation | null;
    automatic_replay: false;
    reconciliation: ReturnType<Store['reconciliation']>;
  };
  'system.capabilities': ReturnType<Backend['capabilities']>;
  'system.preferences.get': {
    locale: 'zh-CN' | 'zh-TW' | 'en';
    notify_mode: 'never' | 'background' | 'always';
    notify_approvals: boolean;
    memory_enabled: boolean;
    usage_limit_auto_continue: boolean;
    interleaved_progress_commentary: boolean;
    swarm_auto_bootstrap: 'on_user_request' | 'always' | 'manual_only';
    word_wrap?: import('../../coordinator/src/preferences.ts').WordWrapPreferences;
    last_route: { project_id: string; view: 'sessions' | 'team' | 'squad-run'; item: string | null } | null;
    reply_font_style: 'serif' | 'sans';
    local_font_family: string | null;
    ui_font_family: string | null;
    mono_font_family: string | null;
  };
  'system.preferences.set': {
    locale: 'zh-CN' | 'zh-TW' | 'en';
    notify_mode: 'never' | 'background' | 'always';
    notify_approvals: boolean;
    memory_enabled: boolean;
    usage_limit_auto_continue: boolean;
    interleaved_progress_commentary: boolean;
    swarm_auto_bootstrap: 'on_user_request' | 'always' | 'manual_only';
    word_wrap?: import('../../coordinator/src/preferences.ts').WordWrapPreferences;
    last_route: { project_id: string; view: 'sessions' | 'team' | 'squad-run'; item: string | null } | null;
    reply_font_style: 'serif' | 'sans';
    local_font_family: string | null;
    ui_font_family: string | null;
    mono_font_family: string | null;
  };
  'system.minimax_plan_quota.get': import('../../agent-host/src/quota-minimax.ts').MiniMaxPlanStatus;
  'system.minimax_plan_quota.set': import('../../agent-host/src/quota-minimax.ts').MiniMaxPlanStatus;
  'system.fonts.list': {
    fonts: string[];
    source: 'macos' | 'windows' | 'linux' | 'unavailable';
    cached: boolean;
  };
  'system.diagnostics': ReturnType<Backend['diagnostics']>;
  'projects.get': ProjectSummary;
  'projects.update_settings': ProjectSummary;
  'projects.rules': Awaited<ReturnType<Files['rules']>>;
  'tools.invoke': { execution_node_id: string; workspace_id: string; data: unknown };
  'approvals.browser_upload_grants.list': { grants: import('../../p0-host/src/host.ts').BrowserUploadSessionGrant[] };
  'approvals.browser_upload_grants.clear': { cleared: number };
  'approvals.list': Array<
    ReturnType<LocalControl['approvals']>[number] & { agent_node_id: string | null } & ReturnType<
        Backend['approvalTeamContext']
      >
  >;
  'approvals.get': ReturnType<LocalControl['approval']> &
    ReturnType<Backend['approvalTeamContext']>;
  'approvals.revalidate': ReturnType<LocalControl['approval']> & ReturnType<Backend['approvalTeamContext']>;
  'approvals.decide': { execution_node_id: string; workspace_id: string; data: Operation };
  'nodes.remove': { removed: boolean; remote_files_deleted: boolean };
  'operations.get': Operation & { reconciliation: ReturnType<Store['reconciliation']> };
  'operations.page': {
    operations: ReturnType<LocalControl['summary']>[];
    next_cursor: number | null;
  };
  'services.list': ReturnType<Services['list']>;
  'services.register': ReturnType<Services['register']>;
  'services.start': Operation;
  'services.stop': Awaited<ReturnType<Services['stop']>>;
  'services.health': Awaited<ReturnType<Services['health']>>;
  'workspaces.list': ReturnType<Workspaces['list']>;
  'workspaces.create': Awaited<ReturnType<Workspaces['create']>>;
  'workspaces.authorize_repo': Awaited<ReturnType<Workspaces['authorizeRepo']>>;
  'workspaces.adopt': Awaited<ReturnType<Workspaces['adoptExternal']>>;
  'workspaces.rebind': Awaited<ReturnType<Workspaces['rebind']>>;
  'workspaces.remove': Awaited<ReturnType<Workspaces['remove']>>;
  'workspaces.policy.get': ReturnType<Workspaces['policyGet']>;
  'workspaces.policy.set': ReturnType<Workspaces['policySet']>;
  'workspaces.leases.list': ReturnType<CheckoutLeases['list']>;
  'workspaces.leases.reconcile': ReturnType<CheckoutLeases['forceReleaseByOwnerReconcile']>;
  'workspaces.changes': Awaited<ReturnType<Workspaces['changes']>>;
  'workspaces.compare': Awaited<ReturnType<Workspaces['compare']>>;
  'workspaces.integrate':
    { execution_node_id: string; workspace_id: string; data: Operation } | { unchanged: true };
  'workspaces.commit': Awaited<ReturnType<Workspaces['commit']>>;
  'workspaces.merge': Awaited<ReturnType<Workspaces['merge']>>;
  'task_browsers.list': ReturnType<TaskBrowsers['list']>;
  'task_browsers.configure': ReturnType<TaskBrowsers['configure']>;
  'task_browsers.web_ai_recipes.list': ReturnType<TaskBrowsers['listWebAiRecipes']>;
  'task_browsers.web_ai_recipes.upsert': ReturnType<TaskBrowsers['upsertWebAiRecipe']>;
  'task_browsers.web_ai_profile.status': ReturnType<TaskBrowsers['webAiProfileStatus']>;
  'task_browsers.web_ai_profile.reset': Awaited<ReturnType<TaskBrowsers['resetWebAiProfile']>>;
  'task_browsers.confirm_send': ReturnType<TaskBrowsers['confirmSend']>;
  'task_browsers.prepare_native': Awaited<ReturnType<TaskBrowsers['prepareNative']>>;
  'task_browsers.open': Awaited<ReturnType<TaskBrowsers['open']>>;
  'task_browsers.open_file': Awaited<ReturnType<TaskBrowsers['openFile']>>;
  'task_browsers.prewarm': Awaited<ReturnType<TaskBrowsers['prewarm']>>;
  'task_browsers.close': Awaited<ReturnType<TaskBrowsers['close']>>;
  'task_browsers.state': ReturnType<Browsers['liveState']>;
  'task_browsers.sync_viewport': ReturnType<Browsers['liveState']>;
  'task_browsers.attach_files': ReturnType<Browsers['liveState']>;
  'task_browsers.viewport': ReturnType<Browsers['liveState']>;
  'task_browsers.control': ReturnType<Browsers['liveState']>;
  'task_browsers.input': ReturnType<Browsers['liveState']>;
  'task_browsers.stop': Awaited<ReturnType<Browsers['stopNavigation']>>;
  'task_browsers.pick': Awaited<ReturnType<Browsers['pickElement']>>;
  'browsers.list': ReturnType<Browsers['list']>;
  'browsers.create': Awaited<ReturnType<Browsers['create']>>;
  'browsers.snapshot': Awaited<ReturnType<Browsers['snapshot']>>;
  'browsers.action': { execution_node_id: string; workspace_id: string; data: Operation };
  'browsers.navigate': { execution_node_id: string; workspace_id: string; data: Operation };
  'browsers.screenshot': Awaited<ReturnType<Browsers['screenshot']>>;
  'browsers.events': ReturnType<Browsers['events']>;
  'browsers.close': { closed: boolean };
  'backups.list': ReturnType<Backups['list']>;
  'backups.create': Awaited<ReturnType<Backups['create']>>;
  'backups.restore': Awaited<ReturnType<Backups['restore']>>;
  'projects.list': ProjectSummary[];
  'projects.register': { id: string; root: string; open: boolean };
  'projects.ensure_scratch': { id: string; root: string; open: boolean };
  'projects.inspect': WorkspaceSnapshot;
  'projects.open': WorkspaceSnapshot;
  'commands.list': HostConfig['command_profiles'];
  'commands.register': HostConfig['command_profiles'][number];
  'grants.list': WorkspaceSnapshot['grants'];
  'grants.get': ReturnType<LocalControl['grantDiagnostic']>;
  'grants.issue': {
    id: string;
    session_id: string;
    checkout_id?: string;
    expires_at: string;
    bridge_config_file: string;
    approval_tools: string[];
  };
  'grants.revoke': { revoked: boolean };
  'operations.list': ReturnType<LocalControl['summary']>[];
  'operations.inspect': Awaited<ReturnType<LocalControl['inspect']>>;
  'operations.reconcile': Awaited<ReturnType<LocalControl['reconcile']>>;
  'events.list': { events: Event[] };
  'system.events': Event[];
  'nodes.list': Node[];
  'nodes.onboarding.host_key': Awaited<ReturnType<HostIdentities['inspect']>>;
  'nodes.onboarding.start': ReturnType<NodeOnboarding['start']>;
  'nodes.onboarding.get': ReturnType<NodeOnboarding['get']>;
  'nodes.onboarding.select_user':ReturnType<NodeOnboarding['selectUser']>;
  'nodes.onboarding.prepare': ReturnType<NodeOnboarding['prepare']>;
  'nodes.onboarding.finish': Awaited<ReturnType<NodeOnboarding['finish']>>;
  'nodes.onboarding.cancel': ReturnType<NodeOnboarding['cancel']>;
  'nodes.telemetry.get': Awaited<ReturnType<NodeTelemetry['get']>>;
  'nodes.telemetry.history': ReturnType<NodeTelemetry['history']>;
  'nodes.register': Node;
  'nodes.update': Node;
  'nodes.history': ReturnType<Nodes['history']>;
  'nodes.connect': Node & {
    credential_save?: Awaited<ReturnType<Nodes['connect']>>['credential_save'];
  };
  'nodes.credentials.status': Awaited<ReturnType<Nodes['credentialStatus']>>;
  'nodes.credentials.forget': Awaited<ReturnType<Nodes['forgetCredentials']>>;
  'nodes.disconnect': { disconnected: boolean };
  'nodes.share.export': Awaited<ReturnType<typeof exportNodeShare>>;
  'nodes.share.preview': Awaited<ReturnType<typeof previewNodeShare>>;
  'nodes.share.import': Awaited<ReturnType<typeof importNodeShare>>;
  'sessions.create': Session;
  'sessions.get': Session & { first_response_at?: string };
  'sessions.options.set': Session;
  'teams.member_options.get': {
    revision: number;
    options: import('../../agent-host/src/inference-options.ts').InferenceOptions;
  };
  'teams.member_options.set': {
    revision: number;
    options: import('../../agent-host/src/inference-options.ts').InferenceOptions;
  };
  'sessions.list': Session[];
  'sessions.cancel': Session;
  'sessions.events': ReturnType<Sessions['events']>;
  'tasks.get': Task;
  'tasks.create': Task;
  'tasks.list': Task[];
  'tasks.link_session': Task;
  'tasks.handoff': Task;
  'tasks.review': Task;
  'artifacts.register': Artifact;
  'artifacts.import_image': Awaited<ReturnType<Artifacts['importImage']>>;
  'artifacts.import_file': Awaited<ReturnType<Artifacts['importFile']>>;
  'artifacts.list': Artifact[];
  'artifacts.read': Awaited<ReturnType<Artifacts['read']>>;
  'git.status': Awaited<ReturnType<typeof gitStatus>> & { checkout_id?: string };
  'git.diff': Awaited<ReturnType<typeof gitDiff>> & { checkout_id?: string };
  'git.summary': Omit<Awaited<ReturnType<typeof gitSummary>>, 'execution_node'> & {
    checkout_id: string;
    stale: boolean;
    cached: boolean;
    execution_node: string;
  };
  'git.worktrees': Omit<Awaited<ReturnType<typeof gitDiscoverWorktrees>>, 'worktrees' | 'execution_node'> & {
    worktrees: Array<
      Awaited<ReturnType<typeof gitDiscoverWorktrees>>['worktrees'][number] & {
        ownership: 'primary' | 'managed' | 'external';
        managed_workspace_id: string | null;
        managed_status: string | null;
      }
    >;
    execution_node: string;
  };
  'git.branches': Omit<Awaited<ReturnType<typeof gitBranches>>, 'execution_node'> & {
    checkout_id: string;
    execution_node: string;
  };
  'git.log': Omit<Awaited<ReturnType<typeof gitLog>>, 'execution_node'> & {
    checkout_id: string;
    execution_node: string;
  };
  'git.commit': Awaited<ReturnType<Workspaces['commitPaths']>>;
  'files.preview': ProjectFilePreview & { root?: string; execution_node: string };
  'files.write': {
    operation_id: string;
    path: string;
    before_sha256: string | null;
    sha256: string;
    bytes: number;
    additions: number;
    deletions: number;
    diff: string;
    checkout_id: string;
    execution_node: string;
  };
  'files.list': ProjectDirectoryListing & { execution_node: string };
  'files.locate': Awaited<ReturnType<typeof locateProjectFile>>;
  'files.locate_batch': Awaited<ReturnType<typeof locateProjectFiles>>;
  'files.external_capabilities': Awaited<ReturnType<typeof externalCapabilities>>;
  'files.open_external': Awaited<ReturnType<typeof openProjectFileExternally>>;
  'swarm.start': SwarmSnapshot;
  'swarm.send': SwarmSnapshot;
  'swarm.snapshot': SwarmSnapshot;
  'swarm.list': { swarms: SwarmRecord[] };
  'swarm.pause': SwarmSnapshot;
  'swarm.resume': SwarmSnapshot;
  'swarm.refill_budget': SwarmSnapshot;
  'swarm.set_budget_mode': SwarmSnapshot;
  'swarm.schedule.create': {
    schedule: SwarmScheduleRecord;
    snapshot: SwarmSnapshot;
  };
  'swarm.schedule.pause': {
    schedule: SwarmScheduleRecord;
    snapshot: SwarmSnapshot;
  };
  'swarm.schedule.resume': {
    schedule: SwarmScheduleRecord;
    snapshot: SwarmSnapshot;
  };
  'swarm.schedule.cancel': {
    schedule: SwarmScheduleRecord;
    snapshot: SwarmSnapshot;
  };
  'swarm.reconcile_unknown': SwarmSnapshot;
  'swarm.landing_confirm': SwarmConfirmHeldLandingResult & { snapshot: SwarmSnapshot };
  'swarm.landing_abort': SwarmAbortLandingResult & { snapshot: SwarmSnapshot };
  'swarm.shutdown': SwarmSnapshot;
  'swarm.member_cancel': {
    target_name: string;
    cancelled_active_session: boolean;
    reason: string;
    snapshot: SwarmSnapshot;
  };
  'swarm.member_retry': {
    target_name: string;
    queued: boolean;
    reason: string | null;
    snapshot: SwarmSnapshot;
  };
  'swarm.member_sessions': SwarmMemberSessionsResult;
  'swarm.member_message': SwarmMemberMessageResult;
  'swarm.member_kill': {
    replayed: boolean;
    target_name: string;
    orphaned_children: string[];
    worktree_cleanup: {
      removed: boolean;
      preserved: boolean;
      warning: string | null;
    } | null;
    snapshot: SwarmSnapshot;
  };
  'swarm.member_switch_model': {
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
    snapshot: SwarmSnapshot;
  };
  'swarm.member_switch_profile': {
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
    snapshot: SwarmSnapshot;
  };
  'swarm.land_plan': SwarmLandPlanResult;
  'swarm.land_execute': SwarmLandExecuteResult & { snapshot: SwarmSnapshot };
  'swarm.board_read': SwarmReadBoardResult;
  'swarm.inspect_evidence': InspectSwarmMemberEvidenceResult;
  'history.search': HistorySearchResult;
  'history.get': HistoryDocumentResult;
  'memory.list': MemoryEntryRecord[];
  'memory.get': MemoryEntryRecord | null;
  'memory.revisions': MemoryRevisionRecord[];
  'memory.upsert': MemoryUpsertResult;
  'memory.archive': MemoryStatusChangeResult;
  'memory.restore': MemoryStatusChangeResult;
  'memory.revert': MemoryRevertResult;
  'memory.delete': MemoryDeleteResult;
  'memory.promote_swarm_decisions': MemoryPromoteSwarmDecisionsResult;
};
export type RpcData<M extends Procedure> = M extends keyof (KnownResults & ConnectionServiceResults)
  ? (KnownResults & ConnectionServiceResults)[M]
  : never;
