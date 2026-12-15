import { codexTransportNotice } from '../lib-codex-transport.ts';
import { markSendClick, observeSendTiming, sendTiming } from '../lib-send-timing.ts';
import { useSelectedConversationPreparation } from '../lib-conversation-preparation.ts';
import { t as tr, useLocale as useChatLocale } from '../lib-i18n.ts';
import { CHAT_SCROLL_BOTTOM_EPSILON, resolveChatScroll, resolveChatWheel } from '../lib-chat-scroll.ts';
import { ContextContinuation } from '../ui-context-continuation.tsx';
import { configurationRejectionTitle, contextContinuationState, conversationContextError, isEmptyPrelaunchConfigurationRejection, requiresNewContextForError } from '../lib-context-continuation.ts';
import { ConversationChangesCard } from '../ui-changes-card.tsx';
import { UserQuestionEntries, useUserQuestions } from '../ui-user-questions.tsx';
import { ExternalWriteApprovalEntries, useExternalWriteApprovals } from '../ui-external-approvals.tsx';
import { NativeSubagentLayout } from '../ui-native-subagents.tsx';
import {
  ConversationInterjections,
  findLastEditableInterjection,
  type QueuedActionOutcome,
  type QueuedEditInput,
} from '../ui-conversation-interjections.tsx';
import { replyTimelineParts, mergeInterjectionReceipts, renderedCallBatchIds, renderedInterjectionIds, tailOrphanInterjections, type ReplyCallAnchor } from '../lib-interjection-transcript.ts';
import { InterleavedReply } from '../ui-interleaved-reply.tsx';
import { PlanCard } from '../ui-plan.tsx';
import { NextStepsBar } from '../ui-next-steps.tsx';
import { shouldShowNextSteps } from '../lib-next-steps.ts';
import { stripStreamingNextStepsSuffix } from '../../../contracts/src/next-steps.ts';
import { getCachedPlan, samePlan, type Plan } from '../lib-plan.ts';
import { sessionExtensionChanges, type TurnExtensionChanges } from '../lib-extension-changes.ts';
import { lazyOptional } from '../ui-lazy-optional.tsx';
import { lazyView } from '../ui-lazy-view.tsx';
import { takeHistoryPrefix, useBootstrapConversation } from '../lib-bootstrap.ts';
import { useStartupPhase } from '../lib-startup.ts';
import { StartupStage } from '../ui-boot-stage.tsx';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { SessionEvent } from '../../../client/src/index.ts';
import { ApiError, client, forgetIntent, intents, mutate, newId, read, replayIntent, toApiError, type Data, type Intent } from '../lib-api.ts';
import { href, useCoalesced, useEventStream, useResource } from '../lib-hooks.ts';
import { useOnChange, useVisiblePoll } from '../lib-hooks2.ts';
import { sameSnapshot, useLiveResource } from '../lib-live-resource.ts';
import {
  appendLiveStreamDelta,
  clearLiveStreamOverlay,
  extractLiveTextDelta,
  isStartupProgress,
  markLiveStreamBoundary,
  notifySharedSessionStreamReset,
  pauseLiveStreamOverlay,
  publishSharedSessionEvent,
  reconcileLiveStreamSnapshot,
  registerSharedSessionStream,
  setSharedSessionStreamStatus,
} from '../lib-live-stream.ts';
import {
  conversationActivity,
  englishPendingLabel,
  resolveEnglishSpinnerLabel,
} from '../lib-agent-activity.ts';
import { queueCelebration } from '../lib-celebrations.ts';
import { audienceTheme, CallAudience, CallAudienceChip } from '../ui-call-audience.tsx';
import { audienceMember, audienceMembers, type AudienceMember } from '../lib-call-audience.ts';
import { AgentActivityPill } from '../ui-agent-activity.tsx';
import { BackgroundTasksIndicator } from '../ui-background-tasks.tsx';
import { clock, field } from '../lib-format.ts';
import {
  consumeHistoryJump,
  historyJumpStore,
  toast,
  useEventCallback,
  useProjectTick,
  useSwarmTick,
  useSystemTick,
  useStore,
} from '../lib-store.ts';
import type { Profile, Project, PresenceState } from '../lib-types.ts';
import { SoloAgentStrip } from '../ui-solo-agent-strip.tsx';
import { Button, Dialog, Empty, ErrorNote, Loading, Notice, Pill, useAction } from '../ui-kit.tsx';
import {
  classifySwarmSnapshotDelivery,
  isSwarmCoordinatorUnavailableState,
  readSwarmMainChatDelivery,
  type SwarmUiDeliveryStatus,
} from '../../../contracts/src/swarm-delivery.ts';
import type { ComposerMention } from '../lib-quote.ts';
import {
  extractSwarmSlots,
  isSwarmOpen,
  memberStateLabel,
  memberTone,
  swarmMemberPresence,
  swarmSlotCandidates,
  swarmStatusLabel,
  useConversationSwarmRecord,
  type SwarmSlotInput,
} from '../lib-swarm.ts';
import {
  countWorkstreamProgress,
  isCoordinatorCalmStandby,
  conversationPlanLive,
  isSwarmActiveForMainChat,
  isSwarmRoundStandby,
  mergeCallSeatsIntoSwarmInput,
  resolveTurnSentMentions,
  shouldHideSwarmUserBubble,
  turnSwarmMeta,
} from '../lib-swarm-core.ts';
import { useApp } from '../view-shell.tsx';
import { queueWaitLabel, queueWaitLabelEn } from '../lib-connections.ts';
import { QueueBlockerNotice } from './QueueBlockerNotice.tsx';
import {
  shortWorktreeBranch,
  WorktreeComposerToggle,
  WorktreeHeaderChip,
  worktreeAvailability,
  type PendingWorktreeOptions,
} from './WorktreeControl.tsx';
import { WorktreeDialog } from './WorktreeDialog.tsx';
import { useAgentProfiles } from '../lib-catalog-resources.ts';
import { AssistantActions, ChatComposer, ChatMessage, ConversationTitle, CopyAction, readComposerDraft, seedComposerDraft } from '../ui-conversation.tsx';
import {
  composerQuoteDraftKey,
  normalizeQuoteText,
  quoteInlinePreview,
  supportsQuoteAndSideQuestion,
  type SelectionQuoteCapture,
} from '../lib-quote.ts';
import { captureMessageSelection, TextSelectionQuotePopover } from '../ui-quote-composer.tsx';
import { menuAnchor, selectionAt, shortcut, useContextMenuState, type ContextMenuItem } from '../ui-context-menu.tsx';
import { copyText, ReplyActionsContext, useReplyActions, type ReplyActions } from '../ui-file-refs.tsx';
import { recordRecentAgentChoice } from '../lib-recent-conversation-choices.ts';
import { ConversationRewindDialog, type RewindMode } from '../ui-conversation-rewind.tsx';
import { ModelMenu } from '../ui-composer-controls.tsx';
import type { CallSeatDraft } from '../ui-agent-call.tsx';
import { CALL_PANEL_DOCK_WIDTH, CALL_PANEL_WIDTH, callBatches, hasCallResult, isActiveCall, placeCalls, tailOrphanCallBatches, type CallBatch, type CallRun } from '../lib-call-view.ts';
import { useReadCalls } from '../lib-call-read.ts';
import { CallEntry, CallMessage, CallSegments, callSettingsLabel, type CallSegmentSource } from '../ui-call-entry.tsx';
import { permissionText } from '../ui-call-seat-menu.tsx';
// The collaborator panel loads on demand; its stylesheet still has to ship in app.css.
import '../styles-call-panel.css';
// The Agent Switch dialog and its handoff card load on demand too; their stylesheets ship in app.css.
import '../styles-agent-switch.css';
import '../styles-cc-handoff.css';
import type { CallMainSegmentApi, CallMentionSource } from '../ui-call-mention.tsx';
import { CompactTurn, ConversationControls } from '../ui-session-controls.tsx';
import { ClaudeAccount } from '../ui-claude-account.tsx';
import { AntigravityAccount } from '../ui-antigravity-account.tsx';
import { MinimaxAccount } from '../ui-minimax-account.tsx';
import { ZcodeAccountStrip } from '../ui-zcode-account.tsx';
import { GrokAccount } from '../ui-grok-account.tsx';
import { AntigravityReloginBanner } from '../ui-antigravity-relogin.tsx';
import { modelCatalogLookupProfile } from '../lib-model-catalog-profile.ts';
import { goalReplyOutput, goalReplyText } from '../lib-goal-presentation.ts';
import { SessionDashboard } from '../ui-dashboard.tsx';
import { isUsageLimitSourceTurn, isUsageLimitTurnError } from '../lib-usage-limit-continue.ts';
import { UsageLimitContinueDock, UsageLimitTurnNotice, useConversationUsageLimitState } from '../ui-usage-limit-continue.tsx';
import { permissionModeOf, type PermissionMode } from '../ui-permissions.tsx';
import { NativePermissionPicker, useNativeControls } from '../ui-native-controls.tsx';
import { claudeModesPatch, nativePermissionPatch, type NativePermissionOption } from '../lib-native-controls.ts';
import { MessageAttachments, discardAttachmentDraft, hasAttachmentDraft, moveAttachmentDraft, seedAttachmentDraft } from '../ui-chat-attachments.tsx';
import type { ChatAttachment } from '../lib-chat-attachments.ts';
import { attachmentLimitsForProvider } from '../lib-chat-attachments.ts';
import { isLocalExecutionNode } from '../lib-directory-refs.ts';
import { callSeatAttachmentDraftKey, callSeatDraftKey, readCallSeatDrafts, writeCallSeatDrafts } from '../lib-call-seat-drafts.ts';
import { TaskBrowserHeaderTools, useTaskBrowserTools } from '../ui-task-browser.tsx';
import { OverviewCompactBridge, type OverviewCompactState } from '../ui-overview-context.tsx';
import type { OverviewAutoCompactOption, OverviewCompactRun } from '../ui-overview-pane.tsx';
import { sharedFileLocateCache } from '../lib-file-locate-cache.ts';
import { TitlebarCenterPortal, useTitlebarSlots } from '../ui-titlebar.tsx';
import { Icon } from '../ui-icons.tsx';
import {
  formatTurnNavPreview,
  formatTurnNavReplyPreview,
  type TurnNavItem,
} from '../lib-turn-navigator.ts';
import {
  TurnNavigator,
  scrollTurnIntoView,
  useTurnNavActiveId,
} from '../ui-turn-navigator.tsx';
import { ConversationEditBanner, ConversationVersionsDialog, conversationEditDraftKey, conversationEditIntents, conversationEditSeedAttachments, conversationEditSeedText, type ConversationEditController } from '../ui-conversation-edit.tsx';
import { ACTIVE, PAGE, type Conversation, type ConversationTurn, type Mode } from './session-helpers.tsx';
import {
  buildConversationUpdateParams,
  enqueueQuickEntry,
  isNonPermissionQuickKind,
  updateConversationWithRebase,
  type QuickEntry,
  type QuickKind,
  type QuickPatch,
} from './quick-settings.ts';

// Each mascot carries a 50-134 KB Lottie file but only one shows, and only in an empty chat.
const ClawdLaptop = lazyOptional(async () => ({ default: (await import('../ui-clawd-laptop.tsx')).ClawdLaptop }));
const CodexTibo = lazyOptional(async () => ({ default: (await import('../ui-codex-tibo.tsx')).CodexTibo }));
const DeepseekWhale = lazyOptional(async () => ({ default: (await import('../ui-deepseek-whale.tsx')).DeepseekWhale }));
const AntigravityCat = lazyOptional(async () => ({ default: (await import('../ui-antigravity-cat.tsx')).AntigravityCat }));
const MinimaxWaveMascot = lazyOptional(async () => ({ default: (await import('../ui-minimax-wave.tsx')).MinimaxWaveMascot }));
const GrokMascot = lazyOptional(async () => ({ default: (await import('../ui-grok-mascot.tsx')).GrokMascot }));
// Multi-agent call UI loads on demand so 1-on-1 chats open faster.
const ConfigProfileEditor = lazyView(
  async () => ({ default: (await import('../form-profile.tsx')).ProfileEditor }),
  { compact: true },
);
const CallAgentPicker = lazyView(
  async () => ({ default: (await import('../ui-agent-call.tsx')).CallAgentPicker }),
  { compact: true },
);
const CallTargetChips = lazyView(
  async () => ({ default: (await import('../ui-agent-call.tsx')).CallTargetChips }),
  { compact: true },
);
const CallPanel = lazyView(
  async () => ({ default: (await import('../ui-call-panel.tsx')).CallPanel }),
  { compact: true },
);
// The two-step Agent Switch dialog loads on demand, like the collaborator panel.
const AgentSwitchDialog = lazyView(
  async () => ({ default: (await import('../ui-agent-switch-dialog.tsx')).AgentSwitchDialog }),
  { compact: true },
);
const CallTurnLiveWatcher = lazyOptional(async () => ({
  default: (await import('../ui-agent-call.tsx')).CallTurnLiveWatcher,
}));

type ReplyParts = ReturnType<typeof replyTimelineParts>;
// Streaming tail reads keep every unchanged turn object, so their timeline parts can be reused.
const replyPartsCache = new WeakMap<ConversationTurn, { items: unknown; questions: unknown; calls: unknown; value: ReplyParts }>();
const turnNavPreviewCache = new WeakMap<ConversationTurn, { locale: string; preview: string; replyPreview: string }>();
// Retain recently viewed conversations in memory so switching chats renders immediately and revalidates quietly.
const CONVERSATION_CACHE_LIMIT = 24;
const conversationDetailCache = new Map<string, Conversation>();
const conversationMessagesCache = new Map<string, ConversationTurn[]>();
const conversationCallsCache = new Map<string, Data<'conversations.calls.list'>>();

/** Where skill and MCP changes (or skipped unready extensions) took effect for the Agent. */
function ExtensionChangeNotice({ changes }: { changes: TurnExtensionChanges }) {
  const list = (names: string[]) => names.join(tr('、', ', '));
  const updatedParts = [
    changes.added.length ? tr('新增 ', 'added ') + list(changes.added) : '',
    changes.removed.length ? tr('移除 ', 'removed ') + list(changes.removed) : '',
    changes.updated.length ? tr('更新 ', 'updated ') + list(changes.updated) : '',
  ].filter(Boolean);
  const text = updatedParts.length
    ? tr('扩展已更新：', 'Extensions updated: ') +
      [
        ...updatedParts,
        changes.skipped.length ? tr('未就绪已跳过 ', 'skipped (not ready) ') + list(changes.skipped) : '',
      ]
        .filter(Boolean)
        .join(tr('；', '; '))
    : tr('部分扩展未就绪，本轮已跳过：', 'Some extensions were not ready and were skipped this turn: ') +
      list(changes.skipped);
  return (
    <div className="permission-system-event" role="status" data-extension-changes="1">
      <span>{text}</span>
    </div>
  );
}

function syncLiveStreamOverlayFromTurns(rows: ConversationTurn[] | undefined) {
  const latestTurn = rows?.at(-1);
  if (!latestTurn) return;
  const sessionId = latestTurn.session?.id ?? latestTurn.id;
  if (
    ACTIVE.has(latestTurn.status) &&
    !latestTurn.goal &&
    latestTurn.assistant_output?.version === 1 &&
    !latestTurn.assistant_output.rebuilding &&
    latestTurn.assistant_output.status === 'streaming'
  ) {
    const messages = latestTurn.assistant_output.messages;
    let streamingMsg: (typeof messages)[number] | undefined;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.status === 'streaming') {
        streamingMsg = messages[i];
        break;
      }
    }
    if (streamingMsg) {
      reconcileLiveStreamSnapshot(sessionId, streamingMsg.id, streamingMsg.text);
    } else {
      pauseLiveStreamOverlay(sessionId);
    }
  } else {
    clearLiveStreamOverlay(sessionId);
  }
}

function rememberConversationCache<T>(cache: Map<string, T>, key: string, value: T) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > CONVERSATION_CACHE_LIMIT) cache.delete(cache.keys().next().value!);
}

/** Avoid flashing loading chrome for fast local reads and project opens. */
function DelayedMessagesLoading({ label, notice = false }: { label: string; notice?: boolean }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setShown(true), 150);
    return () => window.clearTimeout(timer);
  }, []);
  if (!shown) return null;
  if (notice) return <Notice tone="wait" title={label} />;
  return (
    <div className="chat-log-loading" role="status" aria-live="polite">
      <span className="steps-spin" aria-hidden="true" />
      <span>{label}…</span>
    </div>
  );
}

function mergeTurns(first: ConversationTurn[], older: ConversationTurn[]) {
  // Each API page is ordered by its durable sequence, not by wall-clock time.
  // Preserve that order across overlaps, replacing only the row's fresh data.
  const byId = new Map(older.map((item) => [item.id, item]));
  first.forEach((item) => byId.set(item.id, item));
  return [...byId.values()];
}


export function ConversationDetail({
  profiles,
  project,
  conversationId,
  initialConversation,
  listToggle,
  onChanged,
  managementTick,
  onNew,
  paneMode = 'single',
  isFocused = true,
  hiddenByMaximize = false,
  showProjectBadge = false,
  paneActions,
  sharedCallHost = null,
  onNavigateConversation,
  onWorkspaceResolved,
  onAttentionChange,
  onHeaderDragStart,
  onHeaderDragEnd,
  onHeaderDoubleClick,
}: {
  project: Project;
  conversationId: string;
  initialConversation?: Conversation;
  listToggle: ReactNode;
  onChanged: () => void;
  managementTick: number;
  profiles?: Profile[];
  /** Starts a new conversation in this project (offered from the log's context menu). */
  onNew?: () => void;
  paneMode?: 'single' | 'split';
  isFocused?: boolean;
  hiddenByMaximize?: boolean;
  showProjectBadge?: boolean;
  paneActions?: ReactNode;
  sharedCallHost?: HTMLElement | null;
  onNavigateConversation?: (conversationId: string) => void;
  onWorkspaceResolved?: (checkoutId: string | null) => void;
  onAttentionChange?: (needsAttention: boolean) => void;
  onHeaderDragStart?: (event: ReactDragEvent<HTMLElement>) => void;
  onHeaderDragEnd?: () => void;
  onHeaderDoubleClick?: () => void;
}) {
  const chatLocale = useChatLocale();
  const { go, projectTick: appProjectTick, systemTick: appSystemTick } = useApp();
  const browserTools = useTaskBrowserTools();
  const titlebarSlots = useTitlebarSlots();
  const isSplit = paneMode === 'split';
  const hostedInTitlebar = Boolean(titlebarSlots?.centerEl) && isFocused;
  const projectTick = useProjectTick(project.id, appProjectTick);
  const systemTick = useSystemTick(appSystemTick);
  const matchingBootstrap = useBootstrapConversation(project.id, conversationId);
  const cachedConversation = conversationDetailCache.get(conversationId);
  const seedConversation =
    matchingBootstrap?.conversation ??
    (cachedConversation &&
    (!initialConversation || cachedConversation.revision >= initialConversation.revision)
      ? cachedConversation
      : initialConversation);
  const conversation = useLiveResource(
    'conversation:' + conversationId,
    (signal) => read('conversations.get', { conversation_id: conversationId }, signal),
    seedConversation,
    { skipInitialFetch: matchingBootstrap?.conversation !== undefined && matchingBootstrap.preview_messages === undefined },
  );
  useEffect(() => {
    if (conversation.data) rememberConversationCache(conversationDetailCache, conversationId, conversation.data);
  }, [conversationId, conversation.data]);
  const [confirmedVersion, setConfirmedVersion] = useState<Conversation | null>(null);
  const currentConversation =
    confirmedVersion &&
    (!conversation.data || confirmedVersion.revision > conversation.data.revision)
      ? confirmedVersion
      : conversation.data;
  const latestConversationRef = useRef<Conversation | undefined>(currentConversation);
  if (
    currentConversation &&
    (!latestConversationRef.current ||
      latestConversationRef.current.id !== currentConversation.id ||
      currentConversation.revision >= latestConversationRef.current.revision)
  ) {
    latestConversationRef.current = currentConversation;
  }
  const quickQueueRef = useRef<QuickEntry[]>([]);
  const quickDrainingRef = useRef(false);
  const quickScheduledRef = useRef(false);
  const quoteAndSideQuestionSupported = supportsQuoteAndSideQuestion(
    currentConversation?.agent_profile?.provider,
  );
  const quoteInteractive =
    quoteAndSideQuestionSupported && !currentConversation?.deleted && !currentConversation?.archived;
  const mainQuoteKey = quoteAndSideQuestionSupported
    ? composerQuoteDraftKey(project.id, 'conversation:' + conversationId)
    : null;
  const [quoteInsertRequest, setQuoteInsertRequest] = useState<{
    id: string;
    conversationId: string;
    capture: SelectionQuoteCapture;
  } | null>(null);
  const registerSideQuestionHost = browserTools?.registerSideQuestionHost;
  const openSideQuestionPanel = browserTools?.openSideQuestion;
  const sideQuestionProvider = currentConversation?.agent_profile?.provider ?? '';
  const sideQuestionAgentName =
    currentConversation?.agent_profile?.name ??
    currentConversation?.agent_profile_id ??
    'Agent';
  const sideQuestionModel = currentConversation?.runtime_options.model ?? null;
  const sideQuestionReadOnly = Boolean(
    currentConversation?.archived || currentConversation?.deleted,
  );
  const sideQuestionProfileId = currentConversation?.agent_profile_id ?? '';
  useEffect(() => {
    if (!registerSideQuestionHost) return;
    if (!quoteAndSideQuestionSupported || !sideQuestionProfileId || !sideQuestionProvider) {
      registerSideQuestionHost(null);
      return;
    }
    registerSideQuestionHost({
      projectId: project.id,
      conversationId,
      agentProfileId: sideQuestionProfileId,
      agentName: sideQuestionAgentName,
      provider: sideQuestionProvider,
      model: sideQuestionModel,
      readOnly: sideQuestionReadOnly,
    });
    return () => registerSideQuestionHost(null);
  }, [
    registerSideQuestionHost,
    quoteAndSideQuestionSupported,
    project.id,
    conversationId,
    sideQuestionProfileId,
    sideQuestionAgentName,
    sideQuestionProvider,
    sideQuestionModel,
    sideQuestionReadOnly,
  ]);
  // A /swarm started here shows up as a Swarm tab in the right-hand dock.
  const conversationSwarm = useConversationSwarmRecord(project.id, conversationId);
  const swarmTick = useSwarmTick(project.id);
  const registerSwarmHost = browserTools?.registerSwarmHost;
  const openSwarmPanel = browserTools?.openSwarm;
  const swarmHostId = conversationSwarm.swarm?.id ?? null;
  const swarmHostStatus = conversationSwarm.swarm?.status ?? null;
  const swarmHostOpen = isSwarmOpen(conversationSwarm.swarm);
  const swarmLiveForMainChat = isSwarmActiveForMainChat(conversationSwarm.swarm);
  const swarmStatusSnapshot = useResource(
    swarmHostId ? `swarm-inline-status:${swarmHostId}` : null,
    (signal) => read('swarm.snapshot', { swarm_id: swarmHostId!, recent_messages_limit: 0 }, signal),
  );
  const reloadSwarmStatus = useCoalesced(() => swarmStatusSnapshot.reload(), 280);
  useOnChange(() => {
    if (swarmHostId) reloadSwarmStatus();
  }, [swarmTick, swarmHostId, swarmHostStatus]);
  useEffect(() => {
    if (!registerSwarmHost) return;
    if (!swarmHostId || !swarmHostStatus) {
      registerSwarmHost(null);
      return;
    }
    registerSwarmHost({ projectId: project.id, conversationId, swarmId: swarmHostId, status: swarmHostStatus, seedSnapshot: swarmStatusSnapshot.data });
    return () => registerSwarmHost(null);
  }, [registerSwarmHost, project.id, conversationId, swarmHostId, swarmHostStatus, swarmStatusSnapshot.data]);
  const swarmInlineStatus = useMemo<{
    tone: 'live' | 'done' | 'attention' | 'paused' | 'muted';
    label: string;
  } | null>(() => {
    void chatLocale;
    const snap = swarmStatusSnapshot.data;
    if (snap && snap.swarm.id === swarmHostId) {
      const failed = snap.members.filter((m) => m.member_state === 'failed').length;
      const unknown = snap.members.filter((m) => m.member_state === 'unknown').length;
      const held = snap.landings.filter((l) => l.status === 'held_for_user').length;
      const conflicts = snap.landings.filter((l) => l.status === 'conflict').length;
      const pausedEdges = snap.active_loop_edges.filter((e) => e.paused).length;
      const budgetOut =
        snap.budget.exhausted || snap.swarm.attention_reason === 'EPOCH_WAKE_BUDGET_EXHAUSTED';
      const attention = failed + unknown + held + conflicts + pausedEdges + (budgetOut ? 1 : 0);
      const ws = countWorkstreamProgress(snap.swarm.overview.workstreams);
      const live = snap.members.filter(
        (m) => m.member_state !== 'killed' && memberTone(m) === 'live',
      ).length;
      if (snap.swarm.status === 'needs_attention' || (isSwarmOpen(snap.swarm) && attention > 0)) {
        return { tone: 'attention', label: tr('需处理', 'Needs attention') };
      }
      if (isSwarmRoundStandby(snap)) {
        return {
          tone: 'done',
          label:
            ws.total > 0
              ? tr(`已完成 · ${ws.done}/${ws.total}`, `Done · ${ws.done}/${ws.total}`)
              : tr('已完成 · 待命', 'Done · Standby'),
        };
      }
      if (snap.swarm.status === 'active') {
        return {
          tone: 'live',
          label:
            live > 0
              ? tr(`进行中 · ${live} 位工作中`, `Running · ${live} working`)
              : ws.total > 0
                ? tr(`进行中 · ${ws.done}/${ws.total}`, `Running · ${ws.done}/${ws.total}`)
                : tr('进行中', 'Running'),
        };
      }
      if (snap.swarm.status === 'paused') {
        return { tone: 'paused', label: tr('已暂停', 'Paused') };
      }
      if (snap.swarm.status === 'completed') {
        return {
          tone: 'done',
          label:
            ws.total > 0
              ? tr(`已完成 · ${ws.done}/${ws.total}`, `Completed · ${ws.done}/${ws.total}`)
              : tr('已完成', 'Completed'),
        };
      }
      return { tone: 'muted', label: swarmStatusLabel(snap.swarm.status) };
    }
    const rec = conversationSwarm.swarm;
    if (!rec) return null;
    const ws = countWorkstreamProgress(rec.overview.workstreams);
    if (rec.status === 'needs_attention') {
      return { tone: 'attention', label: tr('需处理', 'Needs attention') };
    }
    if (rec.status === 'active') {
      return {
        tone: 'live',
        label:
          ws.total > 0
            ? tr(`进行中 · ${ws.done}/${ws.total}`, `Running · ${ws.done}/${ws.total}`)
            : tr('进行中', 'Running'),
      };
    }
    if (rec.status === 'paused') {
      return { tone: 'paused', label: tr('已暂停', 'Paused') };
    }
    if (rec.status === 'completed') {
      return {
        tone: 'done',
        label:
          ws.total > 0
            ? tr(`已完成 · ${ws.done}/${ws.total}`, `Completed · ${ws.done}/${ws.total}`)
            : tr('已完成', 'Completed'),
      };
    }
    return { tone: 'muted', label: swarmStatusLabel(rec.status) };
  }, [chatLocale, swarmStatusSnapshot.data, swarmHostId, conversationSwarm.swarm]);
  // This conversation hosts @coordinator, so while the Swarm is open and the host turn is idle
  // the strip mirrors the coordinator's state in the Swarm panel instead of "Reply complete".
  const swarmCoordinatorActivity = useMemo<{
    phase: string;
    label: string;
    tone: 'active' | 'wait' | 'ended' | 'bad' | 'muted';
    presence: PresenceState;
    calmStandby: boolean;
  } | null>(() => {
    void chatLocale;
    const snap = swarmStatusSnapshot.data;
    if (!snap || snap.swarm.id !== swarmHostId || !isSwarmOpen(snap.swarm)) return null;
    const coordinator = snap.members.find(
      (m) => m.role === 'coordinator' && m.member_state !== 'killed' && m.member_state !== 'killing',
    );
    if (!coordinator) return null;
    const calmStandby = isCoordinatorCalmStandby(coordinator, snap);
    const swarmTone = memberTone(coordinator, { calmStandby });
    return {
      phase: 'swarm_' + coordinator.member_state,
      label: memberStateLabel(coordinator.member_state, { calmStandby }),
      tone:
        swarmTone === 'live'
          ? 'active'
          : swarmTone === 'attention'
            ? 'wait'
            : swarmTone === 'bad'
              ? 'bad'
              : swarmTone === 'ready'
                ? 'ended'
                : 'muted',
      presence: swarmMemberPresence(coordinator, snap.swarm.status, calmStandby),
      calmStandby,
    };
  }, [chatLocale, swarmStatusSnapshot.data, swarmHostId]);
  const handleQuoteSelection = useCallback(
    (capture: SelectionQuoteCapture) => {
      if (!mainQuoteKey) return;
      const text = normalizeQuoteText(capture.text);
      if (!text) return;
      setQuoteInsertRequest({
        id: newId('quote'),
        conversationId,
        capture: { ...capture, text },
      });
    },
    [mainQuoteKey, conversationId],
  );
  const handleSideQuestionSelection = useCallback(
    (capture: SelectionQuoteCapture) => {
      openSideQuestionPanel?.({
        quotedText: capture.text,
        sourceTurnId: capture.turnId,
        sourceRole: capture.role,
      });
    },
    [openSideQuestionPanel],
  );
  // Replies may quote a code block into the message box, like a selection quote.
  const parentReplyActions = useReplyActions();
  const replyActions = useMemo<ReplyActions | null>(
    () => parentReplyActions && quoteInteractive
      ? { ...parentReplyActions, quote: (text: string) => handleQuoteSelection({ text }) }
      : parentReplyActions,
    [parentReplyActions, quoteInteractive, handleQuoteSelection],
  );
  const nativeControls = useNativeControls(currentConversation?.agent_profile);
  const antigravityMissingCommands =
    currentConversation?.agent_profile?.provider === 'antigravity' &&
    !nativeControls.data?.slash_commands?.length &&
    nativeControls.data?.functions.compact.supported !== true;
  useOnChange(() => {
    if (antigravityMissingCommands && currentConversation?.last_session_id) {
      nativeControls.reload();
    }
  }, [currentConversation?.last_session_id, currentConversation?.status]);
  const onComposerActivity = useSelectedConversationPreparation(conversationId, currentConversation, project.open && isFocused && !hiddenByMaximize);
  // Background continuations are announced on the management stream, after the
  // preceding turn's SSE has ended. Refresh this detail, not only its sidebar row.
  useOnChange(() => conversation.reload(), [managementTick, projectTick, systemTick]);
  const [messageEpoch, setMessageEpoch] = useState(0);
  const branchKey = currentConversation?.branch_id ?? 'root';
  const messagesCacheKey = conversationId + ':' + branchKey;
  const messageScope = messagesCacheKey + ':' + messageEpoch;
  const messageScopeRef = useRef(messageScope);
  messageScopeRef.current = messageScope;
  const initialPage = messageEpoch === 0 && (matchingBootstrap?.conversation?.branch_id ?? 'root') === branchKey
    ? matchingBootstrap : undefined;
  const bootstrapMessages = initialPage?.messages;
  const preview = initialPage?.preview_messages;
  const seedMessages =
    bootstrapMessages ??
    (preview?.length ? preview : undefined) ??
    (messageEpoch === 0 ? conversationMessagesCache.get(messagesCacheKey) : undefined);
  // Streaming events only change the newest turn. Re-reading the whole page per event
  // re-projected every turn on the server and replaced every row object, so the whole
  // transcript re-rendered per token. A tail read fetches one turn and keeps the other
  // rows' identities. Any other refresh, or a newest turn this page has not seen yet,
  // reads the full page. Reads are serial, so a tail never overwrites a newer full read.
  const messagesLast = useRef<{ scope: string; rows: ConversationTurn[] } | null>(
    seedMessages ? { scope: messageScope, rows: seedMessages } : null,
  );
  const messagesFull = useRef(bootstrapMessages === undefined);
  const previewBefore = useRef(initialPage?.preview_before);
  // Only the owner-confirmed, contiguous new turn can extend the existing
  // page. Never seed a fork, older scope, Swarm delivery or uncertain receipt.
  const submittedTail = useRef<{scope:string; id:string} | null>(null);
  const messagesResource = useLiveResource(
    'conversation-messages:' + messageScope,
    async (signal) => {
      const scope = messageScope;
      const last = messagesLast.current?.scope === scope ? messagesLast.current.rows : null;
      const full = messagesFull.current || !last?.length;
      messagesFull.current = false;
      let rows: ConversationTurn[] | null = null;
      const before = previewBefore.current;
      previewBefore.current = undefined;
      if (before && preview?.length && last === preview && preview[0].id === before &&
          !currentConversation?.active_session_id && currentConversation?.revision === initialPage?.conversation?.revision) {
        // A complete, settled tail from an open project only needs its prefix.
        // A changed branch can invalidate the cursor. Read the new full page then.
        try {
          const olderRows = await takeHistoryPrefix(initialPage) ?? await read('conversations.messages', {
            conversation_id: conversationId, before, limit: PAGE - preview.length,
          }, signal);
          rows = [...olderRows, ...preview];
        } catch (error) {
          if (toApiError(error).code !== 'SCOPE_DENIED') throw error;
        }
      }
      if (!rows && !full && last) {
        const latest = (await read('conversations.messages', { conversation_id: conversationId, limit: 1 }, signal)).at(-1);
        if (signal.aborted || messageScopeRef.current !== scope) return last;
        if (latest && last.at(-1)?.id === latest.id) {
          syncLiveStreamOverlayFromTurns([latest]);
          if (sameSnapshot(last.at(-1), latest)) return last;
          rows = [...last.slice(0, -1), latest];
        }
      }
      rows ??= await read('conversations.messages', { conversation_id: conversationId, limit: PAGE }, signal);
      if (signal.aborted || messageScopeRef.current !== scope) return last ?? [];
      // Filling in the prefix is not a new reply. Keep a reader's position if
      // they have already scrolled away from the bottom of the preview.
      if (last?.length && rows.length > last.length && last.at(-1)?.id === rows.at(-1)?.id) {
        const log = messageLog.current;
        if (log && !stayAtBottom.current) {
          restoreScroll.current = { height: log.scrollHeight, top: log.scrollTop };
          lastTurnCount.current = rows.length;
        }
      }
      syncLiveStreamOverlayFromTurns(rows);
      if (last && sameSnapshot(last, rows)) {
        return last;
      }
      messagesLast.current = { scope, rows };
      return rows;
    },
    seedMessages,
    { skipInitialFetch: bootstrapMessages !== undefined },
  );
  useEffect(() => {
    if (messagesResource.data) {
      rememberConversationCache(conversationMessagesCache, messagesCacheKey, messagesResource.data);
      syncLiveStreamOverlayFromTurns(messagesResource.data);
    }
  }, [messagesCacheKey, messagesResource.data]);
  const reloadMessagesTail = messagesResource.reload;
  const reloadMessages = useCallback((immediate = false) => {
    messagesFull.current = true;
    reloadMessagesTail(immediate);
  }, [reloadMessagesTail]);
  const messages = { ...messagesResource, reload: reloadMessages };
  const fillingPreview = !!preview?.length && messages.data === preview && !messages.error &&
    (currentConversation?.turn_count ?? 0) > preview.length;
  // A refreshed summary can discover an entire turn that started and finished
  // while no session subscription existed. Its body needs a separate read.
  const reloadCurrentMessages = (immediate=false) => {
    const tail=submittedTail.current;
    if(tail?.scope===messageScope && tail.id===currentConversation?.active_session_id &&
        tail.id===currentConversation.last_session_id && messagesLast.current?.rows.at(-1)?.id===tail.id)
      reloadMessagesTail(immediate);
    else messages.reload(immediate);
  };
  useOnChange(() => reloadCurrentMessages(), [
    currentConversation?.last_session_id,
    currentConversation?.turn_count,
    currentConversation?.updated_at,
  ]);
  // Refresh main conversation when an attached Swarm ticks or transitions so newly created
  // Coordinator dispatch/report turns appear and stream live without manual reload.
  const reloadForSwarm = useCoalesced(() => {
    conversation.reload(true);
    reloadMessages(true);
  }, 220);
  useOnChange(() => {
    if (swarmHostOpen) reloadForSwarm();
  }, [swarmTick]);
  useOnChange(() => {
    if (swarmHostId) reloadForSwarm();
  }, [swarmHostId, swarmHostStatus]);
  const bootstrapInterjections = messageEpoch === 0 ? matchingBootstrap?.interjections : undefined;
  const interjections = useLiveResource(
    'conversation-interjections:' + messageScope,
    (signal) => read('conversations.interjections', { conversation_id: conversationId }, signal),
    bootstrapInterjections,
    { skipInitialFetch: bootstrapInterjections !== undefined },
  );
  // Creating the first input materializes the original branch; it does not switch history.
  const receiptScope = conversationId + ':' + messageEpoch;
  const receiptScopeRef = useRef(receiptScope);
  receiptScopeRef.current = receiptScope;
  const [interjectionReceipts, setInterjectionReceipts] = useState<{
    scope: string; items: Data<'conversations.interjections'>;
  }>({ scope: receiptScope, items: [] });
  const interjectionRecords = useMemo(() => mergeInterjectionReceipts(
    interjections.data ?? [], interjectionReceipts.scope === receiptScope
      ? interjectionReceipts.items.filter(item => !currentConversation?.branch_id || item.branch_id === currentConversation.branch_id) : [],
  ), [interjections.data, interjectionReceipts, receiptScope, currentConversation?.branch_id]);
  const rememberInterjection = (item: Data<'conversations.interject'>) => setInterjectionReceipts(previous => ({
    scope: receiptScope,
    items: mergeInterjectionReceipts([item], previous.scope === receiptScope ? previous.items : []),
  }));
  useOnChange(() => {
    interjections.reload(true);
  }, [managementTick]);
  const fallbackProfiles = useAgentProfiles(false);
  const [configEditor, setConfigEditor] = useState<Profile | null>(null);
  const availableProfiles = useMemo(
    () => profiles ?? fallbackProfiles.data ?? [],
    [profiles, fallbackProfiles.data],
  );
  const swarmAction = useAction();
  type PendingSwarmSend = {
    key: string;
    conversationId: string;
    swarmId: string;
    text: string;
    attachments: ChatAttachment[];
    attachmentCount: number;
    at: string;
    status: SwarmUiDeliveryStatus;
    seq?: number;
    targetTurnId?: string;
    knownTurnIds: string[];
  };
  const [pendingSwarmSends, setPendingSwarmSends] = useState<PendingSwarmSend[]>([]);
  const latestTurnIdsRef = useRef<string[]>([]);
  const beginPendingSwarmSend = (
    targetConversationId: string,
    swarmId: string,
    text: string,
    attachmentCount: number,
    sentAttachments?: ChatAttachment[],
  ) => {
    const key = newId('swpending');
    const knownTurnIds = [...latestTurnIdsRef.current];
    setPendingSwarmSends((current) => [
      ...current.filter((item) => item.conversationId === targetConversationId),
      {
        key,
        conversationId: targetConversationId,
        swarmId,
        text,
        attachments: sentAttachments ?? [],
        attachmentCount,
        at: new Date().toISOString(),
        status: 'sending',
        knownTurnIds,
      },
    ]);
    stayAtBottom.current = true;
    return { key, knownTurnIds };
  };
  const clearPendingSwarmSend = (key: string) => {
    setPendingSwarmSends((current) => current.filter((item) => item.key !== key));
  };
  const [swarmStart, setSwarmStart] = useState<{
    text: string;
    slots: SwarmSlotInput[];
    mentioned: string[];
    attachmentIds: string[];
    resolve: (sent: boolean) => void;
  } | null>(null);
  const startSwarm = async (
    text: string,
    slots: SwarmSlotInput[],
    ceiling: 'read_only' | 'workspace_full',
    attachmentIds: string[] = [],
    busyKey = 'swarm-start',
  ) => {
    const started = await swarmAction.run(busyKey, () =>
      mutate(
        'swarm.start',
        {
          project_id: project.id,
          host_conversation_id: conversationId,
          prompt: text,
          ...(attachmentIds.length
            ? { attachments: attachmentIds.map((artifact_id) => ({ artifact_id })) }
            : {}),
          permission_ceiling: ceiling,
          authorized_slots: slots,
          idempotency_key: newId('swstart'),
        },
        tr('启动协作编队', 'Start swarm'),
        { project_id: project.id },
      ),
    );
    if (!started) return false;
    conversationSwarm.reload();
    reloadForSwarm();
    openSwarmPanel?.();
    return true;
  };
  /** /swarm: message the running Swarm's coordinator, or start one (asking before members may write). */
  const runSwarmCommand = async (
    text: string,
    attachmentIds: string[] = [],
    mentions?: ComposerMention[],
  ): Promise<boolean> => {
    const conv = latestConversationRef.current;
    if (!conv) return false;
    swarmAction.clear();
    // Fold any lingering Call capsules (e.g. user typed `@Agent ...` before prepending `/swarm`)
    // into the Swarm prompt, preserving model/effort overrides and capsule attachments.
    const seatsToMerge = callSeats;
    const merged = seatsToMerge.length
      ? mergeCallSeatsIntoSwarmInput(text, attachmentIds, mentions, seatsToMerge)
      : { text, attachmentIds: [...attachmentIds], mentions: mentions ? [...mentions] : [] };
    if (!merged.text.trim() && merged.attachmentIds.length === 0) return false;
    const clearMergedSeats = () => {
      if (!seatsToMerge.length) return;
      const mergedKeys = new Set(seatsToMerge.map((seat) => seat.key));
      discardCallSeatAttachments([...mergedKeys]);
      setCallSeats((current) => current.filter((seat) => !mergedKeys.has(seat.key)));
    };
    // Preserve structured `@Agent` model/effort overrides from inline pills, with regex fallback for plain text.
    const { slots, mentioned } = extractSwarmSlots(merged.text, availableProfiles, merged.mentions);
    const running = conversationSwarm.swarm;
    if (running && isSwarmOpen(running)) {
      const idempotencyKey = newId('swsend');
      const { key: pendingSwarmKey, knownTurnIds } = beginPendingSwarmSend(
        conv.id,
        running.id,
        merged.text,
        merged.attachmentIds.length,
      );
      const sent = await swarmAction.run('swarm-send', () =>
        mutate(
          'swarm.send',
          {
            swarm_id: running.id,
            text: merged.text,
            authorized_slots: slots,
            ...(merged.attachmentIds.length
              ? { attachments: merged.attachmentIds.map((artifact_id) => ({ artifact_id })) }
              : {}),
            idempotency_key: idempotencyKey,
          },
          tr('发给协作编队', 'Message swarm'),
          { project_id: project.id },
        ),
      );
      if (!sent) {
        clearPendingSwarmSend(pendingSwarmKey);
        return false;
      }
      const classified = classifySwarmSnapshotDelivery({
        swarmId: running.id,
        idempotencyKey,
        snapshot: sent,
        knownTurnIds: new Set(knownTurnIds),
      });
      setPendingSwarmSends((current) =>
        current.map((item) =>
          item.key === pendingSwarmKey
            ? {
                ...item,
                swarmId: classified.swarm_id,
                status: classified.status,
                ...(classified.seq !== undefined ? { seq: classified.seq } : {}),
                ...(classified.turn_id ? { targetTurnId: classified.turn_id } : {}),
              }
            : item,
        ),
      );
      clearMergedSeats();
      conversationSwarm.reload();
      reloadSwarmStatus();
      reloadForSwarm();
      openSwarmPanel?.();
      return true;
    }
    const mode = permissionModeOf(conv.settings.authorization);
    if (mode === 'read_only') {
      const ok = await startSwarm(merged.text, slots, 'read_only', merged.attachmentIds);
      if (ok) clearMergedSeats();
      return ok;
    }
    if (mode === 'full_access') {
      const ok = await startSwarm(merged.text, slots, 'workspace_full', merged.attachmentIds);
      if (ok) clearMergedSeats();
      return ok;
    }
    return new Promise<boolean>((resolve) =>
      setSwarmStart({
        text: merged.text,
        slots,
        mentioned: mentioned.map((profile) => profile.name),
        attachmentIds: merged.attachmentIds,
        resolve: (sent) => {
          if (sent) clearMergedSeats();
          resolve(sent);
        },
      }),
    );
  };
  const swarmInlineMention: Pick<CallMentionSource, 'candidates' | 'title' | 'describe'> = {
    title: tr('指定协作者 · 主控可以拉起它干活', 'Name a collaborator · the coordinator may start it'),
    candidates: () =>
      swarmSlotCandidates(availableProfiles).map((profile) => ({ profile, used: false, reusable: false })),
    describe: (item) =>
      item.profile.id === latestConversationRef.current?.agent_profile_id
        ? tr('当前主控', 'Current coordinator')
        : (item.profile.model ?? undefined),
  };
  const calls = useLiveResource(
    'conversation-calls:' + conversationId,
    (signal) => read('conversations.calls.list', { conversation_id: conversationId }, signal),
    matchingBootstrap?.calls ?? conversationCallsCache.get(conversationId),
    { skipInitialFetch: matchingBootstrap?.calls !== undefined },
  );
  useEffect(() => {
    if (calls.data) rememberConversationCache(conversationCallsCache, conversationId, calls.data);
  }, [conversationId, calls.data]);
  useOnChange(() => calls.reload(), [managementTick, projectTick, systemTick]);
  const reloadCallsCoalesced = useCoalesced(() => calls.reload(true), 120);
  const callAction = useAction();
  const followAction = useAction();
  const feedback = useLiveResource(
    'conversation-feedback:' + conversationId,
    (signal) => read('conversations.feedback.list', { conversation_id: conversationId }, signal),
    matchingBootstrap?.feedback,
    { skipInitialFetch: matchingBootstrap?.feedback !== undefined },
  );
  useOnChange(() => feedback.reload(), [managementTick, projectTick, systemTick]);
  const feedbackAction = useAction();
  const feedbackByTarget = useMemo(
    () => new Map((feedback.data?.feedback ?? []).map((item) => [item.target_kind + ':' + item.target_id, item])),
    [feedback.data],
  );
  /** Only the Owner's first thumbs-up on a target celebrates; the backend decides which one that is. */
  const toggleFeedback = (kind: 'turn' | 'call', targetId: string, profileId: string) => {
    const key = kind + ':' + targetId;
    const current = feedbackByTarget.get(key);
    const rating = current?.rating === 'positive' ? null : 'positive';
    void feedbackAction.run(key, async () => {
      try {
        const result = await mutate(
          'conversations.feedback.set',
          {
            conversation_id: conversationId,
            target_kind: kind,
            target_id: targetId,
            rating,
            expected_revision: current?.revision ?? 0,
          },
          rating ? tr('好评回复', 'Rate reply') : tr('取消好评', 'Remove thumbs up'),
          { project_id: project.id },
        );
        if (result.celebrate) queueCelebration([profileId], conversationId);
        return result;
      } catch (error) {
        toast(error instanceof Error ? error.message : tr('未能保存反馈', 'Could not save feedback'), 'bad');
        throw error;
      } finally {
        feedback.reload(true);
      }
    });
  };
  const feedbackControl = (kind: 'turn' | 'call', targetId: string, profileId: string) => ({
    rated: feedbackByTarget.get(kind + ':' + targetId)?.rating === 'positive',
    busy: feedbackAction.busy === kind + ':' + targetId,
    onToggle: () => toggleFeedback(kind, targetId, profileId),
  });
  const [callPickerOpen, setCallPickerOpen] = useState(false);
  const callSeatStorageKey = callSeatDraftKey(project.id, conversationId);
  const [callSeats, setCallSeats] = useState<CallSeatDraft[]>(() =>
    readCallSeatDrafts(window.localStorage, callSeatStorageKey, availableProfiles),
  );
  // Capsules survive switching conversations, like the main composer's draft.
  useEffect(
    () => writeCallSeatDrafts(window.localStorage, callSeatStorageKey, callSeats),
    [callSeatStorageKey, callSeats],
  );
  // Keep each capsule on its profile's current revision; an archived profile drops its capsule.
  useEffect(() => {
    setCallSeats((current) => {
      let changed = false;
      const next = current.flatMap((seat) => {
        const live = availableProfiles.find((profile) => profile.id === seat.profile.id);
        if (!live || live === seat.profile) return [seat];
        changed = true;
        return live.archived_at ? [] : [{ ...seat, profile: live }];
      });
      return changed ? next : current;
    });
  }, [availableProfiles]);
  const discardCallSeatAttachments = (seatKeys: readonly string[]) => {
    for (const key of seatKeys)
      discardAttachmentDraft(project.id, callSeatAttachmentDraftKey(conversationId, key));
  };
  // Called agents are capsules inside the main composer; adding one puts the caret in its own input.
  const focusComposer = (seatKey?: string, caret?: number) =>
    requestAnimationFrame(() => {
      const root = chatPane.current ?? document;
      if (seatKey) {
        const seatTarget = root.querySelector<HTMLTextAreaElement>(
          `.chat-composer .call-target-input[data-call-seat-key="${CSS.escape(seatKey)}"]`,
        );
        if (seatTarget) {
          seatTarget.focus();
          const at = Math.min(caret ?? seatTarget.value.length, seatTarget.value.length);
          seatTarget.setSelectionRange(at, at);
          return;
        }
      }
      if (mainSegment.current) {
        mainSegment.current.focus(caret);
        return;
      }
      const target = root.querySelector<HTMLElement>('.chat-composer .chat-input');
      if (!target) return;
      target.focus();
      if (target instanceof HTMLTextAreaElement) {
        const at = Math.min(caret ?? target.value.length, target.value.length);
        target.setSelectionRange(at, at);
      }
    });
  const composerSubmit = useRef<(() => void) | null>(null);
  const mainSegment = useRef<CallMainSegmentApi | null>(null);
  const [activeSlashName, setActiveSlashName] = useState<string | null>(null);
  // If the user started writing Call capsules (`@Agent ...`) and then prepended `/swarm` — or
  // while the conversation is in active Swarm mode — immediately promote those capsules into
  // inline Swarm `@Agent` pills (preserving model/effort overrides, text, and attachments).
  useEffect(() => {
    if (!callSeats.length) return;
    if (activeSlashName !== 'swarm' && !swarmLiveForMainChat) return;
    const api = mainSegment.current;
    if (!api?.appendInlineMentions) return;
    if (api.attachmentDraftKey) {
      for (const seat of callSeats) {
        moveAttachmentDraft(
          project.id,
          callSeatAttachmentDraftKey(conversationId, seat.key),
          api.attachmentDraftKey,
        );
      }
    }
    api.appendInlineMentions(
      callSeats.map((seat) => ({
        profileId: seat.profile.id,
        provider: seat.profile.provider,
        name: seat.profile.name,
        model: seat.model,
        modelProvider: seat.modelProvider,
        effort: seat.effort,
        text: seat.text,
      })),
    );
    setCallSeats([]);
    api.focus();
  }, [activeSlashName, swarmLiveForMainChat, callSeats, project.id, conversationId]);
  const reusableProfileIds = useMemo(
    () => new Set((calls.data?.seats ?? []).map((seat) => seat.agent_profile_id)),
    [calls.data?.seats],
  );
  const selectedCallProfileIds = useMemo(
    () => new Set(callSeats.map((seat) => seat.profile.id)),
    [callSeats],
  );
  // "@" anywhere in the composer: the text after the caret moves to a new segment for the chosen agent.
  const callMention: CallMentionSource = {
    candidates: () =>
      availableProfiles
        .filter((profile) => !profile.archived_at)
        .map((profile) => ({
          profile,
          used: selectedCallProfileIds.has(profile.id),
          reusable: reusableProfileIds.has(profile.id),
        })),
    choose: (profile, origin) => {
      const key = newId('callseat');
      const seat: CallSeatDraft = {
        key,
        profile,
        model: null,
        modelProvider: null,
        effort: null,
        permissionMode: 'full_access',
        text: origin.after,
        reusesContext: reusableProfileIds.has(profile.id),
      };
      if (origin.segment === null) mainSegment.current?.setText(origin.before);
      setCallSeats((current) => {
        const next = current.map((item) =>
          item.key === origin.segment ? { ...item, text: origin.before } : item,
        );
        const at = origin.segment === null ? 0 : next.findIndex((item) => item.key === origin.segment) + 1;
        next.splice(at > 0 ? at : origin.segment === null ? 0 : next.length, 0, seat);
        return next;
      });
      focusComposer(key, 0);
    },
  };
  const CALL_ACTIVE_STATUSES = useMemo(
    () => new Set(['accepted', 'preparing', 'running', 'cancelling']),
    [],
  );
  const activeCallRuns = useMemo(
    () => (calls.data?.calls ?? []).filter((run) => CALL_ACTIVE_STATUSES.has(run.status)),
    [calls.data?.calls, CALL_ACTIVE_STATUSES],
  );
  const callRuns = calls.data?.calls;
  const batches = useMemo(() => callBatches(callRuns ?? []), [callRuns]);
  // Reply positions only change when calls are sent, so transcript parts stay cached while they run.
  const replyCallSignature = JSON.stringify(batches.flatMap((batch) =>
    batch.placement === 'reply' && !batch.messageTurnId && batch.displayAnchor
      ? [{ id: batch.id, created_at: batch.createdAt, anchor: batch.displayAnchor }]
      : []));
  const replyCalls = useMemo(() => JSON.parse(replyCallSignature) as ReplyCallAnchor[], [replyCallSignature]);
  const { read: readCalls, markRead: markCallsRead } = useReadCalls(conversationId, callRuns);
  const [openCall, setOpenCall] = useState<{ seatId: string; callId?: string; nonce: number } | null>(null);
  const callFocus = useRef(0);
  const [layoutWideEnough, setLayoutWideEnough] = useState(false);
  const layoutRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    const syncWidth = (width: number) => {
      if (document.hidden || width <= 0) return;
      const wide = width >= CALL_PANEL_DOCK_WIDTH;
      setLayoutWideEnough((prev) => (prev === wide ? prev : wide));
    };
    const observer = new ResizeObserver(([entry]) => syncWidth(entry.contentRect.width));
    observer.observe(node);
    const onVisibilityChange = () => {
      if (!document.hidden) syncWidth(node.getBoundingClientRect().width || node.clientWidth);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);
  // Whatever an open collaborator panel shows counts as read.
  useEffect(() => {
    if (!openCall || !readCalls) return;
    const unread = (callRuns ?? []).filter(
      (run) => run.seat_id === openCall.seatId && hasCallResult(run) && !readCalls.has(run.id),
    );
    if (unread.length) markCallsRead(unread.map((run) => run.id));
  }, [openCall, callRuns, readCalls, markCallsRead]);
  const [older, setOlder] = useState<ConversationTurn[]>([]);
  const [olderScope, setOlderScope] = useState(messageScope);
  const [end, setEnd] = useState(false);
  const [editing, setEditing] = useState<ConversationTurn | null>(null);
  const editController = useRef<ConversationEditController | null>(null);
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [antigravityReloginOpen, setAntigravityReloginOpen] = useState(false);
  useEffect(() => { setAntigravityReloginOpen(false); }, [conversationId]);
  const [agentSwitchOpen, setAgentSwitchOpen] = useState(false);
  useEffect(() => { setAgentSwitchOpen(false); }, [conversationId]);
  const [rewinding, setRewinding] = useState<ConversationTurn | null>(null);
  const [contextRequest, setContextRequest] = useState(0);
  const [newContext, setNewContext] = useState(false);
  const [contextUnavailableCode, setContextUnavailableCode] = useState<string>();
  const [optimisticActive, setOptimisticActive] = useState<string | null>(null);
  // A sent message shows at once; the confirmed turn takes its place once loaded.
  const [pendingSend, setPendingSend] = useState<{
    key: string;
    conversationId: string;
    text: string;
    attachments: ChatAttachment[];
    attachmentCount: number;
    at: string;
    turnId?: string;
    /** Collaborator capsules written in this message, shown before their calls are listed. */
    calls?: CallSegmentSource[];
  } | null>(null);
  const [acknowledgedSubmission, setAcknowledgedSubmission] = useState<{
    id: string;
    text: string;
    attachmentIds: string[];
  } | null>(null);
  const action = useAction();
  const sendCheck = useAction();
  const [missingSendId, setMissingSendId] = useState<string>();
  const more = useAction();
  const quick = useAction();
  // Model, effort and Claude-mode saves only apply to the next turn: while one is in flight the
  // composer keeps its focus and text and only sending waits, so the box never visibly flickers.
  const settingsSaving = quick.busy === 'model' || quick.busy === 'claude_modes' || quick.busy === 'codex_modes';
  const versionAction = useAction();
  const [branchingTurnId, setBranchingTurnId] = useState<string | null>(null);
  const interjectionAction = useAction();
  const savedIntents = useStore(intents);
  const uncertainInterjectionIntents = savedIntents.filter(
    (intent) =>
      intent.method === 'conversations.interject' &&
      intent.error &&
      field<string>(intent.params as Record<string, unknown>, 'conversation_id') === conversationId,
  );
  const versionIntents = conversationEditIntents(savedIntents, conversationId);
  // Edit-and-resend loads the message into the main composer under its own draft key,
  // so leaving the edit restores whatever the owner was typing before.
  const discardEditDraft = (turnId: string) => {
    const key = conversationEditDraftKey(conversationId, turnId);
    seedComposerDraft(project.id, key, '');
    discardAttachmentDraft(project.id, key);
  };
  const startEdit = (turn: ConversationTurn) => {
    if (editing && editing.id !== turn.id) discardEditDraft(editing.id);
    seedComposerDraft(project.id, conversationEditDraftKey(conversationId, turn.id),
      conversationEditSeedText(savedIntents, conversationId, turn));
    // Original files and images go back into the composer tray as ready attachments.
    seedAttachmentDraft(project.id, conversationEditDraftKey(conversationId, turn.id),
      conversationEditSeedAttachments(savedIntents, conversationId, turn));
    // The log rewinds to the moment before this message was sent; keep the reader at its end.
    stayAtBottom.current = true;
    setJumpVisible(false);
    setJumpFresh(false);
    setDockedPlan(null);
    setEditing(turn);
    focusComposer();
  };
  const endEdit = () => {
    if (editing) discardEditDraft(editing.id);
    editController.current = null;
    stayAtBottom.current = true;
    setEditing(null);
    focusComposer();
  };
  const permissionIntents = savedIntents.filter(
    (intent) =>
      intent.method === 'conversations.update' &&
      intent.error &&
      (intent.params as { conversation_id?: string }).conversation_id === conversationId &&
      !!(intent.params as { settings?: { authorization?: { permission_mode?: string } } }).settings
        ?.authorization?.permission_mode,
  );
  const unresolved = savedIntents.find(
    (intent) =>
      intent.method === 'conversations.send' &&
      field<string>(intent.params as Record<string, unknown>, 'conversation_id') === conversationId,
  );
  const unconfirmedSend = unresolved?.error ? unresolved : undefined;
  const pendingInterjection = useRef<{
    id: string;
    text: string;
    attachmentIds: string[];
    scope: string;
  } | null>(null);
  const observedDeliveries = useRef(new Set<string>());
  const messageLog = useRef<HTMLDivElement>(null);
  const logMenu = useContextMenuState();
  const chatPane = useRef<HTMLElement>(null);
  const chatFoot = useRef<HTMLDivElement>(null);
  const rebuildRequest = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      rebuildRequest.current?.abort();
      rebuildRequest.current = null;
    },
    [conversationId],
  );
  const stayAtBottom = useRef(true);
  const autoScrolling = useRef(false);
  const programmaticPinRef = useRef<number | null>(null);
  const lastScrollTop = useRef(0);
  const lastScrollDistance = useRef(0);
  const prevScrollScope = useRef(messageScope);
  const prevMessageScope = useRef(messageScope);
  const [jumpVisible, setJumpVisible] = useState(false);
  const [jumpFresh, setJumpFresh] = useState(false);
  const [dockedPlan, setDockedPlan] = useState<{ sessionId: string; plan: Plan | null } | null>(null);
  const handleLivePlanChange = useCallback((sessionId: string, plan: Plan | null) => {
    setDockedPlan((previous) => {
      if (!plan) {
        if (previous && previous.sessionId !== sessionId) return previous;
        if (previous?.sessionId === sessionId && previous.plan === null) return previous;
        return { sessionId, plan: null };
      }
      if (previous && previous.sessionId === sessionId && samePlan(previous.plan, plan)) return previous;
      return { sessionId, plan };
    });
  }, []);

  const lastTurnCount = useRef(0);
  const restoreScroll = useRef<{ height: number; top: number } | null>(null);
  const pinLogToBottom = (log: HTMLDivElement) => {
    const maxTop = Math.max(0, log.scrollHeight - log.clientHeight);
    if (maxTop - log.scrollTop > 1) {
      programmaticPinRef.current = maxTop;
      log.scrollTop = log.scrollHeight;
      // Avoid post-write layout readback while never letting a 0.5-1px CSSOM rounding
      // clamp below maxTop look like an upward scroll on the next scroll event.
      lastScrollTop.current = Math.max(0, maxTop - 1);
      lastScrollDistance.current = 0;
    } else {
      lastScrollTop.current = log.scrollTop;
      lastScrollDistance.current = Math.max(0, maxTop - log.scrollTop);
    }
  };
  const panelDocked = isSplit || layoutWideEnough;
  const callPlace = useRef<{ element: Element; offset: number } | null>(null);
  /** The panel changes the transcript width; someone reading mid-way keeps their place. */
  const showCallPanel = (seatId: string | null, callId?: string) => {
    const log = messageLog.current;
    callPlace.current = null;
    if (log && !stayAtBottom.current) {
      const { top, bottom } = log.getBoundingClientRect();
      // Hold the first block that starts on screen: a long reply's own top may be far above it,
      // and the text between rewraps when the width changes.
      const blocks = [...log.querySelectorAll('.msg-user, .call-entry, .msg-agent, .turn-timeline > *, .md p, .md li, .md pre, .md table')];
      const element = blocks.find((node) => { const box = node.getBoundingClientRect(); return box.top >= top && box.top < bottom; })
        ?? blocks.find((node) => node.getBoundingClientRect().bottom > top + 1);
      if (element) callPlace.current = { element, offset: element.getBoundingClientRect().top - top };
    }
    setOpenCall(seatId ? { seatId, ...(callId ? { callId } : {}), nonce: ++callFocus.current } : null);
  };
  useLayoutEffect(() => {
    const log = messageLog.current;
    const place = callPlace.current;
    callPlace.current = null;
    if (!log || !place?.element.isConnected) return;
    log.scrollTop += place.element.getBoundingClientRect().top - log.getBoundingClientRect().top - place.offset;
    lastScrollTop.current = log.scrollTop;
    lastScrollDistance.current = log.scrollHeight - log.scrollTop - log.clientHeight;
  }, [openCall?.seatId]);
  const turns = useMemo(
    () => mergeTurns(messages.data ?? [], olderScope === messageScope ? older : []),
    [messages.data, older, olderScope, messageScope],
  );
  useStartupPhase('latest_turn', isFocused && !hiddenByMaximize && turns.length > 0, messageLog);
  latestTurnIdsRef.current = turns.map((turn) => turn.id);
  useEffect(() => {
    if (pendingSend?.turnId && turns.some((turn) => turn.id === pendingSend.turnId))
      setPendingSend(null);
  }, [turns, pendingSend]);
  useEffect(() => {
    if (!pendingSwarmSends.length) return;
    const snap = swarmStatusSnapshot.data;
    const coord = snap?.members.find((m) => m.role === 'coordinator' || m.name === 'coordinator');
    let changed = false;
    let shouldReloadForSwarm = false;
    const next: PendingSwarmSend[] = [];
    for (const item of pendingSwarmSends) {
      if (item.conversationId !== conversationId) {
        changed = true;
        continue;
      }
      if (item.status === 'sending') {
        next.push(item);
        continue;
      }
      if (
        item.targetTurnId &&
        item.status !== 'delivered_mid_turn' &&
        turns.some((turn) => turn.id === item.targetTurnId)
      ) {
        changed = true;
        continue;
      }
      const known = new Set(item.knownTurnIds);
      const snapMatches = snap?.swarm.id === item.swarmId;
      const coordDeliveredSeq = snapMatches ? coord?.delivered_seq : undefined;
      const trimmedText = item.text.trim();
      const seqReady =
        item.seq === undefined ||
        coordDeliveredSeq === undefined ||
        coordDeliveredSeq >= item.seq;
      const matchedDispatchTurn =
        item.status !== 'delivered_mid_turn' &&
        seqReady &&
        turns.some(
          (turn) =>
            !known.has(turn.id) &&
            turn.swarm?.swarm_id === item.swarmId &&
            turn.swarm.phase === 'dispatch' &&
            ((item.seq !== undefined &&
              coordDeliveredSeq !== undefined &&
              coordDeliveredSeq >= item.seq) ||
              (trimmedText.length > 0 &&
                (turn.text.trim() === trimmedText ||
                  (trimmedText.length >= 16 && turn.text.includes(trimmedText))))),
        );
      if (matchedDispatchTurn) {
        changed = true;
        continue;
      }
      if (snapMatches && item.status !== 'delivered_mid_turn') {
        const unavailable =
          snap.swarm.status !== 'active' ||
          isSwarmCoordinatorUnavailableState(coord?.member_state);
        if (unavailable) {
          if (item.status !== 'coordinator_unavailable') {
            changed = true;
            next.push({ ...item, status: 'coordinator_unavailable' });
            continue;
          }
        } else if (
          coord?.active_session_id &&
          !known.has(coord.active_session_id) &&
          item.seq !== undefined &&
          coord.delivered_seq >= item.seq
        ) {
          if (turns.some((turn) => turn.id === coord.active_session_id)) {
            changed = true;
            continue;
          }
          if (item.status !== 'dispatched' || item.targetTurnId !== coord.active_session_id) {
            changed = true;
            shouldReloadForSwarm = true;
            next.push({
              ...item,
              status: 'dispatched',
              targetTurnId: coord.active_session_id,
            });
            continue;
          }
        } else if (
          item.seq !== undefined &&
          coord &&
          coord.delivered_seq >= item.seq &&
          (!coord.active_session_id || known.has(coord.active_session_id))
        ) {
          changed = true;
          next.push({
            ...item,
            status: 'delivered_mid_turn',
            ...(coord.active_session_id ? { targetTurnId: coord.active_session_id } : {}),
          });
          continue;
        } else if (item.status === 'coordinator_unavailable') {
          changed = true;
          next.push({ ...item, status: 'queued_on_board' });
          continue;
        }
      }
      next.push(item);
    }
    if (changed) setPendingSwarmSends(next);
    if (shouldReloadForSwarm) reloadForSwarm();
  }, [conversationId, turns, swarmStatusSnapshot.data, pendingSwarmSends, reloadForSwarm]);
  // Use Host-computed extension changes (including skipped unready extensions) directly so
  // compaction turns, unstarted failed turns, edit forks, and pagination stay exact.
  const extensionChangesByTurn = useMemo(() => {
    const changes = new Map<string, TurnExtensionChanges>();
    for (const turn of turns) {
      if (turn.kind === 'compact') continue;
      const recorded = sessionExtensionChanges(turn.session);
      if (recorded) changes.set(turn.id, recorded);
    }
    return changes;
  }, [turns]);
  const resetMessageScope = useEventCallback((scope: string) => {
    rebuildRequest.current?.abort();
    rebuildRequest.current = null;
    setOlder([]);
    setOlderScope(scope);
    setEnd(false);
    more.clear();
    restoreScroll.current = null;
    programmaticPinRef.current = null;
    stayAtBottom.current = true;
    lastScrollTop.current = 0;
    lastScrollDistance.current = 0;
    lastTurnCount.current = turns.length;
    setJumpVisible(false);
    setJumpFresh(false);
    setDockedPlan((previous) => {
      const latest = turns.at(-1);
      return previous && latest?.session?.id === previous.sessionId && ACTIVE.has(latest.status)
        ? previous
        : null;
    });
    pendingInterjection.current = null;
    observedDeliveries.current.clear();
    setAcknowledgedSubmission(null);
    interjectionAction.clear();
  });
  useEffect(() => {
    if (prevMessageScope.current === messageScope) return;
    prevMessageScope.current = messageScope;
    resetMessageScope(messageScope);
  }, [messageScope, resetMessageScope]);
  useEffect(() => setInterjectionReceipts({ scope: receiptScope, items: [] }), [receiptScope]);
  useEffect(() => {
    if (turns.length > lastTurnCount.current && !stayAtBottom.current) {
      setJumpVisible(true);
      setJumpFresh(true);
    }
    lastTurnCount.current = turns.length;
  }, [turns.length]);
  const logReady =
    !!currentConversation &&
    currentConversation.project_id === project.id &&
    !currentConversation.deleted;
  useLayoutEffect(() => {
    if (prevScrollScope.current !== messageScope) {
      prevScrollScope.current = messageScope;
      restoreScroll.current = null;
      programmaticPinRef.current = null;
      stayAtBottom.current = true;
      lastScrollTop.current = 0;
    }
    const log = messageLog.current;
    if (!log) return;
    if (restoreScroll.current) {
      programmaticPinRef.current = null;
      log.scrollTop = log.scrollHeight - restoreScroll.current.height + restoreScroll.current.top;
      lastScrollTop.current = log.scrollTop;
      lastScrollDistance.current = log.scrollHeight - log.scrollTop - log.clientHeight;
      restoreScroll.current = null;
    } else if (stayAtBottom.current) {
      pinLogToBottom(log);
    }
    // Entering or leaving an edit hides or restores the later turns, which also moves the bottom.
    // Only a changed list (new or updated turn, older page, first load) moves the bottom
    // here; growth inside a rendered turn is followed by the ResizeObserver below.
    // Running after every render forced a synchronous layout for unrelated state.
  }, [turns, logReady, messageScope, editing?.id, pendingSwarmSends.length]);
  // Execution steps, code blocks, changes cards and images grow after this component renders;
  // keep a reader who was at the bottom there as the content or viewport settles.
  useEffect(() => {
    const log = messageLog.current;
    const content = log?.firstElementChild;
    if (!log || !content) return;
    const syncBottom = () => {
      if (document.hidden || log.clientWidth === 0 || log.clientHeight === 0) return;
      if (stayAtBottom.current && !restoreScroll.current) pinLogToBottom(log);
    };
    const observer = new ResizeObserver(syncBottom);
    observer.observe(content);
    observer.observe(log);
    return () => observer.disconnect();
  }, [logReady, messageScope]);
  const refreshAfterDispatch = useCoalesced(() => {
    submittedTail.current=null;
    calls.reload();
    interjections.reload();
    onChanged();
  },400);
  const refresh = useEventCallback(() => {
    calls.reload(true);
    conversation.reload(true);
    messages.reload(true);
    interjections.reload(true);
    onChanged();
  });
  /**
   * Model, effort, Claude-mode and permission changes are applied between turns (disabled while a
   * turn is running). Non-permission edits are serialized/coalesced so rapid slider drags or
   * switching effort + fast mode together never race on stale revisions; permission changes never
   * silently rebase.
   */
  const drainQuick = useEventCallback(async () => {
    if (quickDrainingRef.current) return;
    quickDrainingRef.current = true;
    // Settings saves only change the conversation row. Re-read messages, calls and interjections
    // (the expensive part) only when a save failed or a turn started while saving.
    let fullRefresh = false;
    try {
      while (quickQueueRef.current.length > 0) {
        const first = quickQueueRef.current[0]!;
        const nonPermissionBatch = isNonPermissionQuickKind(first.kind);
        const saved = await quick.run(first.kind, async () => {
          while (quickQueueRef.current.length > 0) {
            const head = quickQueueRef.current[0]!;
            if (isNonPermissionQuickKind(head.kind) !== nonPermissionBatch) break;
            quickQueueRef.current = quickQueueRef.current.slice(1);
            const base = latestConversationRef.current;
            if (!base || base.active_session_id || optimisticActive) {
              quickQueueRef.current = [];
              fullRefresh = true;
              break;
            }
            const dshNativePlan =
              nativeControls.data?.functions.plan.implementation === 'native';
            const label =
              head.kind === 'model'
                ? tr('修改模型与推理强度', 'Change model and reasoning effort')
                : head.kind === 'claude_modes' || head.kind === 'codex_modes'
                  ? tr('修改会话模式', 'Change session mode')
                  : tr('修改会话权限', 'Change conversation permissions');
            await updateConversationWithRebase({
              initial: base,
              allowRebase: isNonPermissionQuickKind(head.kind),
              buildParams: (current) =>
                buildConversationUpdateParams(current, head.patch, { dshNativePlan }),
              update: (params) =>
                mutate('conversations.update', params, label, { project_id: project.id }),
              reload: () => read('conversations.get', { conversation_id: base.id }),
              onAccepted: (updated) => {
                latestConversationRef.current = updated;
                setConfirmedVersion(updated);
              },
            });
          }
          return true;
        });
        if (!saved) fullRefresh = true;
      }
    } finally {
      quickDrainingRef.current = false;
      if (fullRefresh) refresh();
      else {
        conversation.reload(true);
        onChanged();
      }
      if (quickQueueRef.current.length > 0 && !quickScheduledRef.current) {
        quickScheduledRef.current = true;
        queueMicrotask(() => {
          quickScheduledRef.current = false;
          void drainQuick();
        });
      }
    }
  });
  const saveQuick = (what: QuickKind, patch: QuickPatch) => {
    if (active || latestConversationRef.current?.active_session_id || optimisticActive) return;
    quickQueueRef.current = enqueueQuickEntry(quickQueueRef.current, { kind: what, patch });
    if (!quickDrainingRef.current && !quickScheduledRef.current) {
      quickScheduledRef.current = true;
      queueMicrotask(() => {
        quickScheduledRef.current = false;
        void drainQuick();
      });
    }
  };
  useVisiblePoll(() => {
    if (activeCallRuns.length) calls.reload();
  }, 2000);
  const questions = useUserQuestions({projectId: project.id, conversationId, refreshKey: managementTick, onChanged: refresh});
  const externalApprovals = useExternalWriteApprovals({
    projectId: project.id,
    conversationId,
    active: !!currentConversation?.active_session_id || !!optimisticActive,
    refreshKey: managementTick,
    onChanged: refresh,
  });
  const jumpToBottom = () => {
    const log = messageLog.current;
    if (!log) return;
    const distance = log.scrollHeight - log.scrollTop - log.clientHeight;
    autoScrolling.current = true;
    const finish = () => {
      autoScrolling.current = false;
      if (messageLog.current && stayAtBottom.current) pinLogToBottom(messageLog.current);
    };
    log.addEventListener('scrollend', finish, { once: true });
    window.setTimeout(finish, 700);
    log.scrollTo({
      top: log.scrollHeight,
      behavior: distance < log.clientHeight * 2 ? 'smooth' : 'auto',
    });
    lastScrollTop.current = log.scrollTop;
    stayAtBottom.current = true;
    setJumpVisible(false);
    setJumpFresh(false);
  };
  useLayoutEffect(() => {
    const foot = chatFoot.current;
    const pane = chatPane.current;
    const log = messageLog.current;
    if (!foot || !pane) return;
    const head = pane.querySelector<HTMLElement>(':scope > .solo-chat-header');
    let lastFootHeight = -1;
    let lastHeadHeight = -1;
    const sync = () => {
      if (document.hidden || pane.clientWidth === 0 || pane.clientHeight === 0 || foot.offsetWidth === 0) return;
      const footHeight = foot.offsetHeight;
      const headHeight = head ? head.offsetHeight : 0;
      if (footHeight === lastFootHeight && headHeight === lastHeadHeight) return;
      if (footHeight !== lastFootHeight) {
        lastFootHeight = footHeight;
        pane.style.setProperty('--chat-foot-h', footHeight + 'px');
      }
      if (headHeight !== lastHeadHeight) {
        lastHeadHeight = headHeight;
        pane.style.setProperty('--chat-head-h', headHeight + 'px');
      }
      if (stayAtBottom.current && !restoreScroll.current && log && log.clientHeight > 0) pinLogToBottom(log);
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(foot);
    if (head) observer.observe(head);
    document.addEventListener('visibilitychange', sync);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', sync);
    };
  }, [conversationId, logReady, turns.length, hostedInTitlebar]);
  const quickError = quick.error;
  const clearQuick = quick.clear;
  useEffect(() => {
    if (
      quickError?.uncertain &&
      quickError.requestId &&
      !savedIntents.some((intent) => intent.requestId === quickError.requestId)
    ) {
      clearQuick();
      refresh();
    }
  }, [savedIntents, quickError, clearQuick, refresh]);
  const versionActionError = versionAction.error;
  const clearVersionAction = versionAction.clear;
  useEffect(() => {
    if (
      versionActionError?.uncertain &&
      versionActionError.requestId &&
      !savedIntents.some((intent) => intent.requestId === versionActionError.requestId)
    ) {
      clearVersionAction();
      refresh();
    }
  }, [savedIntents, versionActionError, clearVersionAction, refresh]);
  const streamSessionId = currentConversation?.active_session_id ?? optimisticActive;
  const [preparationEpoch, setPreparationEpoch] = useState(0);
  const [livePreparation, setLivePreparation] = useState<{
    sessionId: string;
    events: SessionEvent[];
  }>({ sessionId: '', events: [] });
  // Coalesce bursty session.preparation / session.activity SSE events to one React commit per frame.
  const pendingPreparationRef = useRef<{ sessionId: string; events: SessionEvent[] } | null>(null);
  const preparationFlushRef = useRef<{
    raf: number | null;
    timer: ReturnType<typeof setTimeout> | null;
  }>({ raf: null, timer: null });
  const cancelPreparationFlush = useCallback(() => {
    if (preparationFlushRef.current.raf !== null) {
      cancelAnimationFrame(preparationFlushRef.current.raf);
      preparationFlushRef.current.raf = null;
    }
    if (preparationFlushRef.current.timer !== null) {
      clearTimeout(preparationFlushRef.current.timer);
      preparationFlushRef.current.timer = null;
    }
  }, []);
  const flushLivePreparation = useCallback(() => {
    cancelPreparationFlush();
    const pending = pendingPreparationRef.current;
    pendingPreparationRef.current = null;
    if (!pending || !pending.events.length) return;
    setLivePreparation((previous) => {
      const merged = new Map<number, SessionEvent>();
      if (previous.sessionId === pending.sessionId) {
        for (const item of previous.events) merged.set(item.sequence, item);
      }
      for (const item of pending.events) merged.set(item.sequence, item);
      return {
        sessionId: pending.sessionId,
        events: [...merged.values()].sort((a, b) => a.sequence - b.sequence).slice(-100),
      };
    });
  }, [cancelPreparationFlush]);
  const queueLivePreparation = useCallback(
    (event: SessionEvent) => {
      const current = pendingPreparationRef.current;
      if (!current || current.sessionId !== event.session_id) {
        pendingPreparationRef.current = { sessionId: event.session_id, events: [event] };
      } else {
        current.events.push(event);
      }
      if (preparationFlushRef.current.raf === null && preparationFlushRef.current.timer === null) {
        if (typeof requestAnimationFrame === 'function') {
          preparationFlushRef.current.raf = requestAnimationFrame(flushLivePreparation);
        }
        preparationFlushRef.current.timer = setTimeout(flushLivePreparation, 60);
      }
    },
    [flushLivePreparation],
  );
  useEffect(() => {
    return () => {
      cancelPreparationFlush();
      pendingPreparationRef.current = null;
    };
  }, [streamSessionId, cancelPreparationFlush]);
  const preparationHistory = useResource(
    streamSessionId ? `startup-events:${streamSessionId}:${preparationEpoch}` : null,
    (signal) =>
      read('sessions.events', { session_id: streamSessionId!, latest: true, limit: 100 }, signal),
  );
  const preparationEvents = [
    ...new Map(
      [
        ...(preparationHistory.data ?? []),
        ...(livePreparation.sessionId === streamSessionId ? livePreparation.events : []),
      ]
        .filter(
          (event) => event.kind === 'session.preparation' || event.kind === 'session.activity' || codexTransportNotice(event),
        )
        .map((event) => [event.sequence, event]),
    ).values(),
  ];
  useVisiblePoll(() => {
    if (
      streamSessionId ||
      interjectionRecords?.some((item) => ['queued', 'dispatching'].includes(item.status))
    )
      interjections.reload();
  }, 2000);
  const syncInterjectionState = useEventCallback(() => {
    let nextTurnStarted = false;
    for (const item of interjectionRecords ?? []) {
      if (
        item.delivery === 'next_turn' &&
        item.delivered_session_id &&
        !observedDeliveries.current.has(item.delivered_session_id)
      ) {
        observedDeliveries.current.add(item.delivered_session_id);
        nextTurnStarted = true;
      }
    }
    if (nextTurnStarted) {
      conversation.reload(true);
      messages.reload(true);
      onChanged();
    }
    for (const intent of uncertainInterjectionIntents)
      if (
        interjectionRecords?.some(
          (item) => item.id === field<string>(intent.params as Record<string, unknown>, 'id'),
        )
      ) {
        forgetIntent(intent.requestId);
        if (interjectionAction.error?.requestId === intent.requestId) interjectionAction.clear();
      }
    const submitted = pendingInterjection.current;
    if (!submitted || submitted.scope !== messageScope) return;
    const record = interjectionRecords?.find((item) => item.id === submitted.id);
    if (!record) return;
    for (const intent of savedIntents)
      if (
        intent.method === 'conversations.interject' &&
        field<string>(intent.params as Record<string, unknown>, 'id') === record.id
      )
        forgetIntent(intent.requestId);
    if (record.status !== 'rejected') setAcknowledgedSubmission(submitted);
    pendingInterjection.current = null;
    interjectionAction.clear();
  });
  useEffect(() => {
    void interjectionRecords;
    void savedIntents;
    void messageScope;
    void interjectionAction.error;
    syncInterjectionState();
  }, [interjectionRecords, savedIntents, messageScope, interjectionAction.error, syncInterjectionState]);
  const deltaSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const replayUntilSeqRef = useRef(0);
  const openMetaRef = useRef<{ after: number; lastSequence: number } | null>(null);
  const cancelDeltaSync = useCallback(() => {
    if (deltaSyncTimerRef.current !== null) {
      clearTimeout(deltaSyncTimerRef.current);
      deltaSyncTimerRef.current = null;
    }
  }, []);
  useLayoutEffect(() => {
    replayUntilSeqRef.current = 0;
    openMetaRef.current = null;
    if (!streamSessionId) return;
    const unregister = registerSharedSessionStream(streamSessionId);
    return () => {
      cancelDeltaSync();
      replayUntilSeqRef.current = 0;
      openMetaRef.current = null;
      unregister();
      clearLiveStreamOverlay(streamSessionId);
    };
  }, [streamSessionId, cancelDeltaSync]);
  const stream = useEventStream<SessionEvent>(
    streamSessionId ? 'conversation-turn:' + streamSessionId : null,
    (after, signal, onOpen, options) =>
      client.sessionEvents(
        streamSessionId!,
        after,
        signal,
        (metadata) => {
          openMetaRef.current = {
            after,
            lastSequence: metadata?.last_sequence ?? 0,
          };
          onOpen(metadata);
        },
        options,
      ),
    (event) => {
      publishSharedSessionEvent(event.session_id, event);
      if (event.session_id === sentHere.current)
        observeSendTiming(event, event.sequence <= Math.max(openMetaRef.current?.lastSequence ?? 0, replayUntilSeqRef.current));
      if (event.kind === 'session.preparation' || event.kind === 'session.activity' || codexTransportNotice(event))
        queueLivePreparation(event);
      if (isStartupProgress(event)) return;
      const terminal =
        event.kind === 'turn.finished' ||
        /^session\.(succeeded|failed|cancelled|unknown|cleaned_up)$/.test(event.kind);
      // A terminal event settles the optimistic turn even when the conversation
      // resource refresh arrives a little later. This prevents a finished control
      // turn (such as /compact) from leaving the composer in a false "replying" state.
      if (terminal) {
        cancelDeltaSync();
        flushLivePreparation();
        pauseLiveStreamOverlay(event.session_id);
        if (event.session_id === optimisticActive) setOptimisticActive(null);
        sharedFileLocateCache.invalidateMisses(project.id);
        messages.reload(true);
        conversation.reload(true);
        onChanged();
        return;
      }
      if (document.hidden) return;
      const classified = extractLiveTextDelta(event.session_id, event);
      // Anything that is not visible text (tool call, thought, structural frame) ends the current
      // commentary paragraph, so the next chunk reads as its own beat instead of gluing on.
      if (classified.kind !== 'delta') markLiveStreamBoundary(event.session_id);
      if (event.sequence > replayUntilSeqRef.current) {
        if (classified.kind === 'delta') {
          if (event.session_id === sentHere.current && !hiddenByMaximize &&
              (event.payload as {native?:{method?:string}})?.native?.method !== 'item/plan/delta') {
            const timing = sendTiming(event.session_id);
            if (timing && timing.textReceived === undefined) timing.textReceived = Math.round(performance.now() - timing.started);
          }
          const applied = appendLiveStreamDelta(
            event.session_id,
            classified.text,
            classified.messageId,
          );
          if (applied) {
            deltaSyncTimerRef.current ??= setTimeout(() => {
              deltaSyncTimerRef.current = null;
              reloadMessagesTail();
            }, 450);
          } else {
            cancelDeltaSync();
            reloadMessagesTail();
          }
        } else if (classified.kind === 'structural') {
          cancelDeltaSync();
          pauseLiveStreamOverlay(event.session_id);
          reloadMessagesTail();
        }
      }
      if (
        event.kind.startsWith('session.') ||
        (event.kind === 'native.event' &&
          (event.payload as { native?: { method?: string } })?.native?.method ===
            'crossnode/nativeControlState')
      ) {
        conversation.reload(false);
      }
    },
    () => {
      const meta = openMetaRef.current;
      if (streamSessionId && meta && meta.lastSequence > meta.after) {
        replayUntilSeqRef.current = Math.max(replayUntilSeqRef.current, meta.lastSequence);
        pauseLiveStreamOverlay(streamSessionId);
      }
      reloadCurrentMessages(true);
      conversation.reload(true);
    },
    () => {
      cancelDeltaSync();
      replayUntilSeqRef.current = 0;
      openMetaRef.current = null;
      if (streamSessionId) {
        clearLiveStreamOverlay(streamSessionId);
        notifySharedSessionStreamReset(streamSessionId);
      }
      cancelPreparationFlush();
      pendingPreparationRef.current = null;
      setLivePreparation({ sessionId: '', events: [] });
      setPreparationEpoch((value) => value + 1);
      messages.reload(true);
      conversation.reload(true);
    },
  );
  useEffect(() => {
    if (streamSessionId) setSharedSessionStreamStatus(streamSessionId, stream.status);
  }, [streamSessionId, stream.status]);
  const reloadCallsNow = calls.reload;
  const reloadMessagesNow = messages.reload;
  const reloadConversationNow = conversation.reload;
  const lastVisibleReloadAtRef = useRef(0);
  useEffect(() => {
    const visible = () => {
      if (document.hidden) return;
      const now = Date.now();
      if (now - lastVisibleReloadAtRef.current < 1000) return;
      lastVisibleReloadAtRef.current = now;
      reloadCallsNow(true);
      reloadMessagesNow(true);
      reloadConversationNow(true);
    };
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('focus', visible);
    return () => {
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('focus', visible);
    };
  }, [reloadMessagesNow, reloadConversationNow, reloadCallsNow]);
  useVisiblePoll(() => {
    if (messages.data?.some((turn) => turn.assistant_output?.rebuilding)) {
      messages.reload(true);
    } else if (!rebuildRequest.current) {
      // Older loaded pages are outside the live resource's newest page. Refresh one
      // row at a time using its next known turn as the existing exclusive cursor.
      const index = turns.findIndex((turn) => turn.assistant_output?.rebuilding);
      const next = index >= 0 ? turns[index + 1] : undefined;
      if (next) {
        const scope = messageScopeRef.current;
        const controller = new AbortController();
        rebuildRequest.current = controller;
        void read(
          'conversations.messages',
          { conversation_id: conversationId, before: next.id, limit: 1 },
          controller.signal,
        )
          .then((page) => {
            if (controller.signal.aborted || messageScopeRef.current !== scope) return;
            const fresh = new Map(page.map((turn) => [turn.id, turn]));
            setOlder((current) => current.map((turn) => fresh.get(turn.id) ?? turn));
          })
          .catch(() => {
            /* The original text remains visible; the next visible poll can retry. */
          })
          .finally(() => {
            if (rebuildRequest.current === controller) rebuildRequest.current = null;
          });
      }
    }
    if (['waiting', 'preparing'].includes(currentConversation?.background_resume_state?.state ?? '')) {
      // Command completion is not an active Agent turn, so there may be no SSE
      // to subscribe to. Keep a bounded visible-only fallback for missed notices.
      conversation.reload();
      messages.reload();
      return;
    }
    if (streamSessionId && stream.status === 'live' && !messages.error && !conversation.error)
      return;
    if (
      currentConversation?.active_session_id ||
      optimisticActive ||
      unresolved ||
      versionIntents.length
    )
      refresh();
  }, 2000);
  const acknowledgeMainSend = useCallback((turn: ConversationTurn) => {
    setAcknowledgedSubmission({
      id: turn.id,
      text: turn.text,
      attachmentIds: turn.attachments.map(attachment => attachment.artifact_id),
    });
    setNewContext(false);
    setContextUnavailableCode(undefined);
  }, []);
  const actionError = action.error;
  const actionErrorRequestId = actionError?.requestId;
  const clearAction = action.clear;
  const sendCheckErrorRequestId = sendCheck.error?.requestId;
  const clearSendCheck = sendCheck.clear;
  const confirmObservedSend = useCallback((intent: Intent, turn: ConversationTurn) => {
    if (!intents.get().some(saved => saved.requestId === intent.requestId && saved.error)) return;
    acknowledgeMainSend(turn);
    forgetIntent(intent.requestId);
    if (actionErrorRequestId === intent.requestId) clearAction();
    if (sendCheckErrorRequestId === intent.requestId) clearSendCheck();
  }, [acknowledgeMainSend, actionErrorRequestId, clearAction, sendCheckErrorRequestId, clearSendCheck]);
  useEffect(() => {
    if (!unconfirmedSend) return;
    const id = field<string>(unconfirmedSend.params as Record<string, unknown>, 'id');
    const observed = turns.find(turn => turn.id === id && turn.conversation_id === conversationId);
    if (observed) confirmObservedSend(unconfirmedSend, observed);
  }, [turns, unconfirmedSend, conversationId, confirmObservedSend]);
  const checkOriginalSend = (intent: Intent) => {
    setMissingSendId(undefined);
    const scope = receiptScope;
    void sendCheck.run('check-send', async () => {
      const id = field<string>(intent.params as Record<string, unknown>, 'id');
      if (!id) throw new ApiError('INVALID_REQUEST', tr('原请求缺少消息编号。', 'The original request has no message ID.'), null, false);
      const [observed] = await read('conversations.messages', {
        conversation_id: conversationId,
        turn_id: id,
      }, AbortSignal.timeout(10_000));
      if (receiptScopeRef.current !== scope) return;
      if (observed?.id === id && observed.conversation_id === conversationId) confirmObservedSend(intent, observed);
      else if (intents.get().some(saved => saved.requestId === intent.requestId && saved.error))
        setMissingSendId(intent.requestId);
      refresh();
    });
  };
  const retryOriginalSend = (intent: Intent) => {
    const scope = receiptScope;
    setMissingSendId(undefined);
    if (action.error?.requestId === intent.requestId) action.clear();
    void sendCheck.run('retry-send', async () => {
      try {
        const sent = await replayIntent(intent) as Data<'conversations.send'>;
        if (receiptScopeRef.current !== scope) return;
        acknowledgeMainSend(sent.turn);
        setOptimisticActive(sent.conversation.active_session_id);
        const swarmDelivery = readSwarmMainChatDelivery(sent);
        if (swarmDelivery) {
          const baselineIds = latestTurnIdsRef.current;
          const retryParams =
            intent.params && typeof intent.params === 'object'
              ? (intent.params as { text?: unknown; attachments?: unknown[] })
              : undefined;
          const retryText = typeof retryParams?.text === 'string' ? retryParams.text : '';
          const retryAttachmentCount = Array.isArray(retryParams?.attachments)
            ? retryParams.attachments.length
            : 0;
          const deliveredOnExistingTurn =
            swarmDelivery.status === 'dispatched' &&
            Boolean(swarmDelivery.turn_id && baselineIds.includes(swarmDelivery.turn_id));
          if (swarmDelivery.status !== 'dispatched' || deliveredOnExistingTurn) {
            const knownIds = new Set(baselineIds);
            if (sent.turn?.id) knownIds.add(sent.turn.id);
            setPendingSwarmSends((current) => [
              ...current.filter((item) => item.conversationId === sent.conversation.id),
              {
                key: newId('swretry'),
                conversationId: sent.conversation.id,
                swarmId: swarmDelivery.swarm_id,
                text: retryText,
                attachments: [],
                attachmentCount: retryAttachmentCount,
                at: new Date().toISOString(),
                status: deliveredOnExistingTurn ? 'delivered_mid_turn' : swarmDelivery.status,
                ...(swarmDelivery.seq !== undefined ? { seq: swarmDelivery.seq } : {}),
                ...(swarmDelivery.turn_id ? { targetTurnId: swarmDelivery.turn_id } : {}),
                knownTurnIds: [...knownIds],
              },
            ]);
          }
          conversationSwarm.reload();
          reloadSwarmStatus();
        }
        refresh();
      } catch (error) {
        if (receiptScopeRef.current !== scope) return;
        if (error instanceof ApiError && requiresNewContextForError(error.code)) setContextUnavailableCode(error.code);
        throw error;
      }
    });
  };
  useEffect(() => {
    if (requiresNewContextForError(action.error?.code)) setContextUnavailableCode(action.error?.code);
  }, [action.error]);
  useEffect(() => {
    const current = currentConversation;
    if (
      current &&
      optimisticActive &&
      !current.active_session_id &&
      (current.last_session_id === optimisticActive ||
        messages.data?.some((turn) => turn.id === optimisticActive && !ACTIVE.has(turn.status)) ||
        (!!current.last_session_id &&
          current.last_session_id !== optimisticActive &&
          messages.data?.some((turn) => turn.id === current.last_session_id)))
    )
      setOptimisticActive(null);
    if (current && !current.active_session_id && !unresolved && actionError?.uncertain)
      clearAction();
  }, [currentConversation, messages.data, optimisticActive, unresolved, actionError, clearAction]);
  const loadMore = () => {
    if (fillingPreview) return;
    const first = turns[0];
    if (!first) return;
    const scope = messageScopeRef.current;
    void more.run('more', async () => {
      const page = await read('conversations.messages', {
        conversation_id: conversationId,
        before: first.id,
        limit: PAGE,
      });
      if (messageScopeRef.current !== scope) return;
      if (messageLog.current)
        restoreScroll.current = {
          height: messageLog.current.scrollHeight,
          top: messageLog.current.scrollTop,
        };
      setOlder((previous) => [...page, ...previous]);
      if (page.length < PAGE) setEnd(true);
    });
  };
  const loadMoreStable = useEventCallback(loadMore);
  const pendingHistoryJump = useStore(historyJumpStore);
  const historyJumpAttemptsRef = useRef<{ nonce: number; count: number }>({ nonce: 0, count: 0 });
  useEffect(() => {
    if (!pendingHistoryJump || pendingHistoryJump.conversationId !== conversationId) return;
    if (pendingHistoryJump.boardSeq != null) {
      if (openSwarmPanel) openSwarmPanel();
      return;
    }
    const targetTurnId = pendingHistoryJump.turnId;
    if (!targetTurnId) {
      consumeHistoryJump(pendingHistoryJump.nonce);
      return;
    }
    if (!messages.data || fillingPreview) return;
    const safeTurnId = targetTurnId.replace(/["\\]/g, '\\$&');
    const el = messageLog.current?.querySelector<HTMLElement>(`[data-turn-id="${safeTurnId}"]`);
    if (el) {
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      el.classList.add('history-jump-highlight');
      const timer = window.setTimeout(() => el.classList.remove('history-jump-highlight'), 2400);
      consumeHistoryJump(pendingHistoryJump.nonce);
      return () => window.clearTimeout(timer);
    }
    if (historyJumpAttemptsRef.current.nonce !== pendingHistoryJump.nonce) {
      historyJumpAttemptsRef.current = { nonce: pendingHistoryJump.nonce, count: 0 };
    }
    if (!end && turns.length > 0 && !more.busy && historyJumpAttemptsRef.current.count < 12) {
      historyJumpAttemptsRef.current.count += 1;
      loadMoreStable();
      return;
    }
    if (end || historyJumpAttemptsRef.current.count >= 12) {
      consumeHistoryJump(pendingHistoryJump.nonce);
    }
  }, [pendingHistoryJump, conversationId, openSwarmPanel, messages.data, fillingPreview, turns, end, more.busy, loadMoreStable]);
  // Placeholder states keep the pane's frame so the narrow-screen list toggle stays reachable.
  const placeholder = (body: ReactNode) => (
    <section
      className="panel chat-pane chat-pane-empty"
      aria-label={tr('聊天详情', 'Chat details')}
    >
      {hostedInTitlebar ? (
        <TitlebarCenterPortal>
          <div className="app-titlebar-center-inner">
            <div className="app-titlebar-center-lead">{listToggle}</div>
            <div className="app-titlebar-drag-spacer" aria-hidden="true" />
          </div>
        </TitlebarCenterPortal>
      ) : !isSplit ? (
        <div className="panel-head">{listToggle}</div>
      ) : (
        <div className="panel-head split-pane-placeholder-head">
          <span className="split-pane-placeholder-title">{project.name}</span>
          {paneActions}
        </div>
      )}
      <div className="panel-body">{body}</div>
    </section>
  );
  const active = !!currentConversation?.active_session_id || !!optimisticActive;
  // Usage-limit auto-continue: snapshot from the conversation merged with live management events.
  const usageLimitState = useConversationUsageLimitState(currentConversation);
  const usageLimitDocked =
    !!usageLimitState && !active && !currentConversation?.archived && !currentConversation?.deleted;
  const sentHere = useRef<string | null>(null);
  const latestTurn = messages.data?.at(-1);
  useEffect(() => {
    if (!latestTurn || latestTurn.id !== sentHere.current || !latestTurn.assistant_text) return;
    sentHere.current = null;
    const timing = sendTiming(latestTurn.id);
    if (timing && !document.hidden && !hiddenByMaximize)
      timing.rendered = Math.round(performance.now() - timing.started);
  }, [latestTurn, hiddenByMaximize]);
  const currentTurn =
    !active || latestTurn?.session?.id === streamSessionId || latestTurn?.id === streamSessionId
      ? latestTurn
      : undefined;
  const turnIdsKey = turns.map(turn => turn.id).join('\n');
  const visibleInterjections = useMemo(() => {
    const turnIds = new Set(turnIdsKey.split('\n'));
    return interjectionRecords.filter(
      item => !(item.delivery === 'next_turn' && item.delivered_session_id && turnIds.has(item.delivered_session_id)),
    );
  }, [turnIdsKey, interjectionRecords]);
  const { replyParts, queuedInterjections, settledTranscriptInterjections } = useMemo(() => {
    const replyParts = new Map(turns.map(turn => {
      const cached = replyPartsCache.get(turn);
      if (cached && cached.items === visibleInterjections && cached.questions === questions.records && cached.calls === replyCalls)
        return [turn.id, cached.value] as const;
      const goal = turn.goal;
      const running = ACTIVE.has(turn.status);
      const value = replyTimelineParts({
        text: goal ? goalReplyText(turn.assistant_text, goal.report_tag, running) : turn.assistant_text,
        output: isEmptyPrelaunchConfigurationRejection(turn) ? undefined
          : goal ? goalReplyOutput(turn.assistant_output, goal.report_tag, running) : turn.assistant_output,
        anchors: turn.output_truncated ? [] : turn.input_anchors,
        items: turn.goal ? [] : visibleInterjections,
        sessionId: turn.id,
        questions: questions.records,
        calls: replyCalls,
      });
      replyPartsCache.set(turn, { items: visibleInterjections, questions: questions.records, calls: replyCalls, value });
      return [turn.id, value] as const;
    }));
    const inlinedIds = renderedInterjectionIds(replyParts.values());
    const remaining = visibleInterjections.filter(item => !inlinedIds.has(item.id));
    // Queued/pending follow-ups dock above the composer like CCD instead of sitting mid-turn;
    // once read into the active turn they move into `replyParts`, or start a new turn after settlement.
    const queuedStatuses = new Set(['queued', 'dispatching', 'paused']);
    return {
      replyParts,
      queuedInterjections: remaining.filter(item => queuedStatuses.has(item.status)),
      settledTranscriptInterjections: remaining.filter(item => !queuedStatuses.has(item.status)),
    };
  }, [turns, visibleInterjections, questions.records, replyCalls]);
  const boundCheckoutId =
    currentConversation?.checkout_id && currentConversation.checkout_id !== 'primary'
      ? currentConversation.checkout_id
      : null;
  const onWorkspaceResolvedRef = useRef(onWorkspaceResolved);
  onWorkspaceResolvedRef.current = onWorkspaceResolved;
  useEffect(() => {
    if (!currentConversation) return;
    onWorkspaceResolvedRef.current?.(boundCheckoutId);
  }, [currentConversation, boundCheckoutId]);
  const paneNeedsAttention =
    questions.records.some((question) => question.status === 'pending') ||
    externalApprovals.records.some((approval) => approval.approval_state === 'pending') ||
    currentConversation?.attention === 'input' ||
    currentConversation?.attention === 'failed';
  const onAttentionChangeRef = useRef(onAttentionChange);
  onAttentionChangeRef.current = onAttentionChange;
  useEffect(() => {
    onAttentionChangeRef.current?.(paneNeedsAttention);
  }, [paneNeedsAttention]);
  const boundWorkspaces = useResource(
    boundCheckoutId ? 'worktrees:' + project.id : null,
    (signal) => read('workspaces.list', { project_id: project.id }, signal),
  );
  const boundWorkspace = boundCheckoutId
    ? (boundWorkspaces.data?.find((w) => w.id === boundCheckoutId) ?? null)
    : null;
  const worktreeRemoved = !!boundCheckoutId && !!boundWorkspaces.data && !boundWorkspace;
  const boundWorktreeChanges = useResource(
    boundCheckoutId &&
      boundWorkspace &&
      (boundWorkspace.status === 'ready' || boundWorkspace.status === 'ready_degraded')
      ? `wt-chip-changes:${project.id}:${boundCheckoutId}`
      : null,
    (signal) =>
      read('workspaces.changes', { project_id: project.id, workspace_id: boundCheckoutId! }, signal),
  );
  useOnChange(() => {
    if (boundCheckoutId && boundWorkspace) boundWorktreeChanges.reload();
  }, [managementTick, projectTick, currentConversation?.last_session_id, currentConversation?.status]);
  const [worktreeDialogOpen, setWorktreeDialogOpen] = useState(false);
  const [pickedWantWorktree, setPickedWantWorktree] = useState<boolean | undefined>(undefined);
  const [worktreeOptions, setWorktreeOptions] = useState<PendingWorktreeOptions>({
    branchName: '',
    baseRef: '',
  });
  useEffect(() => {
    setPickedWantWorktree(undefined);
    setWorktreeOptions({ branchName: '', baseRef: '' });
    setWorktreeDialogOpen(false);
  }, [conversationId]);
  const canToggleWorktree =
    !boundCheckoutId &&
    turns.length === 0 && !currentConversation?.turn_count &&
    !active &&
    !currentConversation?.archived &&
    !currentConversation?.deleted;
  const worktreePolicy = useResource(
    canToggleWorktree ? 'worktree-policy:' + project.id : null,
    (signal) => read('workspaces.policy.get', { project_id: project.id }, signal),
  );
  const gitSummary = useResource(
    canToggleWorktree ? 'git-summary:' + project.id : null,
    (signal) => read('git.summary', { project_id: project.id, refresh: false }, signal),
  );
  const wtAvailability = worktreeAvailability(gitSummary.data);
  const wantWorktree =
    canToggleWorktree && wtAvailability.available
      ? (pickedWantWorktree ?? worktreePolicy.data?.default_work_location === 'new_worktree')
      : false;
  const registerOverviewHost = browserTools?.registerOverviewHost;
  const openOverviewWorktreeDialog = useCallback(() => setWorktreeDialogOpen(true), []);
  // The sidebar's compact button runs the same /compact command the composer offers.
  const overviewCompactRunRef = useRef<OverviewCompactRun | null>(null);
  const [overviewCompactState, setOverviewCompactState] = useState<OverviewCompactState>({
    available: false,
    disabled: true,
  });
  const runOverviewCompact = useCallback<OverviewCompactRun>((options) => overviewCompactRunRef.current?.(options), []);
  const overviewCompact = useMemo(
    () =>
      overviewCompactState.available
        ? { disabled: overviewCompactState.disabled, run: runOverviewCompact }
        : null,
    [overviewCompactState, runOverviewCompact],
  );
  const overviewPermMode = currentConversation
    ? permissionModeOf(currentConversation.settings.authorization)
    : 'default';
  const overviewReadOnly = Boolean(
    currentConversation?.archived || currentConversation?.deleted || overviewPermMode === 'read_only',
  );
  const overviewReadOnlyReason = currentConversation?.deleted
    ? tr('会话已删除', 'Conversation deleted')
    : currentConversation?.archived
      ? tr('已归档会话为只读', 'Archived conversation is read-only')
      : overviewPermMode === 'read_only'
        ? tr('当前会话处于只读权限模式', 'Current conversation is in read-only mode')
        : null;
  // The sidebar's auto-compact threshold reads the live conversation, so the saver stays stable.
  const saveOverviewAutoCompact = useCallback(
    async (next: OverviewAutoCompactOption) => {
      const current = latestConversationRef.current;
      if (!current) return;
      await mutate(
        'conversations.update',
        {
          conversation_id: current.id,
          expected_revision: current.revision,
          runtime_options: { ...current.runtime_options, auto_compact: next },
        },
        tr('自动压缩', 'Auto-compact'),
        { project_id: project.id },
      );
    },
    [project.id],
  );
  const overviewAutoCompactOption = currentConversation?.runtime_options.auto_compact ?? null;
  const overviewAutoCompact = useMemo(
    () =>
      currentConversation
        ? { option: overviewAutoCompactOption, disabled: overviewReadOnly, save: saveOverviewAutoCompact }
        : null,
    [currentConversation, overviewAutoCompactOption, overviewReadOnly, saveOverviewAutoCompact],
  );
  // The sidebar plan mirrors the docked composer plan; it renders nothing without items.
  const overviewPlan = dockedPlan?.plan ?? null;
  const swarmWorking = Boolean(
    (currentConversation?.swarm_activity?.working_members ?? 0) > 0 ||
      swarmStatusSnapshot.data?.members.some((member) =>
        ['spawning', 'queued', 'working'].includes(member.member_state),
      ),
  );
  const overviewActive = active || swarmWorking;
  const planLive = conversationPlanLive(
    active, conversationSwarm.swarm, swarmStatusSnapshot.data, currentConversation?.swarm_activity,
  );
  const swarmChangesStamp = swarmHostId
    ? `${swarmHostId}:${swarmHostStatus ?? ''}:${swarmTick}:${swarmStatusSnapshot.data?.swarm.board_head_seq ?? 0}:${swarmWorking ? 1 : 0}`
    : '';
  const overviewRefreshKey = `${managementTick}:${currentConversation?.last_session_id ?? ''}:${currentConversation?.status ?? ''}:${currentConversation?.revision ?? 0}${swarmChangesStamp ? `:${swarmChangesStamp}` : ''}`;
  const overviewProvider = currentConversation?.agent_profile?.provider ?? null;
  const overviewModel = currentConversation?.runtime_options.model ?? null;
  const overviewProfileId = currentConversation?.agent_profile_id ?? null;
  const overviewExtIds = currentConversation?.settings.extension_ids;
  const overviewDisabledExtIds = currentConversation?.settings.disabled_extension_ids;
  // A new conversation keeps the sidebar closed until the first message goes out.
  const overviewStarted = Boolean(currentConversation?.last_session_id || turns.length > 0 || pendingSend);
  useEffect(() => {
    if (!registerOverviewHost) return;
    registerOverviewHost({
      project,
      conversationId,
      workspaceId: boundCheckoutId,
      boundWorkspace,
      worktreeRemoved,
      provider: overviewProvider,
      model: overviewModel,
      agentProfileId: overviewProfileId,
      extensionIds: overviewExtIds,
      disabledExtensionIds: overviewDisabledExtIds,
      active: overviewActive,
      readOnly: overviewReadOnly,
      readOnlyReason: overviewReadOnlyReason,
      refreshKey: overviewRefreshKey,
      onOpenWorktreeDialog: boundCheckoutId ? openOverviewWorktreeDialog : undefined,
      compact: overviewCompact,
      started: overviewStarted,
      plan: overviewPlan,
      planLive,
      autoCompact: overviewAutoCompact,
    });
    return () => registerOverviewHost(null);
  }, [
    registerOverviewHost,
    project,
    conversationId,
    boundCheckoutId,
    boundWorkspace,
    worktreeRemoved,
    overviewProvider,
    overviewModel,
    overviewProfileId,
    overviewExtIds,
    overviewDisabledExtIds,
    overviewActive,
    overviewReadOnly,
    overviewReadOnlyReason,
    overviewRefreshKey,
    openOverviewWorktreeDialog,
    overviewCompact,
    overviewStarted,
    overviewPlan,
    planLive,
    overviewAutoCompact,
  ]);
  const turnNavItems = useMemo<TurnNavItem[]>(() => {
    void chatLocale;
    const cut = editing ? turns.findIndex((turn) => turn.id === editing.id) : -1;
    const list = cut >= 0 ? turns.slice(0, cut) : turns;
    const result: TurnNavItem[] = [];
    for (const turn of list) {
      if (
        turn.kind === 'compact' ||
        turn.background_resume ||
        turn.approval_resume ||
        shouldHideSwarmUserBubble(turn)
      ) {
        continue;
      }
      const running = ACTIVE.has(turn.status);
      let cached = turnNavPreviewCache.get(turn);
      if (!cached || cached.locale !== chatLocale) {
        const rawText = turn.goal
          ? turn.goal.round_number === 1
            ? turn.goal.objective
            : tr('继续目标 · 第 ', 'Continue goal · Turn ') +
              turn.goal.round_number +
              tr(' 轮', ' turns')
          : turn.text;
        const attachments =
          (turn as ConversationTurn & { attachments?: ChatAttachment[] }).attachments?.length ?? 0;
        const rawReply = turn.goal
          ? goalReplyText(turn.assistant_text, turn.goal.report_tag, running)
          : turn.assistant_text;
        cached = {
          locale: chatLocale,
          preview: formatTurnNavPreview(rawText, attachments, {
            attachment: (count) =>
              tr(`[${count} 个附件]`, count === 1 ? '[1 attachment]' : `[${count} attachments]`),
            empty: tr('（空消息）', '(Empty message)'),
          }),
          replyPreview: formatTurnNavReplyPreview(rawReply),
        };
        turnNavPreviewCache.set(turn, cached);
      }
      result.push({
        id: turn.id,
        index: result.length + 1,
        preview: cached.preview,
        replyPreview: cached.replyPreview,
        createdAt: turn.created_at,
        running,
        failed: turn.status === 'failed' || turn.status === 'unknown',
      });
    }
    return result;
  }, [turns, editing, chatLocale]);
  const resolveTurnNavElement = useCallback((container: HTMLElement, id: string) => {
    const safeId = id.replace(/["\\]/g, '\\$&');
    return container.querySelector<HTMLElement>(`[data-turn-id="${safeId}"]`);
  }, []);
  const detailMounted = Boolean(
    currentConversation &&
      currentConversation.project_id === project.id &&
      !currentConversation.deleted,
  );
  const { activeId: activeTurnNavId, lockActive: lockActiveTurnNav } = useTurnNavActiveId({
    containerRef: messageLog,
    paneRef: chatPane,
    items: turnNavItems,
    resolveElement: resolveTurnNavElement,
    scopeKey: messageScope,
    mounted: detailMounted,
  });
  const turnHighlightCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => turnHighlightCleanupRef.current?.(), [messageScope]);
  const jumpToTurn = useCallback(
    (turnId: string) => {
      const log = messageLog.current;
      if (!log) return;
      const target = resolveTurnNavElement(log, turnId);
      if (!target) return;
      lockActiveTurnNav(turnId);
      autoScrolling.current = false;
      programmaticPinRef.current = null;
      stayAtBottom.current = false;
      lastScrollTop.current = log.scrollTop;
      lastScrollDistance.current = log.scrollHeight - log.scrollTop - log.clientHeight;
      const headRaw = chatPane.current
        ? getComputedStyle(chatPane.current).getPropertyValue('--chat-head-h').trim()
        : '0';
      const headInset = Number.parseFloat(headRaw) || 0;
      scrollTurnIntoView({
        container: log,
        target,
        headInset,
        highlightCleanupRef: turnHighlightCleanupRef,
      });
    },
    [lockActiveTurnNav, resolveTurnNavElement],
  );
  // Keep queued-edit hooks above early returns so hook order stays unconditional.
  const [queuedEditRequest, setQueuedEditRequest] = useState<{ id: string; nonce: number } | null>(null);
  const [composerSeedNonce, setComposerSeedNonce] = useState(0);
  // Sending (or prefilling) a suggestion retires the bar for that turn immediately.
  const [dismissedNextStepsTurnId, setDismissedNextStepsTurnId] = useState<string | null>(null);
  useEffect(() => {
    setQueuedEditRequest(null);
  }, [conversationId]);
  const currentQueueLabel = queueWaitLabel(
    latestTurn?.session?.scheduling,
    tr('等待资源', 'Waiting for resources'),
  );
  const recordedActivity = currentTurn
    ? conversationActivity(currentTurn, currentQueueLabel, preparationEvents)
    : null;
  // The elapsed timer lives in a child. Recompute the status once even if the stream stays silent.
  const expiresAt = recordedActivity?.noticeExpiresAt;
  const [, refreshActivity] = useState(0);
  useEffect(() => {
    if (expiresAt === undefined) return;
    const timer = window.setTimeout(() => refreshActivity(n => n + 1), Math.max(0, expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expiresAt]);
  if (!currentConversation)
    return placeholder(
      conversation.error ? (
        <ErrorNote error={conversation.error} onRetry={conversation.reload} />
      ) : (
        <StartupStage label={tr('正在读取会话', 'Loading conversation')} compact />
      ),
    );
  const c = currentConversation;
  if (c.project_id !== project.id)
    return placeholder(
      <Notice title={tr('此会话不属于当前项目', 'This conversation belongs to another project')} />,
    );
  if (c.deleted)
    return placeholder(
      <Notice title={tr('会话已删除', 'Conversation deleted')}>
        {tr('项目文件和执行记录仍然保留。', 'Project files and execution records are kept.')}
      </Notice>,
    );
  const agentName = c.agent_profile?.name ?? c.agent_profile_id;
  const unavailable = !c.agent_profile || !!c.agent_profile.archived_at;
  const reloadProfile = latestTurn?.error?.code === 'NATIVE_CONFIG_CHANGED' &&
    latestTurn.conversation_id === c.id && latestTurn.status === 'failed' && !unavailable && !c.archived && !c.deleted
    ? availableProfiles.find(p => p.id === c.agent_profile_id && p.provider === 'codex' && !p.archived_at)
    : undefined;
  /** Same Agent and settings, optionally in a fresh isolated worktree. */
  const createSiblingConversation = c.agent_profile
    ? async (workLocation?: 'new_worktree') => {
        const latestProfile = await read('agent_profiles.get', { id: c.agent_profile_id }).catch(
          () => c.agent_profile!,
        );
        const resolvedLocation =
          workLocation ??
          ((await read('workspaces.policy.get', { project_id: project.id }).catch(() => undefined))
            ?.default_work_location === 'new_worktree'
            ? 'new_worktree'
            : undefined);
        const created = await mutate(
          'conversations.create',
          {
            id: newId('chat'),
            project_id: project.id,
            agent_profile_id: latestProfile.id,
            expected_profile_revision: latestProfile.revision,
            ...(c.runtime_options ? { runtime_options: c.runtime_options } : {}),
            settings: {
              ...c.settings,
              work_mode: 'default',
              expected_extensions_hash: undefined,
            },
            ...(resolvedLocation ? { work_location: { kind: resolvedLocation } } : {}),
          },
          resolvedLocation
            ? tr('在新工作树创建会话', 'Create conversation in a new worktree')
            : tr('创建会话', 'Create conversation'),
          { project_id: project.id },
        );
        recordRecentAgentChoice(latestProfile.id);
        onChanged();
        go({ view: 'sessions', item: created.id });
        return true;
      }
    : undefined;
  const stripActivity =
    currentTurn && recordedActivity
      ? currentTurn.timing?.response_completed_at &&
        !currentTurn.timing.cleanup_pending &&
        !['failed', 'unknown', 'cancelled', 'cancelling'].includes(currentTurn.status)
        ? { phase: 'idle', label: tr('回复完成', 'Reply complete'), tone: 'ended' as const }
        : recordedActivity
      : !active && !messages.data && (c.turn_count ?? 0) > 0 && c.status !== 'unknown'
        ? { phase: 'idle', label: tr('回复完成', 'Reply complete'), tone: 'ended' as const }
        : {
            phase: active ? 'starting' : 'idle',
            label: active ? tr('启动中', 'Starting') : tr('待命', 'Standby'),
            tone: active ? ('active' as const) : ('muted' as const),
          };
  const observedActivity =
    conversation.error || messages.error
      ? {
          phase: 'unknown',
          label: tr('状态待更新', 'Status awaiting update'),
          tone: 'unknown' as const,
        }
      : unavailable
        ? {
            phase: 'blocked',
            label: tr('档案不可用', 'Profile unavailable'),
            tone: 'wait' as const,
          }
        : c.status === 'unknown'
          ? {
              phase: 'unknown',
              label: tr('结果未确认', 'Outcome unconfirmed'),
              tone: 'unknown' as const,
            }
          : !active && c.background_resume_state?.state === 'waiting'
            ? {
                phase: 'waiting_dependency',
                label: tr('等待后台命令', 'Waiting for background commands'),
                tone: 'wait' as const,
              }
            : !active && c.background_resume_state?.state === 'preparing'
              ? {
                  phase: 'starting',
                  label: tr('正在继续处理', 'Resuming'),
                  tone: 'active' as const,
                }
              : usageLimitDocked && (usageLimitState?.state === 'scheduled' || usageLimitState?.state === 'ready')
                ? {
                    phase: 'waiting_usage_limit',
                    label: tr('等待额度重置后继续', 'Waiting for usage limit reset'),
                    tone: 'wait' as const,
                  }
                : !active && swarmCoordinatorActivity && stripActivity.phase === 'idle'
                  ? swarmCoordinatorActivity
                  : stripActivity;
  const activityPresence: Record<string, PresenceState> = {
    idle: 'standby',
    queued: 'queued',
    starting: 'starting',
    waiting_approval: 'waiting_approval',
    waiting_dependency: 'waiting_dependency',
    waiting_usage_limit: 'stale',
    connecting_node: 'starting',
    preparing_runtime: 'starting',
    preparing_bridge: 'starting',
    forking_session: 'starting',
    starting_cli: 'starting',
    initializing_agent: 'starting',
    validating_message: 'starting',
    configuring_permissions: 'starting',
    restoring_session: 'starting',
    submitting_message: 'starting',
    reusing_runtime: 'starting',
    waiting_model: 'working',
    finishing: 'standby',
    cancelling: 'working',
    failed: 'failed',
    cancelled: 'cancelled',
    unknown: 'unknown',
    blocked: 'blocked',
  };
  const stripMirrorsSwarm = 'presence' in observedActivity;
  const stripPresence =
    'presence' in observedActivity
      ? observedActivity.presence
      : (activityPresence[observedActivity.phase] ?? 'working');
  const latestError = conversationContextError(c.id, latestTurn);
  const { needsNewContext, retryableConfiguration } = contextContinuationState({
    status: c.status,
    unavailable: !!contextUnavailableCode,
    unavailableErrorCode: contextUnavailableCode,
    errorCode: action.error?.code,
    latestErrorCode: latestError,
    nativeForkPending: c.native_fork_pending,
    contextRecovery: c.context_recovery,
  });
  const editBlockReason = active
    ? tr('请等待当前回复和收尾结束。', 'Wait for the current reply and cleanup to finish.')
    : c.status === 'unknown'
      ? tr('请先核对结果未确认的执行。', 'Reconcile unconfirmed executions first.')
      : unavailable
        ? tr('Agent 档案不可用。', 'Agent profile unavailable.')
        : !!action.busy || !!quick.busy || !!versionAction.busy
            ? tr('请等待当前操作完成。', 'Wait for the current operation to finish.')
            : unresolved ||
                versionIntents.length ||
                action.error?.uncertain ||
                quick.error?.uncertain ||
                permissionIntents.length
              ? tr('请先核对尚未确认的操作。', 'Reconcile unconfirmed operations first.')
              : null;
  const returnDraftToComposer = (draft: string) => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    const draftKey = 'conversation:' + c.id;
    const existing = readComposerDraft(project.id, draftKey);
    const merged = existing.trim() ? existing + '\n' + trimmed : trimmed;
    seedComposerDraft(project.id, draftKey, merged);
    setComposerSeedNonce((value) => value + 1);
  };
  const pauseInterjection = async (id: string): Promise<QueuedActionOutcome> => {
    const outcome = await interjectionAction.run<QueuedActionOutcome>(id + ':pause', async () => {
      try {
        const updated = await mutate(
          'conversations.interjection.pause',
          { conversation_id: c.id, id },
          tr('暂停排队消息', 'Pause queued message'),
          { project_id: project.id },
        );
        rememberInterjection(updated);
        refresh();
        return 'ok';
      } catch (caught) {
        if (toApiError(caught).code === 'BUSY') {
          refresh();
          return 'busy';
        }
        throw caught;
      }
    });
    return outcome ?? 'failed';
  };
  const editInterjection = async (input: QueuedEditInput): Promise<QueuedActionOutcome> => {
    const outcome = await interjectionAction.run<QueuedActionOutcome>(input.id + ':edit', async () => {
      try {
        const updated = await mutate(
          'conversations.interjection.edit',
          {
            conversation_id: c.id,
            id: input.id,
            text: input.text,
            ...(input.removeAttachmentIds.length
              ? { remove_attachment_ids: input.removeAttachmentIds }
              : {}),
            // Keep paused when immediately sending so drain cannot race with send_now.
            resume: input.sendNow ? false : input.resume,
          },
          tr('保存排队消息', 'Save queued message'),
          { project_id: project.id },
        );
        rememberInterjection(updated);
        if (input.sendNow) {
          const sentNow = await mutate(
            'conversations.interjection.send_now',
            { conversation_id: c.id, id: input.id, interrupt_if_unsteerable: false },
            tr('立即发送排队消息', 'Send queued message now'),
            { project_id: project.id },
          );
          rememberInterjection(sentNow);
        }
        refresh();
        return 'ok';
      } catch (caught) {
        if (toApiError(caught).code === 'BUSY') {
          refresh();
          return 'busy';
        }
        throw caught;
      }
    });
    return outcome ?? 'failed';
  };
  const sendNowInterjection = (id: string) => {
    void interjectionAction.run(id + ':send_now', async () => {
      const updated = await mutate(
        'conversations.interjection.send_now',
        { conversation_id: c.id, id, interrupt_if_unsteerable: false },
        tr('立即发送排队消息', 'Send queued message now'),
        { project_id: project.id },
      );
      rememberInterjection(updated);
      refresh();
    });
  };
  const lastEditableQueued = findLastEditableInterjection(queuedInterjections);
  const editLastQueued = () => {
    if (!lastEditableQueued) return;
    setQueuedEditRequest((current) => ({
      id: lastEditableQueued.id,
      nonce: (current?.nonce ?? 0) + 1,
    }));
  };
  const renderInterjections = (items: Data<'conversations.interjections'>, compact = false) => (
    <ConversationInterjections
      items={items}
      compact={compact}
      projectId={project.id}
      provider={c.agent_profile?.provider}
      busyId={interjectionAction.busy}
      disabled={unavailable || !!versionAction.busy}
      onReload={() => interjections.reload(true)}
      onCancel={(id) =>
        void interjectionAction.run(id + ':cancel', async () => {
          const updated = await mutate(
            'conversations.interjection.cancel',
            { conversation_id: c.id, id },
            tr('取消排队消息', 'Cancel queued message'),
            { project_id: project.id },
          );
          rememberInterjection(updated);
          refresh();
        })
      }
      onResume={(id) =>
        void interjectionAction.run(id + ':resume', async () => {
          const updated = await mutate(
            'conversations.interjection.resume',
            { conversation_id: c.id, id },
            tr('继续发送排队消息', 'Resume queued message'),
            { project_id: project.id },
          );
          rememberInterjection(updated);
          refresh();
        })
      }
      onPause={pauseInterjection}
      onEdit={editInterjection}
      onSendNow={sendNowInterjection}
      onReturnToComposer={returnDraftToComposer}
      editRequest={compact ? queuedEditRequest : null}
    />
  );
  const callList = calls.data?.calls ?? [];
  const audience = audienceMembers(calls.data?.seats ?? [], callList, availableProfiles, readCalls, openCall?.seatId);
  const openSeat = openCall ? calls.data?.seats.find((seat) => seat.id === openCall.seatId) : undefined;
  const panelMember = openSeat ? audienceMember(openSeat, callList, availableProfiles, readCalls) : null;
  const panelCalls = panelMember ? callList.filter((run) => run.seat_id === panelMember.seat.id) : [];
  const panelLast = panelCalls.at(-1);
  const callProfile = (seat: AudienceMember['seat']) =>
    availableProfiles.find((item) => item.id === seat.agent_profile_id && !item.archived_at);
  /** A new call to this collaborator with the settings of its last one. */
  const seatDraft = (seat: AudienceMember['seat']): CallSeatDraft | null => {
    const profile = callProfile(seat);
    if (!profile) return null;
    const last = callList.filter((run) => run.seat_id === seat.id).at(-1);
    return {
      key: newId('callseat'),
      profile,
      model: last?.runtime_options.model ?? null,
      modelProvider: last?.runtime_options.model_provider ?? null,
      effort: last?.runtime_options.reasoning_effort ?? null,
      permissionMode: (last?.permission_mode ?? 'auto') as CallSeatDraft['permissionMode'],
      text: '',
      reusesContext: true,
    };
  };
  /** Back into the composer, where model, permission and files can be changed before sending. */
  const inviteFromAudience = (member: AudienceMember) => {
    if (!panelDocked) setOpenCall(null);
    const existing = callSeats.find((seat) => seat.profile.id === member.seat.agent_profile_id);
    if (existing) {
      focusComposer(existing.key);
      return;
    }
    const draft = seatDraft(member.seat);
    if (!draft) {
      toast(tr('该 Agent 档案不可用', 'This agent profile is unavailable'), 'bad');
      return;
    }
    setCallSeats((current) => [...current, draft]);
    focusComposer(draft.key);
  };
  /** A figure opens its panel, on an unopened result if there is one; pressing it again closes. */
  const openAudienceSeat = (member: AudienceMember) => {
    if (openCall?.seatId === member.seat.id) {
      showCallPanel(null);
      return;
    }
    const unread = readCalls
      ? callList.find((run) => run.seat_id === member.seat.id && hasCallResult(run) && !readCalls.has(run.id))
      : undefined;
    showCallPanel(member.seat.id, (unread ?? member.activeCall)?.id);
  };
  const dismissFromAudience = (member: AudienceMember) => {
    if (openCall?.seatId === member.seat.id) showCallPanel(null);
    void callAction
      .run('dismiss:' + member.seat.id, () =>
        mutate(
          'conversations.calls.dismiss_seat',
          { conversation_id: c.id, seat_id: member.seat.id },
          tr('请离观众席', 'Remove from audience'),
          { project_id: project.id },
        ),
      )
      .finally(() => calls.reload(true));
  };
  const audienceProps = {
    members: audience,
    calls: callList,
    conversationId: c.id,
    disabled: c.archived || c.deleted || !!callAction.busy,
    onOpenSeat: openAudienceSeat,
    openSeatId: openCall?.seatId,
    onDismiss: dismissFromAudience,
    onOpenCall: () => setCallPickerOpen(true),
    theme: audienceTheme(c.agent_profile?.provider),
    reserveExtra: !isSplit && panelMember && panelDocked ? CALL_PANEL_WIDTH : 0,
    suppressReserve: isSplit,
  };
  /**
   * Sends each capsule's own text to its agent; each runs in its own sidecar. `messageTurnId` names
   * the main turn sent along with them. A follow-up from the panel leaves the composer and the
   * reading position alone.
   */
  const dispatchCallBatch = async (
    seats: CallSeatDraft[],
    options: { messageTurnId?: string; fromPanel?: boolean } = {},
  ): Promise<boolean> => {
    if (!seats.length) return true;
    const dispatchedKeys = seats.map((seat) => seat.key);
    const sentCalls = await (options.fromPanel ? followAction : callAction).run('send', () =>
      mutate(
        'conversations.calls.send',
        {
          conversation_id: c.id,
          batch_id: newId('callbatch'),
          ...(options.messageTurnId ? { message_turn_id: options.messageTurnId } : {}),
          calls: seats.map((seat) => {
            const runtimeOptions = {
              ...(seat.model ? { model: seat.model } : {}),
              ...(seat.modelProvider ? { model_provider: seat.modelProvider } : {}),
              ...(seat.effort ? { reasoning_effort: seat.effort } : {}),
            };
            return {
              id: newId('callrun'),
              idempotency_key: newId('callkey'),
              agent_profile_id: seat.profile.id,
              expected_profile_revision: seat.profile.revision,
              ...(Object.keys(runtimeOptions).length ? { runtime_options: runtimeOptions } : {}),
              permission_mode: seat.permissionMode,
              full_access_confirmed: seat.permissionMode === 'full_access',
              text: seat.text.trim(),
              ...(seat.attachmentIds?.length
                ? { attachments: seat.attachmentIds.map((artifact_id) => ({ artifact_id })) }
                : {}),
            };
          }),
        },
        tr('召唤协作 Agent', 'Call collaborator agents'),
        { project_id: project.id },
      ),
    );
    if (!sentCalls) return false;
    if (!options.fromPanel) {
      discardCallSeatAttachments(dispatchedKeys);
      const dispatchedSet = new Set(dispatchedKeys);
      setCallSeats((current) => current.filter((seat) => !dispatchedSet.has(seat.key)));
      setCallPickerOpen(false);
      stayAtBottom.current = true;
    }
    calls.reload(true);
    onChanged();
    return true;
  };
  const followUpCall = async (member: AudienceMember, text: string) => {
    if (c.archived || c.deleted || versionIntents.length || versionAction.busy || versionAction.error?.uncertain) {
      toast(tr('请先处理会话版本操作，再继续追问', 'Finish the pending version change before asking again'), 'bad');
      return false;
    }
    const draft = seatDraft(member.seat);
    return !!draft && dispatchCallBatch([{ ...draft, text }], { fromPanel: true });
  };
  const stopCall = (call: CallRun) =>
    void callAction
      .run('stop-' + call.id, () =>
        mutate(
          'conversations.calls.cancel',
          { conversation_id: c.id, call_id: call.id },
          tr('停止协作任务', 'Stop collaborator task'),
          { project_id: project.id },
        ),
      )
      .then((res) => res && calls.reload(true));
  const setCallIncluded = (call: CallRun, included: boolean) =>
    void callAction
      .run('toggle-' + call.id, () =>
        mutate(
          'conversations.calls.set_included',
          { conversation_id: c.id, call_id: call.id, included },
          tr('更新上下文同步设置', 'Update context sync'),
          { project_id: project.id },
        ),
      )
      .then((res) => res && calls.reload(true));
  /** Scrolls the transcript to where a call was sent from, and stops following the bottom. */
  const showCallOrigin = (call: CallRun) => {
    const log = messageLog.current;
    const entry = log?.querySelector<HTMLElement>(`.call-entry[data-call-id="${CSS.escape(call.id)}"]`);
    if (!log || !entry) {
      toast(tr('发起处不在当前显示的消息里', 'That call is not among the messages on screen'), 'bad');
      return;
    }
    if (!panelDocked) setOpenCall(null);
    stayAtBottom.current = false;
    autoScrolling.current = false;
    programmaticPinRef.current = null;
    requestAnimationFrame(() => {
      const offset = entry.getBoundingClientRect().top - log.getBoundingClientRect().top;
      log.scrollTo({ top: log.scrollTop + offset - Math.max(0, (log.clientHeight - entry.offsetHeight) / 2), behavior: 'smooth' });
      entry.dataset.callFlash = '1';
      window.setTimeout(() => delete entry.dataset.callFlash, 1700);
    });
  };
  /** Shows a message at once; `turnId` is the turn it will become. */
  const showPendingMessage = (
    targetId: string,
    turn: { turnId: string; calls?: CallSegmentSource[] },
    text: string,
    attachmentCount: number,
    sentAttachments?: ChatAttachment[],
  ) => {
    const key = newId('pending');
    setPendingSend({
      key,
      conversationId: targetId,
      text,
      attachments: sentAttachments ?? [],
      attachmentCount,
      at: new Date().toISOString(),
      ...turn,
    });
    stayAtBottom.current = true;
    return key;
  };
  /** How a capsule reads inside the message before its call is listed. */
  const seatSegment = (seat: CallSeatDraft): CallSegmentSource => ({
    id: seat.key,
    agent_name: seat.profile.name,
    provider: seat.profile.provider,
    text: seat.text.trim(),
    attachments: [],
    runtime_options: {
      ...(seat.model ? { model: seat.model } : {}),
      ...(seat.effort ? { reasoning_effort: seat.effort } : {}),
    } as CallSegmentSource['runtime_options'],
  });
  const sendNewMainTurn = async (
    text: string,
    attachmentIds: string[],
    conversationOverride?: Conversation,
    sentAttachments?: ChatAttachment[],
    /** Set when collaborator calls sent just before already name this turn. */
    named?: { turnId: string; calls: CallSegmentSource[] },
    submittedAt?: number,
  ): Promise<boolean> => {
    const target = conversationOverride ?? c;
    const id = named?.turnId ?? newId('session');
    if (submittedAt !== undefined) markSendClick(id,submittedAt);
    sentHere.current = id;
    const baselineTurnIds = [...latestTurnIdsRef.current];
    const pendingKey = showPendingMessage(target.id, { turnId: id, calls: named?.calls }, text, attachmentIds.length, sentAttachments);
    // The Host resolves the turn's extensions itself: changes apply from this turn on, and one
    // that is not ready yet is skipped rather than blocking the message.
    const sent = await action.run('send', async () => {
      const attachWorktree =
        !conversationOverride &&
        !boundCheckoutId &&
        turns.length === 0 &&
        wantWorktree;
      return mutate(
        'conversations.send',
        {
          conversation_id: target.id,
          id,
          expected_revision: target.revision,
          text,
          idempotency_key: newId('turn'),
          ...(newContext ? { new_context: true } : {}),
          ...(attachWorktree
            ? {
                work_location: {
                  kind: 'new_worktree' as const,
                  ...(worktreeOptions.branchName.trim()
                    ? { branch_name: worktreeOptions.branchName.trim() }
                    : {}),
                  ...(worktreeOptions.baseRef.trim()
                    ? { base_ref: worktreeOptions.baseRef.trim() }
                    : {}),
                },
              }
            : {}),
          settings: target.settings,
          ...(attachmentIds.length
            ? {
                attachments: attachmentIds.map((artifact_id) => ({ artifact_id })),
              }
            : {}),
        },
        tr('发送消息', 'Send message'),
        { project_id: project.id },
      );
    });
    if (!sent) {
      setPendingSend((current) => (current?.key === pendingKey ? null : current));
      return false;
    }
    const swarmDelivery = readSwarmMainChatDelivery(sent);
    if (swarmDelivery) {
      const deliveredOnExistingTurn =
        swarmDelivery.status === 'dispatched' &&
        Boolean(swarmDelivery.turn_id && baselineTurnIds.includes(swarmDelivery.turn_id));
      if (swarmDelivery.status === 'dispatched' && !deliveredOnExistingTurn) {
        if (swarmDelivery.turn_id && swarmDelivery.turn_id !== id) {
          setPendingSend((current) =>
            current?.key === pendingKey ? { ...current, turnId: swarmDelivery.turn_id } : current,
          );
        }
      } else {
        setPendingSend((current) => (current?.key === pendingKey ? null : current));
        const knownIds = new Set(baselineTurnIds);
        if (sent.turn?.id) knownIds.add(sent.turn.id);
        setPendingSwarmSends((current) => [
          ...current.filter((item) => item.conversationId === target.id),
          {
            key: pendingKey,
            conversationId: target.id,
            swarmId: swarmDelivery.swarm_id,
            text,
            attachments: sentAttachments ?? [],
            attachmentCount: attachmentIds.length,
            at: new Date().toISOString(),
            status: deliveredOnExistingTurn ? 'delivered_mid_turn' : swarmDelivery.status,
            ...(swarmDelivery.seq !== undefined ? { seq: swarmDelivery.seq } : {}),
            ...(swarmDelivery.turn_id ? { targetTurnId: swarmDelivery.turn_id } : {}),
            knownTurnIds: [...knownIds],
          },
        ]);
      }
      conversationSwarm.reload();
      reloadSwarmStatus();
    }
    setConfirmedVersion(sent.conversation);
    setOptimisticActive(sent.conversation.active_session_id);
    setPickedWantWorktree(undefined);
    setWorktreeOptions({ branchName: '', baseRef: '' });
    if (sent.conversation.checkout_id !== 'primary') boundWorkspaces.reload();
    setNewContext(false);
    setContextUnavailableCode(undefined);
    stayAtBottom.current = true;
    const previous=messagesLast.current;
    if (!swarmDelivery && !conversationOverride && !named && !newContext &&
        previous?.scope===messageScope && messageScopeRef.current===messageScope &&
        sent.turn?.id===id && sent.conversation.id===conversationId &&
        sent.conversation.active_session_id===id && sent.conversation.last_session_id===id &&
        sent.conversation.branch_id===target.branch_id && sent.conversation.turn_count===target.turn_count+1 &&
        (previous.rows.at(-1)?.id??null)===target.last_session_id && !messagesFull.current) {
      if (previous.rows.length>=PAGE && olderScope===messageScope && (older.length || more.busy)) {
        const overflow=previous.rows.slice(0,previous.rows.length-PAGE+1);
        setOlder(old=>[...old,...overflow.filter(turn=>!old.some(x=>x.id===turn.id))]);
      }
      messagesLast.current={scope:messageScope,rows:[...previous.rows,sent.turn].slice(-PAGE)};
      submittedTail.current={scope:messageScope,id};
      reloadMessagesTail(true);
      refreshAfterDispatch();
    } else refresh();
    return true;
  };
  const continueInMainChat = async () => {
    if (
      active ||
      unavailable ||
      (needsNewContext && !newContext) ||
      unresolved ||
      versionIntents.length ||
      versionAction.busy ||
      versionAction.error?.uncertain ||
      action.error?.uncertain
    )
      return;
    await sendNewMainTurn(
      tr(
        '请结合以上协作 Agent 的输出继续处理。',
        'Please continue based on the collaborator outputs above.',
      ),
      [],
    );
  };
  // While a message is being edited the log shows the conversation as it was before that
  // message was sent: the message itself and everything after it step aside until the
  // edit is sent (new version) or cancelled (restored).
  const editIndex = editing ? turns.findIndex((turn) => turn.id === editing.id) : -1;
  const visibleTurns = editIndex >= 0 ? turns.slice(0, editIndex) : turns;
  const latestVisibleTurn = visibleTurns.at(-1);
  const turnProvider = (turn: ConversationTurn) => turn.session?.provider ?? c.agent_profile?.provider;
  const turnSettling = (turn: ConversationTurn) =>
    ACTIVE.has(turn.status) || !!turn.timing?.cleanup_pending || turn.status === 'unknown';
  const latestHeadOnlyTurnIdByNativeSession = new Map<string, string>();
  for (const item of visibleTurns) {
    const provider = turnProvider(item);
    if (
      (provider === 'antigravity' || provider === 'grok') &&
      item.session?.native_session_id &&
      item.session.result?.model_started !== false
    ) {
      latestHeadOnlyTurnIdByNativeSession.set(`${provider}:${item.session.native_session_id}`, item.id);
    }
  }
  const headOnlyBranchBlocked = (turn: ConversationTurn) => {
    const provider = turnProvider(turn);
    if (provider !== 'antigravity' && provider !== 'grok') return false;
    const nativeId = turn.session?.native_session_id;
    if (!nativeId) return true;
    return latestHeadOnlyTurnIdByNativeSession.get(`${provider}:${nativeId}`) !== turn.id;
  };
  const branchDisabledFor = (turn: ConversationTurn) =>
    headOnlyBranchBlocked(turn) || !!editBlockReason || !!branchingTurnId || turnSettling(turn);
  const branchHintFor = (turn: ConversationTurn) => {
    const provider = turnProvider(turn);
    return branchingTurnId
      ? tr('正在创建分支会话，请稍候…', 'Creating branch conversation, please wait…')
      : headOnlyBranchBlocked(turn)
        ? turn.session?.native_session_id
          ? provider === 'grok'
            ? tr(
                'Grok 仅支持从当前原生会话的最新一轮之后分支。',
                'Grok only supports branching after the latest turn of the current native session.',
              )
            : tr(
                'Antigravity 仅支持从当前原生会话的最新一轮之后分支（需 agy ≥ 1.5.23）。',
                'Antigravity only supports branching after the latest turn of the current native session (requires agy ≥ 1.5.23).',
              )
          : provider === 'grok'
            ? tr(
                '这一轮尚未生成可分支的 Grok 原生上下文。',
                'This turn does not have a branchable Grok native context yet.',
              )
            : tr(
                '这一轮尚未生成可分支的 Antigravity 原生上下文。',
                'This turn does not have a branchable Antigravity native context yet.',
              )
        : (editBlockReason ??
          (turn.status === 'unknown'
            ? tr('请先核对这次执行结果。', 'Reconcile this execution first.')
            : tr('执行结束后可以分支。', 'You can branch after the execution finishes.')));
  };
  const branchFrom = async (turn: ConversationTurn) => {
    if (branchingTurnId) return;
    setBranchingTurnId(turn.id);
    try {
      await versionAction.run('branch', async () => {
        const fork = await mutate(
          'conversations.fork',
          {
            conversation_id: c.id,
            expected_revision: c.revision,
            turn_id: turn.id,
          },
          tr('从这里分支', 'Branch from here'),
          { project_id: project.id },
        );
        if (onNavigateConversation) {
          onNavigateConversation(fork.id);
        } else {
          window.location.hash = href({
            project: project.id,
            view: 'sessions',
            item: fork.id,
          });
        }
        toast(tr('已创建分支会话', 'Branch conversation created'), 'ok');
      });
    } catch (error) {
      toast(
        error instanceof Error
          ? error.message
          : tr('创建分支失败', 'Could not create branch'),
        'bad',
      );
    } finally {
      setBranchingTurnId((current) => (current === turn.id ? null : current));
    }
  };
  const userTextOf = (turn: ConversationTurn) =>
    turn.goal
      ? turn.goal.round_number === 1
        ? turn.goal.objective
        : tr('继续目标 · 第 ', 'Continue goal · Turn ') + turn.goal.round_number + tr(' 轮', ' turns')
      : turn.text;
  /**
   * One context menu for the log: selected text, a message, or the log's empty space. Rows with
   * menus of their own (files, links, images, code blocks, tool calls) handle theirs first.
   */
  const openLogMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.shiftKey) return;
    const log = messageLog.current;
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (!log || !target || target.closest('input, textarea, select, [contenteditable="true"]')) return;
    const anchor = menuAnchor(event, target);
    const copy = (text: string, done: string) => () =>
      void copyText(text).then(() => toast(done, 'ok'));
    const quoteIcon = <Icon name="quote" size={16} />;
    const turnEl = target.closest<HTMLElement>('[data-turn-id]');
    const turn = turnEl ? visibleTurns.find((item) => item.id === turnEl.dataset.turnId) : undefined;

    const hit = selectionAt(anchor.x, anchor.y, log);
    if (hit) {
      event.preventDefault();
      const capture = captureMessageSelection(log)?.capture;
      const quoteItems: ContextMenuItem[] = capture && quoteInteractive ? [
        { id: 'quote', label: tr('引用到输入框', 'Quote in message'), icon: quoteIcon, shortcut: shortcut('Mod+L'),
          onSelect: () => { window.getSelection()?.removeAllRanges(); handleQuoteSelection(capture); } },
        ...(openSideQuestionPanel ? [{ id: 'side', label: tr('旁路提问', 'Side Question'),
          icon: <Icon name="sideQuestion" size={16} />, shortcut: shortcut('Mod+E'),
          onSelect: () => { window.getSelection()?.removeAllRanges(); handleSideQuestionSelection(capture); } }] : []),
      ] : [];
      logMenu.open(anchor, target, {
        label: tr('选中文字', 'Selected text'),
        header: {
          title: tr('选中文字', 'Selected text'),
          meta: tr('{0} 字', '{0} characters', { 0: [...hit.text.trim()].length }),
          preview: '“' + quoteInlinePreview(hit.text, 40) + '”',
        },
        groups: [
          [{ id: 'copy', label: tr('复制', 'Copy'), icon: <Icon name="copy" size={16} />, shortcut: shortcut('Mod+C'),
            onSelect: copy(hit.text, tr('已复制', 'Copied')) }],
          quoteItems,
        ],
      });
      return;
    }

    // A message is its bubble; the row's empty width beside it is the log's empty space.
    const bubble = target.closest<HTMLElement>('.msg-user-bubble');
    const userEl = bubble?.closest<HTMLElement>('.msg-user') ?? null;
    if (bubble && userEl && !(turn && userEl.parentElement === turnEl)) {
      // A message sent mid-reply (or one still sending): its own text, no turn actions.
      event.preventDefault();
      const text = bubble.innerText.trim();
      logMenu.open(anchor, target, {
        label: tr('你的消息', 'Your message'),
        header: { title: tr('你的消息', 'Your message'), preview: quoteInlinePreview(text, 40) || undefined },
        groups: [[
          { id: 'copy', label: tr('复制', 'Copy'), icon: <Icon name="copy" size={16} />, disabled: !text,
            onSelect: copy(text, tr('已复制', 'Copied')) },
          ...(quoteInteractive && text ? [{ id: 'quote', label: tr('引用到输入框', 'Quote in message'), icon: quoteIcon,
            onSelect: () => handleQuoteSelection({ text, ...(turn ? { turnId: turn.id } : {}), role: 'user' as const }) }] : []),
        ]],
      }, userEl);
      return;
    }
    if (turn && userEl) {
      event.preventDefault();
      const text = userTextOf(turn);
      const editReason = editBlockReason ??
        (turn.status === 'unknown' ? tr('请先核对这次执行结果。', 'Reconcile this execution first.') : undefined);
      const editDisabled = !!editBlockReason || turnSettling(turn);
      logMenu.open(anchor, target, {
        label: tr('你的消息', 'Your message'),
        header: { title: tr('你的消息', 'Your message'), meta: clock(turn.created_at), preview: quoteInlinePreview(text, 40) },
        groups: [
          [
            { id: 'copy', label: tr('复制', 'Copy'), icon: <Icon name="copy" size={16} />,
              onSelect: copy(text, tr('已复制', 'Copied')) },
            ...(quoteInteractive && text.trim() ? [{ id: 'quote', label: tr('引用到输入框', 'Quote in message'), icon: quoteIcon,
              onSelect: () => handleQuoteSelection({ text, turnId: turn.id, role: 'user' }) }] : []),
          ],
          turn.goal ? [] : [
            { id: 'edit', label: tr('编辑并重发', 'Edit and resend'), icon: <Icon name="rename" size={16} />,
              disabled: editDisabled, title: editDisabled ? editReason : undefined, onSelect: () => startEdit(turn) },
            { id: 'rewind', label: tr('回退到这里…', 'Rewind to here…'), icon: <Icon name="rewind" size={16} />,
              danger: true, disabled: editDisabled, title: editDisabled ? editReason : undefined,
              description: tr('这条消息及之后的内容将移出对话', 'Takes this message and what follows out of the conversation'),
              onSelect: () => setRewinding(turn) },
          ],
        ],
      }, userEl);
      return;
    }

    // A reply with recorded work is a timeline of messages and steps; without, a single message.
    const agentEl = target.closest('.msg-user')
      ? null
      : (target.closest<HTMLElement>('.turn-timeline') ?? target.closest<HTMLElement>('.msg-agent'));
    if (turn && agentEl) {
      event.preventDefault();
      const running = ACTIVE.has(turn.status);
      const text = turn.goal
        ? goalReplyText(turn.assistant_text, turn.goal.report_tag, running)
        : turn.assistant_text;
      const feedback = turn.status === 'succeeded' && !turn.timing?.cleanup_pending && !c.deleted && !c.archived
        ? feedbackControl('turn', turn.id, c.agent_profile_id)
        : undefined;
      const branchDisabled = branchDisabledFor(turn);
      const session = turn.session;
      logMenu.open(anchor, target, {
        label: tr('{0} 的回复', 'Reply from {0}', { 0: agentName }),
        header: { title: tr('{0} 的回复', 'Reply from {0}', { 0: agentName }), meta: clock(turn.created_at) },
        groups: [
          [
            { id: 'copy', label: tr('复制回复', 'Copy reply'), icon: <Icon name="copy" size={16} />,
              disabled: !text, onSelect: copy(text, tr('已复制回复', 'Reply copied')) },
            ...(quoteInteractive && text && !running ? [{ id: 'quote', label: tr('引用到输入框', 'Quote in message'), icon: quoteIcon,
              onSelect: () => handleQuoteSelection({ text, turnId: turn.id, role: 'assistant' }) }] : []),
          ],
          [
            { id: 'branch', label: branchingTurnId === turn.id ? tr('正在创建分支…', 'Creating branch…') : tr('从这里分支', 'Branch from here'), icon: <Icon name="branch" size={16} />,
              disabled: branchDisabled, title: branchDisabled ? branchHintFor(turn) : undefined,
              description: branchDisabled ? undefined : tr('新建会话，当前会话保持不变', 'Starts a new conversation; this one stays'),
              onSelect: () => void branchFrom(turn) },
            ...(feedback ? [{ id: 'feedback', label: tr('这轮不错', 'Good reply'), icon: <Icon name="thumbUp" size={16} />,
              checked: feedback.rated, disabled: feedback.busy, onSelect: feedback.onToggle }] : []),
            ...(session ? [{ id: 'records', label: tr('执行记录', 'Execution records'), icon: <Icon name="records" size={16} />,
              onSelect: () => { window.location.hash = href({ project: project.id, view: 'sessions', item: session.id }); } }] : []),
          ],
        ],
      }, agentEl);
      return;
    }

    // Only the log's own empty space (including a message row beside its bubble); notices,
    // cards and forms keep the browser's menu.
    if (target !== log && !target.matches('.chat-column, .stack, .chat-turn') && !target.closest('.msg-user')) return;
    event.preventDefault();
    const link = new URL(href({ project: project.id, view: 'sessions', item: c.id }), location.origin + '/').href;
    logMenu.open(anchor, log, {
      label: tr('会话', 'Conversation'),
      header: { title: tr('会话', 'Conversation'), meta: agentName, preview: c.title || undefined },
      groups: [
        onNew ? [{ id: 'new', label: tr('新建会话', 'New conversation'), icon: <Icon name="plus" size={16} />, onSelect: onNew }] : [],
        [
          { id: 'latest', label: tr('跳到最新', 'Jump to latest'), icon: <Icon name="arrowDown" size={16} />, onSelect: jumpToBottom },
          { id: 'top', label: tr('回到顶部', 'Back to top'), icon: <Icon name="arrowUp" size={16} />,
            onSelect: () => {
              stayAtBottom.current = false;
              messageLog.current?.scrollTo({ top: 0, behavior: 'smooth' });
            } },
        ],
        [{ id: 'copy-link', label: tr('复制会话链接', 'Copy conversation link'), icon: <Icon name="link" size={16} />,
          onSelect: copy(link, tr('会话链接已复制', 'Conversation link copied')) }],
        [{ id: 'reload', label: tr('重新加载', 'Reload'), icon: <Icon name="refresh" size={16} />,
          shortcut: shortcut('Mod+R'), onSelect: () => window.location.reload() }],
      ],
      footer: tr('Shift + 右键：浏览器菜单', 'Shift + right-click: browser menu'),
    });
  };
  // A report may arrive while the dispatch plan is still running. Never
  // revive a historical plan from an unrelated turn or another Swarm.
  const dockedPlanTurn = (() => {
    if (!planLive || editing || !latestVisibleTurn) return null;
    if (active) return ACTIVE.has(latestVisibleTurn.status) ? latestVisibleTurn : null;
    const swarmId = swarmHostId ?? c.swarm_activity?.swarm_id;
    for (let i = visibleTurns.length - 1; i >= 0; i--) {
      const turn = visibleTurns[i]!;
      const meta = turnSwarmMeta(turn);
      if (!meta || meta.swarm_id !== swarmId) break;
      if (turn.session && (turn.assistant_output?.plan || getCachedPlan(turn.session.id))) return turn;
      if (meta.phase === 'dispatch') break;
    }
    return latestVisibleTurn;
  })();
  const dockedPlanSessionId = dockedPlanTurn?.session?.id ?? null;
  const showPendingSend =
    !!pendingSend &&
    pendingSend.conversationId === c.id &&
    !editing &&
    !turns.some((turn) => turn.id === pendingSend.turnId);
  const visiblePendingSwarmSends = editing
    ? []
    : pendingSwarmSends.filter((item) => item.conversationId === c.id);
  const loadedTurnIds = new Set(turns.map((turn) => turn.id));
  const hasEarlierTurns =
    !end &&
    (typeof c.turn_count === 'number'
      ? c.turn_count > turns.length
      : older.length > 0 || (messages.data?.length ?? 0) >= PAGE);
  const liveTailTurnIds = new Set(
    [c.active_session_id, c.last_session_id, showPendingSend ? pendingSend?.turnId : undefined].filter(
      (id): id is string => Boolean(id),
    ),
  );
  const tailOrphanWindow = {
    messagesLoaded: messages.data !== undefined,
    loadedTurnIds,
    hasEarlierTurns,
    earliestLoadedCreatedAt: turns[0]?.created_at,
    latestLoadedCreatedAt: turns.at(-1)?.created_at,
    liveTailTurnIds,
  };
  const placedCalls = placeCalls(batches, loadedTurnIds, showPendingSend ? pendingSend?.turnId : undefined);
  const batchById = new Map(batches.map((batch) => [batch.id, batch]));
  const pendingCalls = placedCalls.pending.flatMap((batch) => batch.calls);
  const pendingSegments: CallSegmentSource[] = pendingCalls.length ? pendingCalls : pendingSend?.calls ?? [];
  const renderCallEntries = (items: CallRun[]) => (
    <div className="call-entries">
      {items.map((call) => (
        <CallEntry
          key={call.id}
          call={call}
          unread={!!readCalls && hasCallResult(call) && !readCalls.has(call.id)}
          busy={!!callAction.busy || action.busy === 'send'}
          onOpen={(item) => showCallPanel(item.seat_id, item.id)}
          onStop={stopCall}
        />
      ))}
    </div>
  );
  /** Calls sent on their own: what was written to each, then one fixed entry per collaborator. */
  const renderCallBatches = (list: readonly CallBatch[] | undefined) =>
    list?.map((batch) => (
      <div className="call-batch" key={batch.id}>
        <CallMessage calls={batch.calls} projectId={project.id} agentName={agentName} />
        {renderCallEntries(batch.calls)}
      </div>
    ));
  /**
   * After a rewind the message goes back into the composer, as in Claude Code, unless
   * the owner already has a draft there that it would overwrite.
   */
  const finishRewind = (turn: ConversationTurn, mode: RewindMode, chat: Conversation | null) => {
    setRewinding(null);
    if (!chat) {
      toast(tr('已还原文件修改', 'File changes restored'), 'ok');
      refresh();
      return;
    }
    if (editing) endEdit();
    const draftKey = 'conversation:' + chat.id;
    if (!readComposerDraft(project.id, draftKey).trim() && !hasAttachmentDraft(project.id, draftKey)) {
      seedComposerDraft(project.id, draftKey, turn.text);
      seedAttachmentDraft(project.id, draftKey, turn.attachments);
    }
    versionChanged(chat);
    focusComposer();
    toast(mode === 'both' ? tr('已回退对话并还原文件', 'Conversation rewound and files restored')
      : tr('已回退对话，原版本保留在「会话版本」中', 'Conversation rewound; the original is kept under Versions'), 'ok');
  };
  const versionChanged = (chat: Conversation) => {
    setConfirmedVersion(chat);
    setMessageEpoch((value) => value + 1);
    setOptimisticActive(chat.active_session_id);
    setNewContext(false);
    setContextUnavailableCode(undefined);
    rebuildRequest.current?.abort();
    rebuildRequest.current = null;
    restoreScroll.current = null;
    stayAtBottom.current = true;
    refresh();
  };
  const headerTitleAndChip = (
    <>
      <ConversationTitle
        title={c.title || tr('新会话', 'New conversation')}
        onRename={async (title) => {
          const updated = await mutate(
            'conversations.update',
            {
              conversation_id: c.id,
              expected_revision: latestConversationRef.current?.revision ?? c.revision,
              title,
            },
            tr('重命名会话', 'Rename conversation'),
            { project_id: project.id },
          );
          latestConversationRef.current = updated;
          setConfirmedVersion(updated);
          refresh();
        }}
      />
      {boundCheckoutId ? (
        <WorktreeHeaderChip
          checkoutId={boundCheckoutId}
          workspace={boundWorkspace}
          removed={worktreeRemoved}
          changeCount={boundWorktreeChanges.data?.files.length}
          onClick={() => setWorktreeDialogOpen(true)}
        />
      ) : null}
    </>
  );
  const headerUtilityTools = (
    <>
      {(c.branch_count ?? 0) > 1 && (
        <button
          type="button"
          className="chat-header-tool"
          disabled={!!editBlockReason}
          aria-label={tr('会话版本 ', 'Conversation versions ') + c.branch_count}
          onClick={() => setVersionsOpen(true)}
        >
          <Icon name="history" size={17} />
          <span className="chat-header-tool-count">{c.branch_count}</span>
        </button>
      )}
      <CallAudienceChip {...audienceProps} />
      <TaskBrowserHeaderTools />
    </>
  );

  const splitWorktreeLabel =
    boundCheckoutId ? shortWorktreeBranch(boundWorkspace?.branch_ref, boundCheckoutId) : null;
  const splitScopeBadge =
    isSplit && (showProjectBadge || splitWorktreeLabel) ? (
      <span
        className="split-pane-scope-badge"
        title={[project.name, splitWorktreeLabel].filter(Boolean).join(' · ')}
      >
        {showProjectBadge ? project.name : null}
        {showProjectBadge && splitWorktreeLabel ? ' · ' : null}
        {splitWorktreeLabel}
      </span>
    ) : null;

  const callControls = (
    <>
      {panelMember ? (
        <aside
          className="call-panel"
          data-docked={isSplit ? '1' : panelDocked ? '1' : '0'}
          aria-label={tr('{0} 的协作', "{0}'s calls", { 0: panelMember.name })}
        >
          <CallPanel
            key={panelMember.seat.id}
            member={panelMember}
            calls={panelCalls}
            projectId={project.id}
            active={isFocused}
            focus={{ callId: openCall?.callId, nonce: openCall?.nonce ?? 0 }}
            mainActive={active}
            readOnly={c.archived || c.deleted}
            busy={!!callAction.busy || !!followAction.busy || action.busy === 'send'}
            unavailable={callProfile(panelMember.seat) ? undefined : tr('该 Agent 档案不可用', 'This agent profile is unavailable')}
            settings={panelLast
              ? [callSettingsLabel(panelLast) || tr('默认模型', 'Default model'),
                permissionText(panelLast.permission_mode as CallSeatDraft['permissionMode'])].join(' · ')
              : ''}
            draftKey={conversationId + ':' + panelMember.seat.id}
            followError={followAction.error}
            onClearFollowError={followAction.clear}
            recordsHref={(call) => (call.session ? href({ project: project.id, view: 'sessions', item: call.session.id }) : undefined)}
            feedback={(call) =>
              call.status === 'succeeded' && !c.archived && !c.deleted ? feedbackControl('call', call.id, call.agent_profile_id) : undefined}
            renderChanges={(call) =>
              call.session ? (
                <ConversationChangesCard
                  conversationId={call.sidecar_conversation_id}
                  sessionId={call.session.id}
                  projectId={project.id}
                  active={isActiveCall(call)}
                  refreshKey={call.status}
                />
              ) : null}
            onClose={() => showCallPanel(null)}
            onJump={showCallOrigin}
            onStop={stopCall}
            onToggleIncluded={setCallIncluded}
            onContinue={() => void continueInMainChat()}
            onFollowUp={(text) => followUpCall(panelMember, text)}
            onConfigure={() => inviteFromAudience(panelMember)}
          />
        </aside>
      ) : null}
      <CallAudience {...audienceProps} />
    </>
  );

  const stopCurrentTurn = () => {
    void action
      .run('cancel', () =>
        mutate(
          'conversations.cancel',
          { conversation_id: c.id },
          tr('停止回复', 'Stop response'),
          { project_id: project.id },
        ),
      )
      .then((result) => result && refresh());
  };

  const splitHeaderActions = isSplit ? (
    <>
      {!isFocused && active ? (
        <button
          type="button"
          className="split-pane-action-btn split-pane-stop-btn"
          disabled={action.busy === 'cancel'}
          title={tr('停止回复', 'Stop response')}
          aria-label={tr('停止回复', 'Stop response')}
          onClick={(event) => {
            event.stopPropagation();
            stopCurrentTurn();
          }}
        >
          <Icon name="stop" size={11} />
        </button>
      ) : null}
      {paneActions}
    </>
  ) : undefined;

  return (
    <div className="call-audience-layout" ref={layoutRef} data-split-pane={isSplit ? '1' : undefined} data-split-focused={isFocused ? '1' : '0'}>
    <NativeSubagentLayout projectId={project.id} conversationId={conversationId} refreshKey={managementTick} readOnly={c.archived || c.deleted}>
    <section ref={chatPane} className="panel chat-pane" aria-label={tr('聊天详情', 'Chat details')}>
      {configEditor && configEditor.id === reloadProfile?.id ? (
        <ConfigProfileEditor
          profile={configEditor}
          knownProfiles={availableProfiles}
          onClose={() => setConfigEditor(null)}
          onDone={() => {
            setConfigEditor(null);
            fallbackProfiles.reload();
            conversation.reload();
          }}
        />
      ) : null}
      {activeCallRuns.map((run) => (
        <CallTurnLiveWatcher
          key={run.sidecar_turn_id}
          sessionId={run.sidecar_turn_id}
          onUpdate={reloadCallsCoalesced}
        />
      ))}
      {hostedInTitlebar ? (
        <TitlebarCenterPortal>
          <div className="app-titlebar-center-inner">
            <div className="app-titlebar-center-lead">
              {listToggle}
              {headerTitleAndChip}
            </div>
            <div className="app-titlebar-drag-spacer" aria-hidden="true" />
            <div className="app-titlebar-center-meta chat-header-tools">
              {headerUtilityTools}
            </div>
          </div>
        </TitlebarCenterPortal>
      ) : null}
      <header
        className="solo-chat-header"
        data-titlebar-hosted={hostedInTitlebar || isSplit ? 'true' : undefined}
        data-split-header={isSplit ? '1' : undefined}
        draggable={isSplit && Boolean(onHeaderDragStart)}
        onDragStart={(event) => {
          if (!isSplit || !onHeaderDragStart) return;
          const target = event.target instanceof HTMLElement ? event.target : null;
          if (target?.closest('button, a, input, textarea, [role="button"]')) {
            event.preventDefault();
            return;
          }
          onHeaderDragStart(event);
        }}
        onDragEnd={onHeaderDragEnd}
        onDoubleClick={(event) => {
          if (!isSplit || !onHeaderDoubleClick) return;
          const target = event.target instanceof HTMLElement ? event.target : null;
          if (target?.closest('button, a, input, textarea, [role="button"]')) return;
          onHeaderDoubleClick();
        }}
      >
        {!hostedInTitlebar && !isSplit ? (
          <div className="panel-head">
            {listToggle}
            <div className="grow stack tight" style={{ minWidth: 0, gap: 3 }}>
              <div className="row wrap-row" style={{ gap: 6, alignItems: 'center' }}>
                {headerTitleAndChip}
              </div>
            </div>
            <div className="chat-header-tools">
              {headerUtilityTools}
            </div>
          </div>
        ) : null}
        <SoloAgentStrip
          profileId={c.agent_profile_id}
          celebrationScope={c.id}
          onAvatarClick={() => setAgentSwitchOpen(true)}
          compact={isSplit}
          avatarSize={isSplit ? 32 : undefined}
          title={c.title || tr('新会话', 'New conversation')}
          badge={splitScopeBadge}
          actions={splitHeaderActions}
          account={isSplit ? undefined : (c.agent_profile && !c.deleted && !c.archived
            ? ['claude','codex'].includes(c.agent_profile.provider)
              ? <ClaudeAccount key={`${c.agent_profile_id}:${c.agent_profile.revision}`} profileId={c.agent_profile_id} provider={c.agent_profile.provider==='codex'?'codex':'claude'}/>
              : c.agent_profile.provider === 'antigravity'
                ? <AntigravityAccount key={`${c.agent_profile_id}:${c.agent_profile.revision}`} profileId={c.agent_profile_id} isLocal={c.agent_profile.node_id === 'local'} onRelogin={() => setAntigravityReloginOpen(true)} />
                : c.agent_profile.provider === 'minimax'
                  ? <MinimaxAccount key={`${c.agent_profile_id}:${c.agent_profile.revision}`} profileId={c.agent_profile_id} nodeId={c.agent_profile.node_id} turn={latestTurn && `${latestTurn.id}:${latestTurn.status}`} />
                  : c.agent_profile.provider === 'zcode'
                    ? <ZcodeAccountStrip key={`${c.agent_profile_id}:${c.agent_profile.revision}`} profileId={c.agent_profile_id} nodeId={c.agent_profile.node_id} turn={latestTurn && `${latestTurn.id}:${latestTurn.status}`} />
                    : c.agent_profile.provider === 'grok'
                      ? <GrokAccount key={`${c.agent_profile_id}:${c.agent_profile.revision}`} profileId={c.agent_profile_id} nodeId={c.agent_profile.node_id} projectId={c.project_id} turn={latestTurn && `${latestTurn.id}:${latestTurn.status}`} />
                      : undefined
            : undefined)}
          provider={currentTurn?.session?.provider ?? c.agent_profile?.provider}
          name={agentName}
          model={c.runtime_options.model}
          state={stripPresence}
          waitingForUser={questions.records.some((question) => question.status === 'pending')}
          idleSince={
            !active && (!stripMirrorsSwarm || ('calmStandby' in observedActivity && observedActivity.calmStandby))
              ? (latestTurn?.timing?.response_completed_at ?? latestTurn?.updated_at ?? c.updated_at ?? null)
              : null
          }
          activityPhase={observedActivity.phase}
          activityLabel={('short' in observedActivity && observedActivity.short) || observedActivity.label}
          timing={active && currentTurn?.timing ? { ...currentTurn.timing, status: currentTurn.status } : undefined}
          activityTone={observedActivity.tone}
          activityDetail={
            'detail' in observedActivity && typeof observedActivity.detail === 'string'
              ? observedActivity.detail
              : undefined
          }
        />
      </header>
      <div
        ref={messageLog}
        className="chat-log"
        onContextMenu={openLogMenu}
        onScroll={(event) => {
          const log = event.currentTarget;
          if (document.hidden || log.clientWidth === 0 || log.clientHeight === 0) return;
          const distance = log.scrollHeight - log.scrollTop - log.clientHeight;
          if (programmaticPinRef.current !== null) {
            const pinned = programmaticPinRef.current;
            programmaticPinRef.current = null;
            if (stayAtBottom.current && Math.abs(log.scrollTop - pinned) <= 2) {
              if (distance <= CHAT_SCROLL_BOTTOM_EPSILON) {
                lastScrollTop.current = log.scrollTop;
                lastScrollDistance.current = Math.max(0, distance);
              } else {
                pinLogToBottom(log);
              }
              return;
            }
          }
          if (autoScrolling.current) {
            lastScrollTop.current = log.scrollTop;
            lastScrollDistance.current = distance;
            if (distance > CHAT_SCROLL_BOTTOM_EPSILON) return;
            autoScrolling.current = false;
          }
          const next = resolveChatScroll({
            scrollTop: log.scrollTop,
            scrollHeight: log.scrollHeight,
            clientHeight: log.clientHeight,
            stayAtBottom: stayAtBottom.current,
            lastScrollTop: lastScrollTop.current,
            lastDistance: lastScrollDistance.current,
            restoring: !!restoreScroll.current,
          });
          stayAtBottom.current = next.stayAtBottom;
          if (next.pinToBottom) {
            pinLogToBottom(log);
            return;
          }
          lastScrollTop.current = next.lastScrollTop;
          lastScrollDistance.current = next.lastDistance;
          setJumpVisible(next.jumpVisible);
          if (next.clearFresh) setJumpFresh(false);
        }}
        onWheel={(event) => {
          const log = event.currentTarget;
          autoScrolling.current = false;
          programmaticPinRef.current = null;
          lastScrollTop.current = log.scrollTop;
          lastScrollDistance.current = log.scrollHeight - log.scrollTop - log.clientHeight;
          const nextStay = resolveChatWheel(log, event, stayAtBottom.current);
          stayAtBottom.current = nextStay;
          if (nextStay) {
            setJumpVisible(false);
            setJumpFresh(false);
          }
        }}
        onPointerDown={(event) => {
          const log = event.currentTarget;
          autoScrolling.current = false;
          programmaticPinRef.current = null;
          lastScrollTop.current = log.scrollTop;
          lastScrollDistance.current = log.scrollHeight - log.scrollTop - log.clientHeight;
        }}
      >
        <ReplyActionsContext.Provider value={replyActions}>
        <div className="chat-column stack">
          <ErrorNote error={conversation.error ?? messages.error} onRetry={refresh} />
          {hasEarlierTurns && !fillingPreview && turns.length > 0 ? (
            <Button small variant="quiet" busy={more.busy === 'more'} onClick={loadMore}>
              {tr('更早的消息', 'Earlier messages')}
            </Button>
          ) : null}
          <ErrorNote error={more.error} onRetry={loadMore} />
          <div
            className="stack"
            role="log"
            aria-label={tr('对话消息', 'Chat messages')}
            aria-live="polite"
            aria-relevant="additions text"
          >
            {!messages.data && messages.loading ? null : renderCallBatches(placedCalls.after.get(null))}
            {!messages.data && messages.loading ? (
              initialPage?.preview_excerpt ? (
                <div className="stack">
                  <span className="muted text-sm" role="status">{tr('最近回复节选，正在载入全文', 'Latest reply excerpt, loading full text')}</span>
                  <div className="msg-text">{initialPage.preview_excerpt}</div>
                </div>
              ) : <DelayedMessagesLoading label={tr('读取消息', 'Loading messages')} />
            ) : !visibleTurns.length && editIndex >= 0 ? null : !turns.length && !(calls.data?.calls.length) && !showPendingSend && !visiblePendingSwarmSends.length ? (
              <Empty
                title={tr('准备好了，发出第一条消息', 'Ready for your first message')}
                seedId={c.agent_profile_id}
              />
            ) : (
              visibleTurns.map((turn, index) => {
                if (turn.kind === 'compact')
                  return (
                    <Fragment key={turn.id}>
                      <CompactTurn turn={turn} projectId={project.id} />
                      {renderCallBatches(placedCalls.after.get(turn.id))}
                    </Fragment>
                  );
                const running = ACTIVE.has(turn.status);
                const queued = turn.session?.scheduling?.state === 'queued';
                const queueLabel = queueWaitLabel(
                  turn.session?.scheduling,
                  tr('等待资源', 'Waiting for resources'),
                );
                const queueLabelEn = queueWaitLabelEn(
                  turn.session?.scheduling,
                  'Waiting for resources',
                );
                const activity = turn === currentTurn && recordedActivity
                  ? recordedActivity
                  : conversationActivity(turn, queueLabel, preparationEvents);
                const spinnerActivityLabel = queued
                  ? queueLabelEn
                  : (resolveEnglishSpinnerLabel(activity) ?? 'Responding');
                const swarmMeta = turnSwarmMeta(turn);
                const hideSwarmUserBubble = shouldHideSwarmUserBubble(turn);
                const sentMentions = turn.goal
                  ? undefined
                  : resolveTurnSentMentions(turn, swarmStatusSnapshot.data, availableProfiles);
                const showSwarmPill = Boolean(
                  openSwarmPanel &&
                    swarmMeta &&
                    (!swarmHostId || swarmHostId === swarmMeta.swarm_id),
                );
                const pillStatus =
                  swarmMeta && swarmHostId === swarmMeta.swarm_id ? swarmInlineStatus : null;
                // Calls written in this message, and ones sent mid-reply whose spot is not inside it.
                const messageCalls = (placedCalls.message.get(turn.id) ?? []).flatMap((batch) => batch.calls);
                const placedInReply = renderedCallBatchIds(replyParts.get(turn.id)!);
                const unplacedReplyCalls = placedCalls.reply.get(turn.id)?.filter((batch) => !placedInReply.has(batch.id));
                const userBubbleHidden = !!turn.background_resume || !!turn.approval_resume || hideSwarmUserBubble;
                return (
                  <div
                    className="chat-turn"
                    key={turn.id}
                    data-turn-id={turn.id}
                    data-swarm-phase={swarmMeta?.phase}
                    data-swarm-followup={hideSwarmUserBubble ? '1' : undefined}
                  >
                    {extensionChangesByTurn.has(turn.id) ? (
                      <ExtensionChangeNotice changes={extensionChangesByTurn.get(turn.id)!} />
                    ) : null}
                    {turn.background_resume ? (
                      <div className="permission-system-event" role="status">
                        <span>
                          {tr('后台命令完成，继续处理', 'Background commands finished; continuing')}
                        </span>
                        {turn.background_source_session_id && (
                          <a
                            href={href({
                              project: project.id,
                              view: 'sessions',
                              item: turn.background_source_session_id,
                            })}
                          >
                            {tr('原执行记录', 'Original execution records')}
                          </a>
                        )}
                      </div>
                    ) : turn.approval_resume ? (
                      <div className="permission-system-event" role="status">
                        <span>{tr('根据操作结果继续', 'Continued from operation results')}</span>
                        {turn.approval_source_session_id && (
                          <a
                            href={href({
                              project: project.id,
                              view: 'sessions',
                              item: turn.approval_source_session_id,
                            })}
                          >
                            {tr('原执行记录', 'Original execution records')}
                          </a>
                        )}
                      </div>
                    ) : hideSwarmUserBubble ? null : (
                      <ChatMessage
                        role="user"
                        text={
                          turn.goal
                            ? turn.goal.round_number === 1
                              ? turn.goal.objective
                              : tr('继续目标 · 第 ', 'Continue goal · Turn ') +
                                turn.goal.round_number +
                                tr(' 轮', ' turns')
                            : turn.text
                        }
                        agentName={agentName}
                        provider={turn.session?.provider ?? c.agent_profile?.provider}
                        at={clock(turn.created_at)}
                        slashCommands={nativeControls.data?.slash_commands}
                        mentions={sentMentions}
                        actions={
                          <>
                            <CopyAction
                              text={
                                turn.goal
                                  ? turn.goal.round_number === 1
                                    ? turn.goal.objective
                                    : tr('继续目标 · 第 ', 'Continue goal · Turn ') +
                                      turn.goal.round_number +
                                      tr(' 轮', ' turns')
                                  : turn.text
                              }
                            />
                            {!turn.goal ? (
                              <Button
                                small
                                iconOnly
                                icon="rename"
                                variant="quiet"
                                className="msg-edit"
                                disabled={
                                  !!editBlockReason ||
                                  ACTIVE.has(turn.status) ||
                                  !!turn.timing?.cleanup_pending ||
                                  turn.status === 'unknown'
                                }
                                title={
                                  editBlockReason ??
                                  (turn.status === 'unknown'
                                    ? tr('请先核对这次执行结果。', 'Reconcile this execution first.')
                                    : tr('编辑并重发', 'Edit and resend'))
                                }
                                onClick={() => startEdit(turn)}
                              >
                                {tr('编辑并重发', 'Edit and resend')}
                              </Button>
                            ) : null}
                            {!turn.goal ? (
                              <Button
                                small
                                iconOnly
                                icon="rewind"
                                variant="quiet"
                                className="msg-rewind"
                                disabled={
                                  !!editBlockReason ||
                                  ACTIVE.has(turn.status) ||
                                  !!turn.timing?.cleanup_pending ||
                                  turn.status === 'unknown'
                                }
                                title={
                                  editBlockReason ??
                                  (turn.status === 'unknown'
                                    ? tr('请先核对这次执行结果。', 'Reconcile this execution first.')
                                    : tr('回退到这里\n将这条消息及之后的内容移出对话。',
                                        'Rewind to here\nTakes this message and everything after it out of the conversation.'))
                                }
                                onClick={() => setRewinding(turn)}
                              >
                                {tr('回退到这里', 'Rewind to here')}
                              </Button>
                            ) : null}
                          </>
                        }
                        attachments={
                          <MessageAttachments
                            projectId={project.id}
                            attachments={
                              (turn as ConversationTurn & { attachments?: ChatAttachment[] })
                                .attachments
                            }
                          />
                        }
                      >
                        {turn.context_reset ? (
                          <span className="tag msg-tag">{tr('新上下文', 'New context')}</span>
                        ) : null}
                        {messageCalls.length ? <CallSegments calls={messageCalls} projectId={project.id} /> : null}
                      </ChatMessage>
                    )}
                    {messageCalls.length ? (
                      <>
                        {userBubbleHidden ? <CallMessage calls={messageCalls} projectId={project.id} agentName={agentName} /> : null}
                        {renderCallEntries(messageCalls)}
                      </>
                    ) : null}
                    <InterleavedReply
                      element={
                    <ChatMessage
                      role="assistant"
                      imageScopeKey={turn.id}
                      text={stripStreamingNextStepsSuffix(
                        turn.goal
                          ? goalReplyText(turn.assistant_text, turn.goal.report_tag, running)
                          : turn.assistant_text,
                      )}
                      assistantOutput={
                        isEmptyPrelaunchConfigurationRejection(turn)
                          ? undefined
                          : turn.goal
                            ? goalReplyOutput(turn.assistant_output, turn.goal.report_tag, running)
                            : turn.assistant_output
                      }
                      pending={
                        running &&
                        !turn.timing?.response_completed_at &&
                        !turn.timing?.cleanup_pending
                      }
                      pendingLabel={queued ? queueLabelEn : englishPendingLabel(activity)}
                      streaming={
                        running &&
                        !queued &&
                        !turn.timing?.response_completed_at &&
                        !turn.timing?.cleanup_pending
                      }
                      agentName={agentName}
                      seedId={c.agent_profile_id}
                      provider={turn.session?.provider ?? c.agent_profile?.provider}
                      hideHeader
                      footerPersistent={index === visibleTurns.length - 1 && !running}
                      footer={
                        !running && !queued ? (
                          <AssistantActions
                            text={
                              turn.goal
                                ? goalReplyText(turn.assistant_text, turn.goal.report_tag, running)
                                : turn.assistant_text
                            }
                            timing={{ ...turn.timing, status: turn.status }}
                            onBranch={() => void branchFrom(turn)}
                            branchDisabled={branchDisabledFor(turn)}
                            branchBusy={branchingTurnId === turn.id}
                            branchHint={branchHintFor(turn)}
                            recordsHref={
                              turn.session
                                ? href({
                                    project: project.id,
                                    view: 'sessions',
                                    item: turn.session.id,
                                  })
                                : undefined
                            }
                            feedback={
                              turn.status === 'succeeded' && !turn.timing?.cleanup_pending && !c.deleted && !c.archived
                                ? feedbackControl('turn', turn.id, c.agent_profile_id)
                                : undefined
                            }
                            leading={
                              turn.timing?.cleanup_pending || turn.status !== 'succeeded' ? (
                                <span
                                  role="status"
                                  aria-live="polite"
                                  data-agent-activity={activity.phase}
                                >
                                  <AgentActivityPill activity={activity} />
                                </span>
                              ) : null
                            }
                          />
                        ) : undefined
                      }
                    >
                      {queued ? (
                        <QueueBlockerNotice
                          scheduling={turn.session?.scheduling}
                          projectId={project.id}
                          currentConversationId={c.id}
                        />
                      ) : null}
                      {turn.error && turn.status === 'failed' && isUsageLimitTurnError(turn.error) ? (
                        <UsageLimitTurnNotice
                          error={turn.error}
                          provider={
                            (usageLimitDocked && isUsageLimitSourceTurn(usageLimitState, turn)
                              ? usageLimitState?.provider
                              : null) ?? c.agent_profile?.provider
                          }
                          docked={usageLimitDocked && isUsageLimitSourceTurn(usageLimitState, turn)}
                        />
                      ) : turn.error ? (
                        <Notice
                          tone={turn.status === 'unknown' ? 'unknown' : 'bad'}
                          title={configurationRejectionTitle(turn.error)}
                          detail={turn.error.code}
                          action={reloadProfile && latestTurn?.id === turn.id ? (
                            <Button small icon="refresh" onClick={() => setConfigEditor(reloadProfile)}>
                              {tr('重新加载配置', 'Reload configuration')}
                            </Button>
                          ) : undefined}
                        />
                      ) : null}
                      {turn.output_truncated && !turn.assistant_output?.truncated ? (
                        <Notice title={tr('回复内容已截断', 'Reply content truncated')} />
                      ) : null}
                      {showSwarmPill ? (
                        <div className="chat-swarm-entry">
                          <button
                            type="button"
                            className="chat-swarm-pill"
                            data-tone={pillStatus?.tone ?? 'muted'}
                            onClick={() => openSwarmPanel?.()}
                          >
                            <span className="chat-swarm-pill-icon" aria-hidden="true">
                              <Icon name="squads" size={14} />
                            </span>
                            <span className="chat-swarm-pill-label">
                              {tr('打开 Swarm 协作面板', 'Open Swarm UI')}
                            </span>
                            {pillStatus ? (
                              <span className="chat-swarm-pill-status" data-tone={pillStatus.tone}>
                                {pillStatus.tone === 'done' ? (
                                  <Icon name="check" size={11} />
                                ) : (
                                  <i aria-hidden="true" />
                                )}
                                {pillStatus.label}
                              </span>
                            ) : null}
                            <Icon name="chev" size={13} className="chat-swarm-pill-chev" />
                          </button>
                        </div>
                      ) : null}
                    </ChatMessage>
                      }
                      parts={replyParts.get(turn.id)!}
                      projectId={project.id}
                      execution={turn.session ? {
                        provider: turn.session.provider ?? c.agent_profile?.provider ?? '',
                        sessionId: turn.session.id,
                        live: running && index === turns.length - 1,
                        interrupted:
                          !running &&
                          (turn.status === 'failed' ||
                            turn.status === 'cancelled' ||
                            turn.status === 'unknown' ||
                            !!turn.error),
                        startedAt: turn.timing?.started_at ?? turn.created_at,
                        activity: { phase: activity.phase, label: spinnerActivityLabel, stage: activity.stage, transport: activity.transport },
                        dockPlan: !!turn.session && turn.session.id === dockedPlanSessionId,
                        initialPlan: turn.assistant_output?.plan ?? null,
                        onPlanChange: handleLivePlanChange,
                      } : undefined}
                      renderInput={item => renderInterjections([item])}
                      renderCall={(batchId) => {
                        const batch = batchById.get(batchId);
                        return batch ? renderCallBatches([batch]) : null;
                      }}
                      onQuestionChanged={questions.changed}
                    />
                    {index === visibleTurns.length - 1 && turn.id === latestVisibleTurn?.id && shouldShowNextSteps({
                      suggestions: turn.assistant_output?.next_steps,
                      latestTurnId: turn.id,
                      dismissedTurnId: dismissedNextStepsTurnId,
                      turnOutputStatus: turn.assistant_output?.status,
                      turnStatus: turn.status,
                      sessionActive: running || queued,
                      pendingSend: !!pendingSend,
                      readOnly: !!c.archived || !!c.deleted,
                      isSwarmWorker: false,
                    }) ? (
                      <NextStepsBar
                        turnId={turn.id}
                        suggestions={turn.assistant_output?.next_steps ?? []}
                        onSend={async (prompt) => {
                          setDismissedNextStepsTurnId(turn.id);
                          return await sendNewMainTurn(prompt, []);
                        }}
                        onPrefill={(prompt) => returnDraftToComposer(prompt)}
                      />
                    ) : null}
                    {renderCallBatches(unplacedReplyCalls)}
                    {renderInterjections(
                      settledTranscriptInterjections.filter(
                        (item) =>
                          item.target_session_id === turn.id ||
                          (item.delivery !== 'next_turn' && item.delivered_session_id === turn.id),
                      ),
                    )}
                    {turn.session && !running ? (
                      <ConversationChangesCard
                        conversationId={c.id}
                        sessionId={turn.session.id}
                        projectId={project.id}
                        active={Boolean(showSwarmPill && swarmWorking && index === visibleTurns.length - 1)}
                        refreshKey={`${turn.status}:${turn.updated_at}${showSwarmPill && swarmChangesStamp ? `:${swarmChangesStamp}` : ''}`}
                        initialSummary={turn.changes_summary}
                        lazy
                      />
                    ) : null}
                    {renderCallBatches(placedCalls.after.get(turn.id))}
                  </div>
                );
              })
            )}
            {showPendingSend && pendingSend ? (
              <div className="chat-turn" data-pending-send="1" aria-busy="true">
                <ChatMessage
                  role="user"
                  text={pendingSend.text}
                  agentName={agentName}
                  provider={c.agent_profile?.provider}
                  at={clock(pendingSend.at)}
                  slashCommands={nativeControls.data?.slash_commands}
                  attachments={
                    pendingSend.attachments.length ? (
                      <MessageAttachments
                        projectId={project.id}
                        attachments={pendingSend.attachments}
                      />
                    ) : undefined
                  }
                >
                  {!pendingSend.attachments.length && pendingSend.attachmentCount ? (
                    <span className="tag msg-tag">
                      {pendingSend.attachmentCount +
                        tr(
                          ' 个附件',
                          pendingSend.attachmentCount === 1 ? ' attachment' : ' attachments',
                        )}
                    </span>
                  ) : null}
                  {pendingSegments.length ? <CallSegments calls={pendingSegments} projectId={project.id} /> : null}
                </ChatMessage>
                {pendingCalls.length ? renderCallEntries(pendingCalls) : null}
                <ChatMessage
                  role="assistant"
                  text=""
                  agentName={agentName}
                  seedId={pendingSend.turnId ?? c.agent_profile_id}
                  provider={c.agent_profile?.provider}
                  hideHeader
                  pending
                  pendingLabel="Connecting"
                  pendingStartedAt={pendingSend.at}
                  pendingActivity={{ phase: 'connecting', label: 'Connecting' }}
                />
              </div>
            ) : null}
            {visiblePendingSwarmSends.map((item) => {
              const deliveryTone =
                item.status === 'coordinator_unavailable'
                  ? 'bad'
                  : item.status === 'delivered_mid_turn'
                    ? 'ended'
                    : item.status === 'dispatched'
                      ? 'active'
                      : 'muted';
              const deliveryLabel =
                item.status === 'sending'
                  ? tr('正在发送给协作编队…', 'Sending to Swarm…')
                  : item.status === 'dispatched'
                    ? tr('已派发给协作编队协调者', 'Dispatched to Swarm coordinator')
                    : item.status === 'delivered_mid_turn'
                      ? tr('已送达协作编队协调者', 'Delivered to Swarm coordinator')
                      : item.status === 'coordinator_unavailable'
                        ? tr('已写入消息板 · 协调者当前不可用', 'Posted to board · Coordinator unavailable')
                        : tr('已加入协作消息板 · 等待协调者处理', 'Queued on Swarm board · waiting for coordinator');
              return (
                <div
                  key={item.key}
                  className="chat-turn chat-swarm-pending"
                  data-pending-swarm-send="1"
                  data-swarm-delivery={item.status}
                  aria-busy={item.status === 'sending' || item.status === 'dispatched' ? 'true' : undefined}
                >
                  <ChatMessage
                    role="user"
                    text={item.text}
                    agentName={agentName}
                    provider={c.agent_profile?.provider}
                    at={clock(item.at)}
                    slashCommands={nativeControls.data?.slash_commands}
                    attachments={
                      item.attachments.length ? (
                        <MessageAttachments
                          projectId={project.id}
                          attachments={item.attachments}
                        />
                      ) : undefined
                    }
                  >
                    {!item.attachments.length && item.attachmentCount ? (
                      <span className="tag msg-tag">
                        {item.attachmentCount +
                          tr(
                            ' 个附件',
                            item.attachmentCount === 1 ? ' attachment' : ' attachments',
                          )}
                      </span>
                    ) : null}
                  </ChatMessage>
                  <div className="chat-swarm-pending-state">
                    <Pill tone={deliveryTone}>{deliveryLabel}</Pill>
                    {openSwarmPanel && item.status !== 'sending' ? (
                      <Button small variant="quiet" onClick={() => openSwarmPanel()}>
                        {tr('查看编队', 'Open Swarm')}
                      </Button>
                    ) : null}
                    {item.status === 'coordinator_unavailable' || item.status === 'delivered_mid_turn' ? (
                      <Button
                        small
                        variant="quiet"
                        onClick={() => clearPendingSwarmSend(item.key)}
                      >
                        {tr('收起', 'Dismiss')}
                      </Button>
                    ) : null}
                  </div>
                </div>
              );
            })}
            {renderInterjections(
              tailOrphanInterjections(settledTranscriptInterjections, tailOrphanWindow),
            )}
            {renderCallBatches(tailOrphanCallBatches(placedCalls.orphans, tailOrphanWindow))}
            <UserQuestionEntries records={questions.records.filter(question => question.status === 'pending' && !turns.some(turn => turn.id === question.session_id))} onChanged={questions.changed} />
            <ExternalWriteApprovalEntries projectId={project.id} records={externalApprovals.records} onChanged={externalApprovals.changed} />
            <ErrorNote error={questions.error} onRetry={questions.reload} />
          </div>
        </div>
        </ReplyActionsContext.Provider>
      </div>
      {logMenu.element}
      <TurnNavigator
        items={turnNavItems}
        activeId={activeTurnNavId}
        onSelect={jumpToTurn}
        hasEarlier={hasEarlierTurns}
        loadingEarlier={fillingPreview || more.busy === 'more'}
        onLoadEarlier={loadMoreStable}
      />
      {jumpVisible ? (
        <button
          type="button"
          className="chat-jump"
          data-fresh={jumpFresh && !active ? '1' : '0'}
          data-running={active ? '1' : '0'}
          aria-label={
            active
              ? tr('正在回复，回到最新内容', 'Replying — jump to latest')
              : jumpFresh ? tr('跳到新内容', 'Jump to new content') : tr('回到底部', 'Back to bottom')
          }
          onClick={jumpToBottom}
        >
          {/* As in Claude Code: while the agent is still replying the button breathes with
              three dots; hovering or focusing it reveals the arrow it will follow. */}
          {active ? (
            <span className="chat-jump-dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
          ) : null}
          <span className="chat-jump-arrow" aria-hidden="true">
            <Icon name="arrowDown" size={16} />
          </span>
          {jumpFresh && !active ? tr('新内容', 'New content') : null}
        </button>
      ) : null}
      <TextSelectionQuotePopover
        containerRef={messageLog}
        enabled={quoteInteractive && !editing && isFocused}
        onQuote={handleQuoteSelection}
        onSideQuestion={handleSideQuestionSelection}
      />
      <div ref={chatFoot} className="chat-foot">
        <div className="chat-column stack">
          {(() => {
            if (!dockedPlanSessionId) return null;
            const cached = getCachedPlan(dockedPlanSessionId);
            const resolvedPlan =
              dockedPlan?.sessionId === dockedPlanSessionId
                ? dockedPlan.plan
                : (dockedPlanTurn?.assistant_output?.plan ?? cached ?? null);
            if (!resolvedPlan) return null;
            return (
              <div className="chat-plan-dock">
                <PlanCard key={dockedPlanSessionId} plan={resolvedPlan} live={planLive} docked />
              </div>
            );
          })()}
          {usageLimitDocked ? (
            <UsageLimitContinueDock
              key={`usage-limit:${c.id}`}
              conversation={c}
              projectId={project.id}
              settingsHref={href({ project: project.id, view: 'system', item: 'preferences' })}
              onResumed={(sent) => {
                setConfirmedVersion(sent.conversation);
                setOptimisticActive(sent.conversation.active_session_id);
                stayAtBottom.current = true;
                refresh();
              }}
              onChanged={refresh}
            />
          ) : null}
          {worktreeRemoved ? (
            <Notice
              tone="muted"
              title={tr('绑定的工作树已移除', 'Bound worktree removed')}
              action={
                createSiblingConversation ? (
                  <Button small variant="primary" onClick={() => void createSiblingConversation()}>
                    {tr('新建对话继续', 'Continue in new chat')}
                  </Button>
                ) : undefined
              }
            >
              {tr(
                '该会话原工作树目录已被清理，当前仅保留历史记录。如需继续开发请新建对话。',
                'This conversation’s worktree directory has been removed. History is kept read-only; start a new conversation to continue.',
              )}
            </Notice>
          ) : null}
          {queuedInterjections.length > 0 ? (
            <div
              className="chat-queue"
              aria-label={tr('排队中的补充消息', 'Queued follow-up messages')}
            >
              {renderInterjections(queuedInterjections, true)}
            </div>
          ) : null}
          <ConversationControls
            key={`controls:${c.id}`}
            conversation={c}
            nativeCapabilities={nativeControls.data}
            active={active}
            blocked={!!editBlockReason}
            onContext={() =>
              // Context lives in the Overview sidebar; without one, show the usage popover.
              browserTools?.hasOverview
                ? browserTools.openOverview('context')
                : setContextRequest((value) => value + 1)
            }
            onDiff={
              browserTools
                ? () =>
                    browserTools.toggleChanges({
                      conversationId: c.id,
                      projectId: project.id,
                      active,
                      refreshKey: `${c.last_session_id ?? ''}:${c.status}`,
                    })
                : undefined
            }
            onRename={async (title) => {
              const updated = await mutate(
                'conversations.update',
                {
                  conversation_id: c.id,
                  expected_revision: c.revision,
                  title,
                },
                tr('重命名会话', 'Rename conversation'),
                { project_id: project.id },
              );
              setConfirmedVersion(updated);
              refresh();
              return true;
            }}
            onNewConversation={
              createSiblingConversation ? () => createSiblingConversation() : undefined
            }
            onSwarm={
              c.archived || c.deleted
                ? undefined
                : {
                    running: isSwarmOpen(conversationSwarm.swarm),
                    swarmId: swarmHostId,
                    inlineMention: swarmInlineMention,
                    run: runSwarmCommand,
                  }
            }
            onSideQuestion={
              quoteInteractive && openSideQuestionPanel
                ? (question) => {
                    openSideQuestionPanel({
                      initialQuestion: question,
                      autoSend: true,
                    });
                    return true;
                  }
                : undefined
            }
            onSendPrompt={async (text, attachmentIds, conversationOverride) => {
              if (
                unavailable ||
                (!active && needsNewContext && !newContext) ||
                unresolved ||
                versionIntents.length ||
                versionAction.busy ||
                versionAction.error?.uncertain ||
                action.error?.uncertain ||
                interjectionAction.error?.uncertain ||
                uncertainInterjectionIntents.length
              )
                return false;
              return await sendNewMainTurn(text, attachmentIds, conversationOverride);
            }}
            onUpdateRuntime={async (patch, label, toastMessage) => {
              const base = latestConversationRef.current ?? c;
              await updateConversationWithRebase({
                initial: base,
                allowRebase: true,
                buildParams: (current) => ({
                  conversation_id: current.id,
                  expected_revision: current.revision,
                  runtime_options: {
                    model: patch.model,
                    model_provider: patch.provider,
                    reasoning_effort: patch.effort,
                    ...(current.runtime_options.subagent_policy !== undefined
                      ? { subagent_policy: current.runtime_options.subagent_policy }
                      : {}),
                  },
                }),
                update: (params) =>
                  mutate('conversations.update', params, label, { project_id: project.id }),
                reload: () => read('conversations.get', { conversation_id: base.id }),
                onAccepted: (updated) => {
                  latestConversationRef.current = updated;
                  setConfirmedVersion(updated);
                },
              });
              toast(toastMessage, 'ok');
              refresh();
              return true;
            }}
            onChanged={refresh}
            onAccepted={(chat) => {
              setConfirmedVersion(chat);
              setOptimisticActive(chat.active_session_id);
              refresh();
            }}
          >
            {(controls) => {
              const sendError = action.error?.requestId === unconfirmedSend?.requestId ? null : action.error;
              const checkError = sendCheck.error?.uncertain && sendCheck.error.requestId === unconfirmedSend?.requestId
                ? null : sendCheck.error;
              const hasBanners = Boolean(
                sendError ||
                  checkError ||
                  quick.error ||
                  versionAction.error ||
                  interjectionAction.error ||
                  interjections.error ||
                  uncertainInterjectionIntents.length ||
                  versionIntents.some((intent) => intent.error) ||
                  c.approval_resume_error ||
                  ['waiting', 'preparing', 'not_started'].includes(
                    c.background_resume_state?.state ?? '',
                  ) ||
                  permissionIntents.length ||
                  unavailable ||
                  ((c.context_recovery?.reason === 'uncertain_input' ||
                    // The usage-limit card already explains how this cut continues.
                    (c.context_recovery?.available && !usageLimitDocked)) &&
                    !needsNewContext &&
                    !active) ||
                  ((needsNewContext || retryableConfiguration) && !active) ||
                  unconfirmedSend || sendCheck.busy,
              );
              const composerBanners = hasBanners ? (
                <div className="chat-composer-banners">
                  <ErrorNote error={sendError} onRetry={refresh} />
                  <ErrorNote error={checkError} />
                  <ErrorNote error={quick.error} onRetry={refresh} />
                  <ErrorNote error={versionAction.error} onRetry={refresh} />
                  <ErrorNote
                    error={interjectionAction.error}
                    onRetry={() => interjections.reload(true)}
                  />
                  <ErrorNote error={interjections.error} onRetry={() => interjections.reload(true)} />
                  {uncertainInterjectionIntents.map((intent) => (
                    <Notice
                      key={intent.requestId}
                      tone="unknown"
                      title={tr(
                        '有一条补充消息送达情况未确认',
                        'A follow-up message has unconfirmed delivery',
                      )}
                    >
                      <div className="row wrap-row">
                        <Button
                          small
                          disabled={!!interjectionAction.busy}
                          onClick={() =>
                            void interjectionAction.run('query:' + intent.requestId, async () => {
                              const id = field<string>(intent.params as Record<string, unknown>, 'id');
                              if (!id)
                                throw new ApiError(
                                  'INVALID_REQUEST',
                                  tr('原请求缺少消息编号。', 'The original request has no message ID.'),
                                  null,
                                  false,
                                );
                              const record = await read('conversations.interjection.get', {
                                conversation_id: conversationId,
                                id,
                              });
                              rememberInterjection(record);
                              forgetIntent(intent.requestId);
                              const submitted = pendingInterjection.current;
                              if (
                                submitted?.id === record.id &&
                                submitted.scope === messageScope &&
                                record.status !== 'rejected'
                              )
                                setAcknowledgedSubmission(submitted);
                              if (submitted?.id === record.id) pendingInterjection.current = null;
                              refresh();
                            })
                          }
                        >
                          {tr('核对原请求', 'Check original request')}
                        </Button>
                        <Button
                          small
                          variant="quiet"
                          disabled={!!interjectionAction.busy}
                          onClick={() => {
                            const id = field<string>(intent.params as Record<string, unknown>, 'id');
                            if (pendingInterjection.current?.id === id) pendingInterjection.current = null;
                            if (interjectionAction.error?.requestId === intent.requestId) interjectionAction.clear();
                            forgetIntent(intent.requestId);
                          }}
                        >
                          {tr('忽略', 'Dismiss')}
                        </Button>
                      </div>
                    </Notice>
                  ))}
                  {versionIntents
                    .filter((intent) => intent.error)
                    .map((intent) => (
                      <Notice
                        key={intent.requestId}
                        tone="unknown"
                        title={tr('消息版本操作尚未确认', 'Message version operation unconfirmed')}
                      >
                        <div className="row wrap-row">
                          <Button
                            small
                            disabled={!!versionAction.busy}
                            onClick={() =>
                              void versionAction.run('reconcile', async () => {
                                await replayIntent(intent);
                                const current = await read('conversations.get', {
                                  conversation_id: c.id,
                                });
                                versionChanged(current);
                              })
                            }
                          >
                            {tr('按原编号核对', 'Check original request ID')}
                          </Button>
                          <Button
                            small
                            variant="quiet"
                            disabled={!!versionAction.busy}
                            onClick={() => {
                              if (versionAction.error?.requestId === intent.requestId) versionAction.clear();
                              forgetIntent(intent.requestId);
                            }}
                          >
                            {tr('忽略', 'Dismiss')}
                          </Button>
                        </div>
                      </Notice>
                    ))}
                  {c.approval_resume_error && (
                    <Notice
                      tone="wait"
                      title={tr('继续执行未能启动', 'Could not continue execution')}
                      detail={c.approval_resume_error.code + ' · ' + c.approval_resume_error.message}
                    />
                  )}
                  {c.background_resume_state?.state === 'waiting' && (
                    <Notice
                      tone="wait"
                      title={tr('等待后台命令完成', 'Waiting for background commands')}
                      detail={tr(
                        '完成后会自动接着处理，无需再次发送“继续”。',
                        'Processing resumes automatically when they finish.',
                      )}
                    />
                  )}
                  {c.background_resume_state?.state === 'preparing' && (
                    <Notice
                      tone="wait"
                      title={tr('后台命令已完成，正在继续', 'Background commands finished; resuming')}
                    />
                  )}
                  {c.background_resume_state?.state === 'not_started' && (
                    <Notice
                      tone="wait"
                      title={tr(
                        '后台结果已保留，可以继续处理',
                        'Background results are saved; you can continue',
                      )}
                      detail={tr(
                        '自动续接暂未启动，可发送消息继续读取结果。',
                        'Automatic continuation has not started. Send a message to read the results.',
                      )}
                    />
                  )}
                  {permissionIntents.map((intent) => (
                    <Notice
                      key={intent.requestId}
                      tone="unknown"
                      title={tr('权限更新尚未确认', 'Permission update unconfirmed')}
                    >
                      <div className="row wrap-row">
                        <Button
                          small
                          disabled={!!quick.busy}
                          onClick={() =>
                            void quick.run('permission-replay', async () => {
                              await replayIntent(intent);
                              refresh();
                            })
                          }
                        >
                          {tr('按原编号核对权限', 'Check permissions using original request ID')}
                        </Button>
                        <Button
                          small
                          variant="quiet"
                          disabled={!!quick.busy}
                          onClick={() => {
                            if (quick.error?.requestId === intent.requestId) quick.clear();
                            forgetIntent(intent.requestId);
                          }}
                        >
                          {tr('忽略', 'Dismiss')}
                        </Button>
                      </div>
                    </Notice>
                  ))}
                  {unavailable ? (
                    <Notice tone="wait" title={tr('Agent 档案不可用', 'Agent profile unavailable')} />
                  ) : null}
                  {c.context_recovery?.reason === 'uncertain_input' && !needsNewContext && !active ? (
                    <Notice
                      tone="unknown"
                      title={tr(
                        '插话投递结果需要核对，原上下文仍保留',
                        'Input delivery needs review; the original context is preserved',
                      )}
                    >
                      {tr(
                        '请先核对投递未确认的消息，避免重复发送。无需因为本次中断切换为新上下文。',
                        'Review the unconfirmed input before sending it again. This interruption does not require a new context.',
                      )}
                    </Notice>
                  ) : c.context_recovery?.available && !needsNewContext && !active && !usageLimitDocked ? (
                    <Notice
                      tone="unknown"
                      title={tr(
                        '上一轮已中断，原上下文仍保留',
                        'The last turn was interrupted; its context is preserved',
                      )}
                    >
                      {tr(
                        '直接发送下一条消息即可恢复续聊。不会自动重发上一条消息或重做已执行的操作。',
                        'Send your next message to resume. The previous message and completed actions will not be replayed.',
                      )}
                    </Notice>
                  ) : null}
                  {(needsNewContext || retryableConfiguration) && !active ? (
                    <ContextContinuation
                      selected={newContext}
                      resultUnknown={c.status === 'unknown'}
                      retryableConfiguration={retryableConfiguration}
                      onChange={setNewContext}
                    />
                  ) : null}
                  {unconfirmedSend ? (
                    <Notice
                      tone="unknown"
                      title={unconfirmedSend.error?.code === 'SEND_CONFIRMATION_TIMEOUT'
                        ? tr('发送确认超时', 'Send confirmation timed out')
                        : tr('上一条消息的结果未确认', 'Previous message outcome unconfirmed')}
                      action={
                        <div className="row wrap-row">
                          <Button small busy={sendCheck.busy === 'check-send'} disabled={!!sendCheck.busy}
                            onClick={() => checkOriginalSend(unconfirmedSend)}>
                            {tr('核对这条消息', 'Check this message')}
                          </Button>
                          <Button small variant="quiet" disabled={!!sendCheck.busy}
                            onClick={() => {
                              forgetIntent(unconfirmedSend.requestId);
                              if (missingSendId === unconfirmedSend.requestId) setMissingSendId(undefined);
                              if (action.error?.requestId === unconfirmedSend.requestId) action.clear();
                              if (sendCheck.error?.requestId === unconfirmedSend.requestId) sendCheck.clear();
                            }}>
                            {tr('忽略', 'Dismiss')}
                          </Button>
                        </div>
                      }
                    >
                      {missingSendId === unconfirmedSend.requestId ? <>
                        {tr('暂未查到原消息。可以用原编号重试，保留同一条发送记录。',
                          'The original message was not found. You can retry using the same send ID.')}
                        <Button small disabled={!!sendCheck.busy} onClick={() => retryOriginalSend(unconfirmedSend)}>
                          {tr('按原编号重试发送', 'Retry send with original ID')}
                        </Button>
                      </> : tr('核对将读取原消息的接收状态。', 'Checking reads the receipt status for the original message.')}
                    </Notice>
                  ) : sendCheck.busy === 'retry-send' ? (
                    <Notice tone="wait" title={tr('正在按原编号重试发送', 'Retrying send with the original ID')} />
                  ) : null}
                </div>
              ) : null;
              return (
                <>
                <OverviewCompactBridge
                  command={controls.slashCommands.find((command) => command.name === 'compact')}
                  run={controls.compact}
                  runRef={overviewCompactRunRef}
                  onState={setOverviewCompactState}
                />
                <ChatComposer
                  key={
                    messageScope +
                    (editing ? ':edit:' + editing.id : '') +
                    (composerSeedNonce ? ':seed:' + composerSeedNonce : '')
                  }
                  provider={c.agent_profile?.provider}
                  onEditorActivity={onComposerActivity}
                  startupTarget={!editing && !hiddenByMaximize}
                  isFocused={isFocused}
                  unfocusedHidden={isSplit && !isFocused}
                  draftKey={editing ? conversationEditDraftKey(c.id, editing.id) : 'conversation:' + c.id}
                  inlineQuoteKey={quoteInteractive && !editing ? mainQuoteKey : null}
                  quoteInsertRequest={
                    quoteInteractive &&
                    !editing &&
                    quoteInsertRequest?.conversationId === c.id
                      ? quoteInsertRequest
                      : null
                  }
                  aboveBox={
                    swarmAction.error && !swarmStart ? (
                      <div className="call-above-wrap">
                        <ErrorNote error={swarmAction.error} onRetry={swarmAction.clear} />
                      </div>
                    ) : callPickerOpen || !!callAction.error ? (
                      <div className="call-above-wrap">
                        <ErrorNote error={callAction.error} onRetry={() => calls.reload(true)} />
                        {callPickerOpen ? (
                          <CallAgentPicker
                            projectId={project.id}
                            profiles={availableProfiles}
                            selectedProfileIds={selectedCallProfileIds}
                            reusableProfileIds={reusableProfileIds}
                            onAdd={(choice) => {
                              const key = newId('callseat');
                              discardCallSeatAttachments(
                                callSeats
                                  .filter((item) => item.profile.id === choice.profile.id)
                                  .map((item) => item.key),
                              );
                              setCallSeats((current) => [
                                ...current.filter((item) => item.profile.id !== choice.profile.id),
                                {
                                  key,
                                  profile: choice.profile,
                                  model: choice.model,
                                  modelProvider: choice.modelProvider,
                                  effort: choice.effort,
                                  permissionMode: choice.permissionMode,
                                  text: '',
                                  reusesContext: reusableProfileIds.has(choice.profile.id),
                                },
                              ]);
                              setCallPickerOpen(false);
                              focusComposer(key);
                            }}
                            onClose={() => setCallPickerOpen(false)}
                          />
                        ) : null}
                      </div>
                    ) : null
                  }
                  externalSendBlocked={
                    !project.open || worktreeRemoved || settingsSaving || !!unresolved || !!sendCheck.busy ||
                    !!callAction.busy || callSeats.some((seat) => seat.attachmentsPending)
                  }
                  targets={
                    callSeats.length ? (
                      <CallTargetChips
                        projectId={project.id}
                        conversationId={c.id}
                        seats={callSeats}
                        disabled={c.archived || c.deleted || !!callAction.busy}
                        reusableProfileIds={reusableProfileIds}
                        mention={c.archived || c.deleted ? undefined : callMention}
                        mainSegment={mainSegment}
                        onUpdateSeat={(key, patch) =>
                          setCallSeats((current) =>
                            current.map((seat) => (seat.key === key ? { ...seat, ...patch } : seat)),
                          )
                        }
                        onRemoveSeat={(key) => {
                          discardCallSeatAttachments([key]);
                          setCallSeats((current) => current.filter((seat) => seat.key !== key));
                        }}
                        onSubmit={() => composerSubmit.current?.()}
                      />
                    ) : null
                  }
                  submitTriggerRef={composerSubmit}
                  externalCanSend={callSeats.some(
                    (seat) => !!seat.text.trim() || !!seat.attachmentIds?.length,
                  )}
                  onLeaveDown={() => {
                    const first = callSeats[0];
                    if (!first) return false;
                    focusComposer(first.key, 0);
                    return true;
                  }}
                  inlineMention={c.archived || c.deleted || editing || !swarmLiveForMainChat ? undefined : swarmInlineMention}
                  mention={c.archived || c.deleted || swarmLiveForMainChat ? undefined : callMention}
                  onActiveSlashChange={setActiveSlashName}
                  mainSegmentRef={mainSegment}
                  terminalTarget={{ kind: 'conversation', id: c.id }}
                  slashCommands={controls.slashCommands}
                  topBanner={
                    <>
                      {!project.open && (
                        <DelayedMessagesLoading notice label={tr('正在打开项目，可先写草稿', 'Opening project. You can draft a message.')} />
                      )}
                      {c.agent_profile?.provider === 'antigravity' &&
                      !c.deleted &&
                      !c.archived ? (
                        <AntigravityReloginBanner
                          key={`${c.agent_profile_id}:${c.agent_profile.revision}`}
                          profileId={c.agent_profile_id}
                          profile={modelCatalogLookupProfile(c.agent_profile)}
                          forceOpen={antigravityReloginOpen}
                          onDismissForceOpen={() => setAntigravityReloginOpen(false)}
                          onSignedIn={refresh}
                        />
                      ) : null}
                      {editing ? (
                        <>
                          <ConversationEditBanner
                            key={editing.id}
                            conversation={c}
                            turn={editing}
                            projectId={project.id}
                            active={isFocused}
                            controller={editController}
                            onCancel={endEdit}
                            onContextUnavailable={setContextUnavailableCode}
                            onStartNewContext={() => {
                              const editedText = readComposerDraft(project.id, conversationEditDraftKey(c.id, editing.id));
                              const mainDraftKey = 'conversation:' + c.id;
                              if (editedText.trim() && !readComposerDraft(project.id, mainDraftKey).trim()) {
                                seedComposerDraft(project.id, mainDraftKey, editedText);
                              }
                              endEdit();
                              setNewContext(true);
                            }}
                            onSent={(chat) => {
                              endEdit();
                              versionChanged(chat);
                            }}
                          />
                          {composerBanners}
                        </>
                      ) : (
                        composerBanners
                      )}
                    </>
                  }
                  mascot={
                    !messages.data ||
                    turns.length ||
                    (calls.data?.calls.length ?? 0) > 0 ||
                    callSeats.length > 0 ||
                    callPickerOpen
                      ? null
                      : c.agent_profile?.provider === 'claude'
                        ? <ClawdLaptop />
                        : c.agent_profile?.provider === 'dsh'
                          ? <DeepseekWhale />
                          : c.agent_profile?.provider === 'codex'
                            ? <CodexTibo />
                            : c.agent_profile?.provider === 'antigravity'
                              ? <AntigravityCat />
                              : c.agent_profile?.provider === 'minimax'
                                ? <MinimaxWaveMascot />
                                : c.agent_profile?.provider === 'grok'
                                  ? <GrokMascot />
                                  : null
                  }
                attachmentLimits={attachmentLimitsForProvider(
                  c.agent_profile?.provider,
                  (
                    c.agent_profile as unknown as {
                      attachment_limits?: Partial<
                        import('../lib-chat-attachments.ts').AttachmentLimits
                      >;
                    } | null
                  )?.attachment_limits,
                  (
                    c.agent_profile as unknown as {
                      attachment_capabilities?: import('../lib-chat-attachments.ts').AttachmentCapabilities;
                    } | null
                  )?.attachment_capabilities,
                )}
                acknowledgedSubmission={editing ? null : acknowledgedSubmission}
                attachmentProjectId={project.id}
                directoryRefs={isLocalExecutionNode(project.node_id) ? 'local' : 'remote'}
                disabled={
                  unavailable ||
                  (!active && needsNewContext && !newContext) ||
                  !!versionIntents.length ||
                  !!versionAction.busy ||
                  !!versionAction.error?.uncertain ||
                  (!!quick.busy && !settingsSaving) ||
                  !!quick.error?.uncertain ||
                  !!permissionIntents.length ||
                  !!sendError?.uncertain ||
                  !!interjectionAction.error?.uncertain ||
                  !!uncertainInterjectionIntents.length ||
                  controls.busy
                }
                busy={action.busy === 'send' || !!interjectionAction.busy || !!callAction.busy}
                placeholder={
                  editing
                    ? tr('修改后按 Enter 重新发送', 'Edit, then press Enter to resend')
                    : callSeats.length
                    ? tr('发给主会话的内容（可留空）…', 'For the main conversation (optional)…')
                    : active
                    ? tr('补充信息…', 'Add details…')
                    : swarmLiveForMainChat
                    ? tr('继续指挥 Swarm，或直接 @ 其他厂商 Agent 追加协作…', 'Message the swarm, or @ an agent to add a collaborator…')
                    : turns.length
                      ? tr('输入消息，或输入 / 查看命令', 'Message, or type / for commands')
                      : tr('描述任务或提出问题…', 'Describe a task or ask a question…')
                }
                active={active}
                allowWhileActive
                activeSendBehavior="queue"
                onEditLastQueued={!editing && lastEditableQueued ? editLastQueued : undefined}
                stopping={action.busy === 'cancel'}
                onStop={stopCurrentTurn}
                onSend={async (text, attachmentIds, mentions, sentAttachments, deliveryMode, submittedAt) => {
                  if (!project.open) return false;
                  if (editing) return (await editController.current?.send(text, attachmentIds)) ?? false;
                  const hasMainContent = !!(text.trim() || attachmentIds.length);
                  // Each capsule carries its own text to its agent; empty capsules stay for later.
                  const readySeats = callSeats.filter(
                    (seat) => !!seat.text.trim() || !!seat.attachmentIds?.length,
                  );
                  if (!hasMainContent && !readySeats.length) return false;
                  // Where the main content would go, decided before anything is sent.
                  const mainBlocked = !!(
                    unavailable ||
                    (!active && needsNewContext && !newContext) ||
                    unresolved ||
                    versionIntents.length ||
                    versionAction.busy ||
                    versionAction.error?.uncertain ||
                    action.error?.uncertain ||
                    interjectionAction.error?.uncertain ||
                    uncertainInterjectionIntents.length
                  );
                  const swarmSlots =
                    swarmLiveForMainChat && conversationSwarm.swarm && !newContext && hasMainContent
                      ? extractSwarmSlots(text, availableProfiles, mentions).slots
                      : null;
                  const toSwarm = !!swarmSlots && (swarmSlots.length > 0 || (active && attachmentIds.length > 0));
                  const asInterjection = active || !!interjectionRecords?.some((item) =>
                    ['queued', 'dispatching'].includes(item.status),
                  );
                  let named: { turnId: string; calls: CallSegmentSource[] } | undefined;
                  if (readySeats.length) {
                    if (
                      c.archived ||
                      c.deleted ||
                      versionIntents.length ||
                      versionAction.busy ||
                      versionAction.error?.uncertain
                    )
                      return false;
                    // Calls still go out first. A message that starts a main turn names that turn
                    // beforehand, so the calls are shown inside it instead of above it.
                    if (hasMainContent && !mainBlocked && !toSwarm && !asInterjection)
                      named = { turnId: newId('session'), calls: readySeats.map(seatSegment) };
                    const pendingKey = named
                      ? showPendingMessage(c.id, named, text, attachmentIds.length, sentAttachments)
                      : undefined;
                    if (!(await dispatchCallBatch(readySeats, { messageTurnId: named?.turnId }))) {
                      if (pendingKey) setPendingSend((current) => (current?.key === pendingKey ? null : current));
                      return false;
                    }
                    // Nothing on the main line: the capsules were the whole message.
                    if (!hasMainContent) return true;
                  }
                  if (mainBlocked) return false;
                  if (toSwarm) {
                    swarmAction.clear();
                    const swarmId = conversationSwarm.swarm!.id;
                    const idempotencyKey = newId('swsend');
                    const { key: pendingSwarmKey, knownTurnIds } = beginPendingSwarmSend(
                      c.id,
                      swarmId,
                      text,
                      attachmentIds.length,
                      sentAttachments,
                    );
                    const sent = await swarmAction.run('swarm-send', () =>
                      mutate(
                        'swarm.send',
                        {
                          swarm_id: swarmId,
                          text,
                          authorized_slots: swarmSlots!,
                          ...(attachmentIds.length
                            ? { attachments: attachmentIds.map((artifact_id) => ({ artifact_id })) }
                            : {}),
                          from_main_chat: true,
                          ...(active && !attachmentIds.length ? { priority: 'urgent' as const } : {}),
                          ...(!active ? { await_dispatch: true } : {}),
                          idempotency_key: idempotencyKey,
                        },
                        tr('发给协作编队', 'Message swarm'),
                        { project_id: project.id },
                      ),
                    );
                    if (!sent) {
                      clearPendingSwarmSend(pendingSwarmKey);
                      return false;
                    }
                    const classified = classifySwarmSnapshotDelivery({
                      swarmId,
                      idempotencyKey,
                      snapshot: sent,
                      knownTurnIds: new Set(knownTurnIds),
                    });
                    setPendingSwarmSends((current) =>
                      current.map((item) =>
                        item.key === pendingSwarmKey
                          ? {
                              ...item,
                              swarmId: classified.swarm_id,
                              status: classified.status,
                              ...(classified.seq !== undefined ? { seq: classified.seq } : {}),
                              ...(classified.turn_id ? { targetTurnId: classified.turn_id } : {}),
                            }
                          : item,
                      ),
                    );
                    conversationSwarm.reload();
                    reloadSwarmStatus();
                    reloadForSwarm();
                    stayAtBottom.current = true;
                    return true;
                  }
                  if (asInterjection) {
                    const scope = messageScope;
                    const id = newId('interjection');
                    pendingInterjection.current = { id, text, attachmentIds, scope };
                    const sent = await interjectionAction.run('interject', async () => {
                      try {
                        return await mutate(
                          'conversations.interject',
                          {
                            conversation_id: c.id,
                            id,
                            expected_revision: c.revision,
                            text,
                            idempotency_key: newId('interjection-intent'),
                            mode:
                              deliveryMode === 'queue'
                                ? 'queue'
                                : deliveryMode === 'steer'
                                  ? 'steer'
                                  : 'auto',
                            interrupt_if_unsteerable: false,
                            ...(attachmentIds.length
                              ? {
                                  attachments: attachmentIds.map((artifact_id) => ({
                                    artifact_id,
                                  })),
                                }
                              : {}),
                          },
                          tr('补充消息', 'Follow-up message'),
                          { project_id: project.id },
                        );
                      } catch (error) {
                        if (messageScopeRef.current !== scope) return undefined;
                        throw error;
                      }
                    });
                    if (receiptScopeRef.current !== receiptScope) return false;
                    if (messageScopeRef.current !== scope && (c.branch_id || !sent?.branch_id ||
                      messageScopeRef.current !== conversationId + ':' + sent.branch_id + ':' + messageEpoch)) return false;
                    refresh();
                    if (!sent) return false;
                    rememberInterjection(sent);
                    if (sent.status === 'rejected') return false;
                    pendingInterjection.current = null;
                    stayAtBottom.current = true;
                    return true;
                  }
                  return await sendNewMainTurn(text, attachmentIds, undefined, sentAttachments, named, submittedAt);
                }}
                toolbarStart={
                  <>
                    <NativePermissionPicker
                      compact
                      conversationId={c.id}
                      bridgePermission={permissionModeOf(c.settings.authorization)??'ask'}
                      codexState={c.codex_permission_state}
                      capabilities={nativeControls.data}
                      value={(c.native_control_pending?.native_controls ? c.settings.native_controls : c.native_control_state?.native_controls) ?? c.settings.native_controls}
                      workMode={(c.native_control_pending?.mode ? c.settings.work_mode : c.native_control_state?.mode) ?? c.settings.work_mode}
                      loading={nativeControls.loading}
                      error={nativeControls.error}
                      onRetry={nativeControls.reload}
                      executionNode={project.node_id}
                      disabled={
                        active ||
                        controls.busy ||
                        unavailable ||
                        !!quick.busy ||
                        !!quick.error?.uncertain ||
                        !!permissionIntents.length
                      }
                      running={active}
                      onChange={(nativePermission) => saveQuick('permission', { nativePermission })}
                    />
                    <WorktreeComposerToggle
                      projectId={project.id}
                      boundCheckoutId={boundCheckoutId}
                      workspace={boundWorkspace}
                      removed={worktreeRemoved}
                      changeCount={boundWorktreeChanges.data?.files.length}
                      canToggle={canToggleWorktree}
                      checked={wantWorktree}
                      disabled={unavailable || action.busy === 'send'}
                      unavailableReason={wtAvailability.reason}
                      options={worktreeOptions}
                      onChangeOptions={setWorktreeOptions}
                      onToggle={() => setPickedWantWorktree((prev) => !(prev ?? wantWorktree))}
                      onOpenDialog={() => setWorktreeDialogOpen(true)}
                    />
                    {controls.modeIndicator}
                    {isFocused ? <BackgroundTasksIndicator projectId={project.id} /> : null}
                  </>
                }
                toolbarEnd={
                  <>
                    <SessionDashboard
                      autoCompact={overviewAutoCompactOption}
                      projectId={project.id}
                      conversationId={c.id}
                      contextRequest={contextRequest}
                      provider={c.agent_profile?.provider}
                      active={active}
                    />
                    {c.agent_profile ? (
                      <ModelMenu
                        profile={c.agent_profile}
                        model={c.runtime_options.model ?? null}
                        modelProvider={c.runtime_options.model_provider ?? null}
                        effort={c.runtime_options.reasoning_effort ?? null}
                        subagentPolicy={c.runtime_options.subagent_policy ?? null}
                        onChangeSubagentPolicy={(subagentPolicy) => saveQuick('model', { subagentPolicy })}
                        claudeModes={nativeControls.data?.claude_modes}
                        claudeNativeControls={c.settings.native_controls}
                        onChangeClaudeModes={(claudeModes) => saveQuick('claude_modes', { claudeModes })}
                        codexModes={nativeControls.data?.codex_modes}
                        onChangeCodexModes={(codexModes) => saveQuick('codex_modes', { codexModes })}
                        disabled={unavailable || active}
                        busy={quick.busy === 'model' || quick.busy === 'claude_modes' || quick.busy === 'codex_modes'}
                        running={active}
                        onChange={(model, effort, provider) =>
                          saveQuick('model', { runtime: { model, effort, provider } })
                        }
                        onChangeEffort={(effort) => saveQuick('model', { effort })}
                      />
                    ) : null}
                  </>
                }
              />
                </>
            );
            }}
          </ConversationControls>
        </div>
      </div>
      {rewinding && (
        <ConversationRewindDialog
          key={rewinding.id}
          conversation={c}
          turn={rewinding}
          projectId={project.id}
          onClose={() => setRewinding(null)}
          onDone={({ mode, conversation: chat }) => finishRewind(rewinding, mode, chat)}
        />
      )}
      {versionsOpen && (
        <ConversationVersionsDialog
          conversation={c}
          projectId={project.id}
          onClose={() => setVersionsOpen(false)}
          onSelected={versionChanged}
        />
      )}
      {agentSwitchOpen && (
        <AgentSwitchDialog
          conversationId={c.id}
          projectId={project.id}
          revision={c.revision}
          currentProfileId={c.agent_profile_id}
          currentProfileName={agentName}
          currentProvider={c.agent_profile?.provider ?? null}
          turnCount={turns.length}
          active={active}
          archived={c.archived}
          deleted={c.deleted}
          onClose={() => setAgentSwitchOpen(false)}
          onSwitched={() => {
            setAgentSwitchOpen(false);
            refresh();
          }}
        />
      )}
      {worktreeDialogOpen && boundCheckoutId && (
        <WorktreeDialog
          projectId={project.id}
          workspaceId={boundCheckoutId}
          workspace={boundWorkspace}
          removed={worktreeRemoved}
          onClose={() => setWorktreeDialogOpen(false)}
          onRemoved={() => {
            boundWorkspaces.reload();
            refresh();
          }}
          onChanged={() => {
            boundWorkspaces.reload();
            boundWorktreeChanges.reload();
            refresh();
          }}
          onContinueNew={
            createSiblingConversation ? () => void createSiblingConversation() : undefined
          }
        />
      )}
      {swarmStart ? (
        <Dialog
          open
          onClose={() => {
            if (swarmAction.busy) return;
            swarmStart.resolve(false);
            setSwarmStart(null);
          }}
          title={tr('协作编队可以修改文件吗？', 'May the swarm change files?')}
          description={tr(
            '允许后，成员在各自独立的工作树里修改，验证通过后才合入主工作区；主工作区有新变化时会先等你确认。',
            'If allowed, members edit in their own worktrees and changes land only after verification; you confirm if the primary checkout moved.',
          )}
          footer={
            <>
              <Button
                variant="quiet"
                busy={swarmAction.busy === 'swarm-start-ro'}
                disabled={!!swarmAction.busy}
                onClick={() => {
                  const pending = swarmStart;
                  void startSwarm(
                    pending.text,
                    pending.slots,
                    'read_only',
                    pending.attachmentIds,
                    'swarm-start-ro',
                  ).then((ok) => {
                    if (!ok) return;
                    pending.resolve(true);
                    setSwarmStart(null);
                  });
                }}
              >
                {tr('只读协作', 'Read-only')}
              </Button>
              <Button
                variant="primary"
                busy={swarmAction.busy === 'swarm-start'}
                disabled={!!swarmAction.busy}
                onClick={() => {
                  const pending = swarmStart;
                  void startSwarm(
                    pending.text,
                    pending.slots,
                    'workspace_full',
                    pending.attachmentIds,
                  ).then((ok) => {
                    if (!ok) return;
                    pending.resolve(true);
                    setSwarmStart(null);
                  });
                }}
              >
                {tr('允许写入', 'Allow writes')}
              </Button>
            </>
          }
        >
          <ErrorNote error={swarmAction.error} />
          <p className="swarm-start-slots">
            {swarmStart.mentioned.length
              ? tr(
                  `已授权协作者：${swarmStart.mentioned.map((name) => '@' + name).join(' ')}`,
                  `Authorized collaborators: ${swarmStart.mentioned.map((name) => '@' + name).join(' ')}`,
                )
              : tr(
                  '没有 @ 其他协作者：主控只会按需复制自己。',
                  'No collaborators were @-mentioned: the coordinator only starts copies of itself.',
                )}
          </p>
          {swarmStart.attachmentIds.length > 0 ? (
            <p className="swarm-start-slots">
              {tr(
                `已附带 ${swarmStart.attachmentIds.length} 个附件，将在启动时一并发送给主控。`,
                `${swarmStart.attachmentIds.length} attachment(s) will be sent to the coordinator on start.`,
              )}
            </p>
          ) : null}
        </Dialog>
      ) : null}
    </section>
    </NativeSubagentLayout>
    {!isSplit ? callControls : isFocused && sharedCallHost ? createPortal(callControls, sharedCallHost) : null}
    </div>
  );
}
