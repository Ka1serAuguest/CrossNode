import { t as tr, useLocale, getLocale } from './lib-i18n.ts';
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { forgetIntent, intents, mutate, newId, read, toApiError, type Data, type Intent } from './lib-api.ts';
import { createStore, useStore, dockToolOpenStore, consumeDockToolOpen } from './lib-store.ts';
import { Button, ErrorNote, Loading } from './ui-kit.tsx';
import {
  isActiveSwarmStatus,
  parseTaskBrowserPreference,
  resolveInitialTaskBrowserState,
  shouldAutoOpenOverview,
  shouldAutoRestoreSwarmPanel,
  type TaskBrowserPreference,
  type TaskBrowserTool,
} from './lib-task-browser-pref.ts';
import { Icon } from './ui-icons.tsx';
import { embeddedBrowser } from './lib-browser-native.ts';
import { NativeEmbeddedBrowser, prepareEmbeddedBrowser } from './ui-browser-native.tsx';
import { EdgeBridgeBrowser } from './ui-browser-edge-bridge.tsx';
import type { TaskBrowserBase, TaskBrowserTarget } from './ui-browser-live.tsx';
import { browserAddress } from './lib-browser-input.ts';
import {
  canOpenPreviewInSystemBrowser,
  describeOpenError,
  describeUnavailablePreview,
  formatBrowserDestination,
  formatPreviewOriginBadge,
  isLoopbackAddress,
  safeExternalBrowserUrl,
  type BrowserPopupNotice,
  type BrowserPreviewProvenance,
  type RecentBrowserPreview,
} from './lib-browser-diagnostics.ts';
import type { TerminalFocusRequest } from './ui-terminal.tsx';
import { browserDockBridge, edgeHostBridge, mergeBrowserRevealed, newlyReadyBrowserTabs, useBrowserDock } from './lib-browser-dock.ts';
import { lazyView } from './ui-lazy-view.tsx';
const LiveBrowser = lazyView(async () => ({ default: (await import('./ui-browser-live.tsx')).LiveBrowser }));
const TerminalPane = lazyView(async () => ({ default: (await import('./ui-terminal.tsx')).TerminalPane }));
import { Tip } from './ui-tip.tsx';
import { ReplyActionsContext, type ExternalAction, type FileCapabilities, type FilePreview, type ReplyActions } from './ui-file-refs.tsx';
import { replyPreviewCacheKey } from './ui-reply-image.tsx';
import { fileName, lineSuffix, type FileRef } from './lib-file-refs.ts';
import { sharedFileLocateCache } from './lib-file-locate-cache.ts';
import {
  canonicalFileUrlKey,
  fileNameFromFileUrl,
  isBrowserPreviewFilePath,
  matchesActiveProjectFileTab,
  matchesPendingProjectFileOpen,
  normalizeProjectFileInput,
  type ProjectFileIdentity,
} from './lib-file-browser-preview.ts';
import {
  attachBrowserOpenBackendTiming,
  finishBrowserOpenTiming,
  markBrowserOpenTiming,
  startBrowserOpenTiming,
} from './lib-browser-open-timing.ts';
import { readComposerDraft, seedComposerDraft } from './ui-conversation.tsx';
import { toast } from './lib-store.ts';
const FilePane = lazyView(async () => ({ default: (await import('./ui-file-viewer.tsx')).FilePane }));
const FilePaneEmpty = lazyView(async () => ({ default: (await import('./ui-file-viewer.tsx')).FilePaneEmpty }));
const ConversationChangesPane = lazyView(async () => ({ default: (await import('./ui-changes-card.tsx')).ConversationChangesPane }));
import { notifyConversationChanges, useConversationChanges } from './ui-changes-card.tsx';
import { DiffStats } from './ui-steps.tsx';
const SideQuestionsPane = lazyView(async () => ({ default: (await import('./ui-side-questions.tsx')).SideQuestionsPane }));
import type { SideQuestionHostConfig, SideQuestionOpenRequest } from './ui-side-questions.tsx';
const SwarmPane = lazyView(async () => ({ default: (await import('./ui-swarm-pane.tsx')).SwarmPane }));
import type { SwarmHostConfig } from './ui-swarm-pane.tsx';
/** The conversation's Swarm, as registered by the chat; `status` drives the strip badge. */
export type SwarmDockHost = SwarmHostConfig & { status: string };
import { OverviewPane, type OverviewHostConfig } from './ui-overview-pane.tsx';
import type { OverviewFocusRequest } from './ui-overview-context.tsx';
import { TitlebarToolsPortal, useTitlebarSlots } from './ui-titlebar.tsx';
import type { OverviewSubagentsState } from './ui-native-subagents.tsx';
import { subagentCounts } from './lib-native-subagents.ts';
/** Files open beside one conversation, newest last; CCD keeps a similar short list of tabs. */
const MAX_FILE_TABS = 8;
// One lookup per Owner page: the editor and platform do not change while it is open.
let capabilityLookup: Promise<FileCapabilities | null> | null = null;
import { BrowserSiteBar } from './ui-center-stage.tsx';
import { centerStageDockStyle, webAiAppWindow, webAiHubOpenParams } from './lib-center-stage.ts';
import './styles-task-browser.css';

type BrowserList = Data<'task_browsers.list'>;
type BrowserClose = {scope:string;browserId:string;title:string;phase:'pending'|'unknown'|'failed'|'confirmed';error?:ReturnType<typeof toApiError>};
type PendingBrowserOpen = {
  id: string;
  url?: string;
  profile_id?: string;
  service_id?: string;
  terminal_id?: string;
  preview?: BrowserPreviewProvenance;
  label: string;
  isLocalOrService: boolean;
  status: 'opening' | 'error';
  error?: ReturnType<typeof toApiError>;
  fileRef?: FileRef;
  rawFileKey?: string;
  canonicalFileKey?: string;
  canonicalFilePath?: string;
  stage?: 'resolving' | 'opening';
};
// Share in-flight presentation across a workspace remount. Unknown mutations
// are persisted by the existing intent store; this never replays them.
const browserCloses=createStore<Record<string,BrowserClose>>({});
const closeKey=(scope:string,browserId:string)=>JSON.stringify([scope,browserId]);
function closeIntent(intent:Intent,projectId:string,target:TaskBrowserTarget){
  const params=intent.params as {project_id?:string;browser_id?:string;target?:TaskBrowserTarget};
  return intent.method==='task_browsers.close'&&params.project_id===projectId&&
    params.target?.kind===target.kind&&params.target.id===target.id&&typeof params.browser_id==='string'?params.browser_id:undefined;
}

export type ChangesPaneRequest = {
  conversationId: string;
  team?: boolean;
  sessionId?: string;
  projectId?: string;
  selectedFileId?: string;
  active?: boolean;
  refreshKey?: string | number;
};

type Tool = TaskBrowserTool;
type TaskBrowserToolsState = {
  open: boolean;
  viewer: boolean;
  hostedInTitlebar?: boolean;
  tool: Tool;
  count: number;
  unread: boolean;
  hasOverview: boolean;
  hasChanges: boolean;
  changesStats: { files: number; additions: number | null; deletions: number | null } | null;
  hasSideQuestions: boolean;
  sideQuestionCount: number;
  sideQuestionRunning: boolean;
  subagentActiveCount: number;
  subagentAttentionCount: number;
  changesScope: ChangesPaneRequest | null;
  toggle: (next: Tool) => void;
  /** Opens (never toggles closed) the Overview, optionally scrolling to a section. */
  openOverview: (focus?: OverviewFocusRequest['section']) => void;
  openChanges: (request: ChangesPaneRequest) => void;
  toggleChanges: (request: ChangesPaneRequest) => void;
  registerOverviewHost: (config: OverviewHostConfig | null) => void;
  registerSubagentHost: (state: OverviewSubagentsState | null) => void;
  registerSideQuestionHost: (config: SideQuestionHostConfig | null) => void;
  openSideQuestion: (seed?: Omit<SideQuestionOpenRequest, 'nonce'>) => void;
  swarmStatus: string | null;
  registerSwarmHost: (config: SwarmDockHost | null) => void;
  openSwarm: () => void;
  /** Extra chat-side width (for example the call audience) the docked panel must leave free. */
  reserveChatWidth: (px: number) => void;
};

const TaskBrowserToolsContext = createContext<TaskBrowserToolsState | null>(null);
export const useTaskBrowserTools = () => useContext(TaskBrowserToolsContext);

/** Keeps a fixed-width column beside the chat when the tools panel is docked and resized. */
export function useReservedChatWidth(px: number) {
  const reserve = useContext(TaskBrowserToolsContext)?.reserveChatWidth;
  useEffect(() => {
    if (!reserve) return;
    reserve(px);
    return () => reserve(0);
  }, [reserve, px]);
}

/** Shared compact icon strip for switching/toggling the right-hand workspace dock. */
function TaskBrowserToolStrip({ tools }: { tools: TaskBrowserToolsState }) {
  useLocale();
  return <div className="chat-header-tools-slot">
    {tools.hasOverview ? <Tip label={
      tools.subagentActiveCount > 0
        ? tr(`会话概览（${tools.subagentActiveCount} 个子任务运行中）`, `Session overview (${tools.subagentActiveCount} running)`)
        : tr('会话概览', 'Session overview')
    }>
      <button type="button" className="chat-header-tool" data-tool="overview" aria-label={tr('会话概览', 'Session overview')}
        aria-expanded={tools.open && tools.tool === 'overview'} onClick={() => tools.toggle('overview')}>
        <Icon name="panelRight" size={16} />
        {!(tools.open && tools.tool === 'overview') && tools.subagentActiveCount > 0 ? (
          <span className="chat-header-tool-count">{tools.subagentActiveCount}</span>
        ) : null}
        {!(tools.open && tools.tool === 'overview') && (tools.subagentActiveCount > 0 || tools.subagentAttentionCount > 0) ? (
          <i className="task-browser-unread" aria-label={tr('子任务运行中', 'Subtasks active')} />
        ) : null}
      </button>
    </Tip> : null}
    {tools.hasSideQuestions ? <Tip label={tr('旁路提问', 'Side Questions')}>
      <button type="button" className="chat-header-tool" data-tool="side_questions" aria-label={tr('旁路提问', 'Side Questions')}
        aria-expanded={tools.open && tools.tool === 'side_questions'} onClick={() => tools.toggle('side_questions')}>
        <Icon name="sideQuestion" size={16} />
        {tools.sideQuestionCount > 0 ? <span className="chat-header-tool-count">{tools.sideQuestionCount}</span> : null}
        {tools.sideQuestionRunning ? <i className="task-browser-unread" aria-label={tr('运行中', 'Running')} /> : null}
      </button>
    </Tip> : null}
    {tools.swarmStatus || (tools.open && tools.tool === 'swarm') ? <Tip label={tr('协作编队', 'Swarm')}>
      <button type="button" className="chat-header-tool" data-tool="swarm" aria-label={tr('协作编队', 'Swarm')}
        aria-expanded={tools.open && tools.tool === 'swarm'} onClick={() => tools.toggle('swarm')}>
        <Icon name="squads" size={16} />
        {tools.swarmStatus === 'active' || tools.swarmStatus === 'needs_attention' ? (
          <i className="task-browser-unread" data-tone={tools.swarmStatus === 'needs_attention' ? 'attention' : undefined}
            aria-label={tools.swarmStatus === 'needs_attention' ? tr('需要处理', 'Needs attention') : tr('运行中', 'Running')} />
        ) : null}
      </button>
    </Tip> : null}
    <Tip label={tr('终端', 'Terminal')}>
      <button type="button" className="chat-header-tool" data-tool="terminal" aria-label={tr('终端', 'Terminal')}
        aria-expanded={tools.open && tools.tool === 'terminal'} onClick={() => tools.toggle('terminal')}>
        <Icon name="terminal" size={16} />
      </button>
    </Tip>
    {tools.hasChanges ? (() => {
      const stats = tools.changesStats;
      const hasFiles = Boolean(stats && stats.files > 0);
      const statsSuffix =
        hasFiles && stats && (stats.additions !== null || stats.deletions !== null)
          ? ` (+${stats.additions ?? 0} −${stats.deletions ?? 0})`
          : '';
      const changesLabel = hasFiles && stats
        ? tr(
            `文件变更 · ${stats.files} 个文件${statsSuffix}`,
            `Changes · ${stats.files} ${stats.files === 1 ? 'file' : 'files'}${statsSuffix}`,
          )
        : tr('文件变更', 'Changes');
      return <Tip label={changesLabel}>
        <button type="button" className="chat-header-tool" data-tool="changes"
          data-has-changes={hasFiles ? 'true' : undefined}
          aria-label={changesLabel}
          aria-expanded={tools.open && tools.tool === 'changes'}
          onClick={() => tools.toggle('changes')}>
          <Icon name="diff" size={16} />
          {hasFiles && stats ? (
            <span className="chat-header-tool-diff">
              <DiffStats additions={stats.additions} deletions={stats.deletions} />
            </span>
          ) : null}
        </button>
      </Tip>;
    })() : null}
    <Tip label={tr('浏览器', 'Browser')}>
      <button type="button" className="chat-header-tool" data-tool="browser" aria-label={tr('浏览器', 'Browser')}
        aria-expanded={tools.open && tools.tool === 'browser'} onClick={() => tools.toggle('browser')}>
        <Icon name="globe" size={16} />
        {tools.count > 0 ? <span className="chat-header-tool-count">{tools.count}</span> : null}
        {tools.unread ? <i className="task-browser-unread" aria-label={tr('新页面', 'New page')} /> : null}
      </button>
    </Tip>
    <Tip label={tr('文件', 'Files')}>
      <button type="button" className="chat-header-tool" data-tool="files" aria-label={tr('文件', 'Files')}
        aria-expanded={tools.open && tools.tool === 'files'} onClick={() => tools.toggle('files')}>
        <Icon name="folder" size={16} />
      </button>
    </Tip>
  </div>;
}

/** Header entry points when the right dock is collapsed; moves into the dock's top bar once opened. */
export function TaskBrowserHeaderTools() {
  useLocale();
  const tools = useContext(TaskBrowserToolsContext);
  if (!tools || tools.hostedInTitlebar || (tools.open && !tools.viewer)) return null;
  return <TaskBrowserToolStrip tools={tools} />;
}

const OVERVIEW_OPEN_KEY = 'crossnode.overview.open.v1';
/** Fixed width for the calm Overview rail (matching Claude Code Desktop, keeping the adjacent chat scrollbar free of drag-resize collisions). */
const OVERVIEW_FIXED_WIDTH = 316;

function readOverviewDefaultOpen(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const saved = localStorage.getItem(OVERVIEW_OPEN_KEY);
    if (saved === 'false') return false;
    if (saved === 'true') return window.innerWidth >= 1020;
  } catch { /* ignored */ }
  return window.innerWidth >= 1180;
}

function writeOverviewOpenPref(value: boolean) {
  try { localStorage.setItem(OVERVIEW_OPEN_KEY, value ? 'true' : 'false'); } catch { /* ignored */ }
}

function preference(key: string): TaskBrowserPreference {
  try {
    return parseTaskBrowserPreference(localStorage.getItem(key));
  } catch {
    return parseTaskBrowserPreference(null);
  }
}

export type DockHostRect = {
  top: number;
  bottom: number;
  width: number;
  right: number;
  /** Width taken by the shared collaborator rail/panel outside the split grid. */
  callReserve?: number;
  /** Minimum chat-grid width to protect when the dock opens in split mode. */
  minChatWidth?: number;
};

/** Only display preferences persist here. Page state remains in its task-bound backend browser. */
export function TaskBrowserWorkspace({
  projectId,
  target,
  workspaceId,
  initiallyOpen = false,
  viewer = false,
  active = true,
  dockHostRect = null,
  dockHostElement = null,
  onDockReservedWidth,
  onDockResizingChange,
  canPinDock = false,
  dockPinned = false,
  dockTargetLabel,
  onToggleDockPin,
  children,
}: {
  projectId: string;
  target: TaskBrowserTarget;
  workspaceId?: string | null;
  initiallyOpen?: boolean;
  viewer?: boolean;
  /** In split-workspace mode, only the active dock target owns the shared right dock & titlebar tools. */
  active?: boolean;
  /** Shared outer workspace rect so the dock aligns to the full window edge instead of a single split pane. */
  dockHostRect?: DockHostRect | null;
  /** Shared split-mode dock host element for macOS-style synchronized slide-in/out & cross-fade transitions. */
  dockHostElement?: HTMLElement | null;
  /** Reports reserved split-dock width to the outer split workspace shell. */
  onDockReservedWidth?: (width: number) => void;
  /** Notifies the outer split shell while the user drags the dock resizer so width transitions pause for 1:1 tracking. */
  onDockResizingChange?: (resizing: boolean) => void;
  /** Show a pin button to lock the right dock to this pane across focus switches. */
  canPinDock?: boolean;
  dockPinned?: boolean;
  /** Optional short badge (e.g. "#1") shown next to Pin when locked to a specific split pane. */
  dockTargetLabel?: string;
  onToggleDockPin?: () => void;
  children?: ReactNode;
}) {
  useLocale();
  const titlebarSlots = useTitlebarSlots();
  const hostedInTitlebar = Boolean(titlebarSlots?.toolsEl) && !viewer;
  const preferenceKey = 'crossnode.task-browser.v1.' + projectId + '.' + target.kind + '.' + target.id;
  const targetKind=target.kind,targetId=target.id;
  const currentScope=useRef(preferenceKey);currentScope.current=preferenceKey;
  const closeStates=useStore(browserCloses),savedIntents=useStore(intents);
  const [closeFailures,setCloseFailures]=useState<Record<string,BrowserClose>>({});
  const closingFor=(browserId:string)=>{
    const key=closeKey(preferenceKey,browserId),local=closeStates[key]??closeFailures[key];
    if(local)return local;
    const intent=savedIntents.find(value=>closeIntent(value,projectId,target)===browserId);
    return intent?{scope:preferenceKey,browserId,title:'',phase:intent.error?'unknown' as const:'pending' as const,
      ...(intent.error?{error:toApiError(intent.error,intent.requestId,true)}:{})}:undefined;
  };
  const hiddenByClose=useCallback((browserId:string)=>{
    const local=browserCloses.get()[closeKey(preferenceKey,browserId)];
    return local?local.phase!=='failed':intents.get().some(value=>closeIntent(value,projectId,{kind:targetKind,id:targetId})===browserId);
  },[preferenceKey,projectId,targetKind,targetId]);
  const hiddenByCloseRef=useRef(hiddenByClose);hiddenByCloseRef.current=hiddenByClose;
  const [saved] = useState(() => preference(preferenceKey));
  const [overviewHost, setOverviewHost] = useState<OverviewHostConfig | null>(null);
  const [overviewFocus, setOverviewFocus] = useState<OverviewFocusRequest | null>(null);
  const [subagentHost, setSubagentHost] = useState<OverviewSubagentsState | null>(null);
  const defaultChangesScope = useMemo<ChangesPaneRequest | null>(
    () =>
      targetKind === 'conversation' || targetKind === 'team_conversation'
        ? {
            conversationId: targetId,
            team: targetKind === 'team_conversation',
            projectId,
            active: overviewHost?.active,
            refreshKey: overviewHost?.refreshKey,
          }
        : null,
    [targetKind, targetId, projectId, overviewHost?.active, overviewHost?.refreshKey],
  );
  const changesSummary = useConversationChanges({
    conversationId: !viewer && defaultChangesScope ? defaultChangesScope.conversationId : '',
    team: defaultChangesScope?.team,
    projectId: defaultChangesScope?.projectId,
    active: Boolean(defaultChangesScope?.active),
    refreshKey: defaultChangesScope?.refreshKey,
  });
  // Reply images re-render with every streamed token; cache per turn/message scope and clear on workspace changes.
  const previewCache=useRef(new Map<string,Promise<FilePreview>>());
  const prevChangesStampRef = useRef<string | undefined>(undefined);
  const changesRefreshStamp = defaultChangesScope
    ? `${defaultChangesScope.conversationId}:${Boolean(defaultChangesScope.team)}:${Boolean(defaultChangesScope.active)}:${String(defaultChangesScope.refreshKey ?? '')}`
    : '';
  useEffect(() => {
    if (!defaultChangesScope || viewer) return;
    const scopePrefix = `${defaultChangesScope.conversationId}:${Boolean(defaultChangesScope.team)}:`;
    if (
      prevChangesStampRef.current !== undefined &&
      prevChangesStampRef.current !== changesRefreshStamp &&
      prevChangesStampRef.current.startsWith(scopePrefix)
    ) {
      notifyConversationChanges(defaultChangesScope.conversationId, defaultChangesScope.team);
      sharedFileLocateCache.invalidateMisses(projectId, workspaceId);
      previewCache.current.clear();
    }
    prevChangesStampRef.current = changesRefreshStamp;
  }, [defaultChangesScope, viewer, changesRefreshStamp, projectId, workspaceId]);
  const changesStats = useMemo(() => {
    const data = changesSummary.data;
    if (!defaultChangesScope || !data?.files.length) return null;
    return {
      files: data.files.length,
      additions: data.additions,
      deletions: data.deletions,
    };
  }, [defaultChangesScope, changesSummary.data]);
  const canShowOverview = Boolean(
    overviewHost && (targetKind === 'conversation' || targetKind === 'team_conversation'),
  );
  // An old per-conversation preference is not a new request to open terminal/files;
  // an open Swarm or Browser panel restores immediately on returning to the conversation,
  // and the calm Overview inspector opens by default once a real conversation host registers on desktop widths.
  const [{ open: initialOpen, tool: initialTool }] = useState(() =>
    resolveInitialTaskBrowserState({
      saved,
      initiallyOpen,
      viewer,
      hasChangesScope: Boolean(defaultChangesScope),
    }),
  );
  const [open, setOpen] = useState(initialOpen);
  const [tool, setTool] = useState<Tool>(initialTool);
  const [autoOpenSuppressed, setAutoOpenSuppressed] = useState(saved.autoOpenSuppressed);
  const autoOpenSuppressedRef = useRef(autoOpenSuppressed);
  autoOpenSuppressedRef.current = autoOpenSuppressed;
  const [manualTool, setManualTool] = useState(saved.manualTool);
  const manualToolRef = useRef(manualTool);
  manualToolRef.current = manualTool;
  const openRef = useRef(open);
  openRef.current = open;
  const toolRef = useRef(tool);
  toolRef.current = tool;
  const overviewAutoOpenedScopeRef = useRef<string | null>(null);
  // Like Claude Code: a brand-new conversation opens the Overview only once its first
  // message is sent, so the empty composer keeps the full width.
  const overviewStarted = overviewHost?.started !== false;
  useEffect(() => {
    if (viewer || initiallyOpen || !canShowOverview || !overviewStarted) return;
    if (overviewAutoOpenedScopeRef.current === preferenceKey) return;
    overviewAutoOpenedScopeRef.current = preferenceKey;
    if (
      shouldAutoOpenOverview({
        viewer,
        initiallyOpen,
        canShowOverview,
        open,
        autoOpenSuppressed,
        overviewDefaultOpen: readOverviewDefaultOpen(),
        started: overviewStarted,
      })
    ) {
      toolRef.current = 'overview';
      setTool('overview');
      openRef.current = true;
      setOpen(true);
    }
  }, [viewer, initiallyOpen, canShowOverview, overviewStarted, preferenceKey, open, autoOpenSuppressed]);
  const [changesState, setChangesState] = useState<{ request: ChangesPaneRequest; nonce: number } | null>(null);
  const [sideQuestionHost, setSideQuestionHost] = useState<SideQuestionHostConfig | null>(null);
  const [sideQuestionVisited, setSideQuestionVisited] = useState(false);
  const [sideQuestionRequest, setSideQuestionRequest] = useState<SideQuestionOpenRequest | null>(null);
  const [sideQuestionSummary, setSideQuestionSummary] = useState<{ count: number; running: boolean }>({ count: 0, running: false });
  const [swarmHost, setSwarmHost] = useState<SwarmDockHost | null>(null);
  const registerSwarmHost = useCallback((config: SwarmDockHost | null) => {
    setSwarmHost((previous) => {
      if (!config) return previous ? null : previous;
      if (previous && previous.projectId === config.projectId && previous.conversationId === config.conversationId &&
        previous.swarmId === config.swarmId && previous.status === config.status) return previous;
      return config;
    });
  }, []);
  const swarmAutoRestoredScopeRef = useRef<string | null>(null);
  useEffect(() => {
    if (!swarmHost || !isActiveSwarmStatus(swarmHost.status)) return;
    const restoreKey = `${preferenceKey}:${swarmHost.swarmId}`;
    if (swarmAutoRestoredScopeRef.current === restoreKey) return;
    swarmAutoRestoredScopeRef.current = restoreKey;
    if (
      shouldAutoRestoreSwarmPanel({
        viewer,
        initiallyOpen,
        swarmStatus: swarmHost.status,
        open: openRef.current,
        tool: toolRef.current,
        autoOpenSuppressed: autoOpenSuppressedRef.current,
        manualTool: manualToolRef.current,
      })
    ) {
      toolRef.current = 'swarm';
      setTool('swarm');
      openRef.current = true;
      setOpen(true);
    }
  }, [viewer, initiallyOpen, preferenceKey, swarmHost]);
  const prevScopeRef = useRef(preferenceKey);
  useEffect(() => {
    if (prevScopeRef.current === preferenceKey) return;
    prevScopeRef.current = preferenceKey;
    swarmAutoRestoredScopeRef.current = null;
    setOverviewHost(null);
    setSubagentHost(null);
    setSwarmHost(null);
    setChangesState(null);
    setSideQuestionVisited(false);
    setSideQuestionRequest(null);
    setSideQuestionSummary({ count: 0, running: false });
  }, [preferenceKey]);
  const registerSubagentHost = useCallback((state: OverviewSubagentsState | null) => {
    setSubagentHost(state);
  }, []);
  const subagentSummary = useMemo(
    () => subagentCounts(subagentHost?.records ?? []),
    [subagentHost?.records],
  );
  const registerOverviewHost = useCallback((config: OverviewHostConfig | null) => {
    setOverviewHost((previous) => {
      if (!config) return previous ? null : previous;
      if (
        previous &&
        previous.project === config.project &&
        previous.conversationId === config.conversationId &&
        previous.teamConversationId === config.teamConversationId &&
        previous.workspaceId === config.workspaceId &&
        previous.boundWorkspace === config.boundWorkspace &&
        previous.worktreeRemoved === config.worktreeRemoved &&
        previous.provider === config.provider &&
        previous.model === config.model &&
        previous.agentProfileId === config.agentProfileId &&
        previous.extensionIds === config.extensionIds &&
        previous.disabledExtensionIds === config.disabledExtensionIds &&
        previous.active === config.active &&
        previous.readOnly === config.readOnly &&
        previous.readOnlyReason === config.readOnlyReason &&
        previous.refreshKey === config.refreshKey &&
        previous.onOpenWorktreeDialog === config.onOpenWorktreeDialog &&
        previous.compact === config.compact &&
        previous.started === config.started &&
        previous.plan === config.plan &&
        previous.autoCompact === config.autoCompact
      ) {
        return previous;
      }
      return config;
    });
  }, []);
  const registerSideQuestionHost = useCallback((config: SideQuestionHostConfig | null) => {
    setSideQuestionHost((previous) => {
      if (!config) return previous ? null : previous;
      if (
        previous &&
        previous.projectId === config.projectId &&
        previous.conversationId === config.conversationId &&
        previous.agentProfileId === config.agentProfileId &&
        previous.agentName === config.agentName &&
        previous.provider === config.provider &&
        previous.model === config.model &&
        previous.readOnly === config.readOnly
      ) {
        return previous;
      }
      return config;
    });
  }, []);
  const sideQuestionConversationId = sideQuestionHost?.conversationId ?? null;
  useEffect(() => {
    if (!sideQuestionConversationId) {
      setSideQuestionSummary({ count: 0, running: false });
      return;
    }
    let active = true;
    const controller = new AbortController();
    void read('conversations.side_questions.list', { conversation_id: sideQuestionConversationId }, controller.signal)
      .then((res) => {
        if (!active) return;
        const running = res.items.some((item) => ['accepted', 'preparing', 'running', 'cancelling'].includes(item.status));
        setSideQuestionSummary({ count: res.items.length, running });
      })
      .catch(() => {});
    return () => { active = false; controller.abort(); };
  }, [sideQuestionConversationId]);
  const [projectRoot,setProjectRoot]=useState('');
  const projectRootRef=useRef(projectRoot);projectRootRef.current=projectRoot;
  useEffect(()=>{projectRootRef.current='';setProjectRoot('');},[projectId]);
  // Files opened from replies. A new nonce re-reads a file and moves to its line even when the path repeats.
  const [fileTabs,setFileTabs]=useState<(FileRef&{nonce:number})[]>([]);
  const [selectedFile,setSelectedFile]=useState('');
  const [terminalVisited,setTerminalVisited]=useState(viewer && saved.tool==='terminal');
  const [terminalFocus,setTerminalFocus]=useState<TerminalFocusRequest|undefined>(undefined);
  const [browserUnread,setBrowserUnread]=useState(false);
  // A page is auto-opened only once for this conversation. Revealed IDs survive
  // remounts, so switching away and back cannot trigger the welcome expansion again.
  const hasSeenReadyBrowser=useRef(saved.revealed.length>0);
  const selectTool=(next:Tool,show=true)=>{
    toolRef.current=next;setTool(next);
    manualToolRef.current=true;setManualTool(true);
    if((next==='swarm'||next==='overview')&&show){
      autoOpenSuppressedRef.current=false;setAutoOpenSuppressed(false);
    }
    if(next==='terminal')setTerminalVisited(true);else if(next==='browser')setBrowserUnread(false);else if(next==='side_questions')setSideQuestionVisited(true);
    if(next==='overview'&&show&&!viewer)writeOverviewOpenPref(true);
    // Keep older detached viewers in sync without requesting a native window.
    try{localStorage.setItem(preferenceKey,JSON.stringify({...preference(preferenceKey),tool:next,manualTool:true,autoOpenSuppressed:autoOpenSuppressedRef.current,...(show?{open:true}:{})}));}catch{}
    if(show){openRef.current=true;setOpen(true);}
  };
  const selectToolRef=useRef(selectTool);selectToolRef.current=selectTool;
  const openTerminalForPreview = useCallback((preview?: BrowserPreviewProvenance) => {
    if (preview && (preview.node_id || preview.terminal_id)) {
      setTerminalFocus({
        ...(preview.node_id ? { node_id: preview.node_id } : {}),
        ...(preview.terminal_id ? { terminal_id: preview.terminal_id } : {}),
        nonce: Date.now() + Math.random(),
      });
    }
    selectToolRef.current('terminal', true);
  }, []);
  const openSideQuestion = useCallback((seed?: Omit<SideQuestionOpenRequest, 'nonce'>) => {
    setSideQuestionVisited(true);
    if (seed) {
      setSideQuestionRequest({ ...seed, nonce: Date.now() + Math.random() });
    }
    selectToolRef.current('side_questions', true);
  }, []);
  const openSwarm = useCallback(() => {
    autoOpenSuppressedRef.current = false;
    setAutoOpenSuppressed(false);
    selectToolRef.current('swarm', true);
  }, []);
  const dockOpenRequest = useStore(dockToolOpenStore);
  useEffect(() => {
    if (!dockOpenRequest || viewer) return;
    if (
      dockOpenRequest.projectId !== projectId ||
      dockOpenRequest.targetKind !== target.kind ||
      dockOpenRequest.targetId !== target.id
    ) {
      return;
    }
    if (dockOpenRequest.browserId) {
      selectedRef.current = dockOpenRequest.browserId;
      setSelected(dockOpenRequest.browserId);
      setAdding(false);
    }
    if (dockOpenRequest.terminalId) {
      setTerminalFocus({
        terminal_id: dockOpenRequest.terminalId,
        nonce: dockOpenRequest.nonce,
      });
    }
    selectToolRef.current(dockOpenRequest.tool, true);
    consumeDockToolOpen(dockOpenRequest.nonce);
  }, [dockOpenRequest, viewer, projectId, target.kind, target.id]);
  const consumeSideQuestionRequest = useCallback((nonce: number) => {
    setSideQuestionRequest((previous) => (previous && previous.nonce === nonce ? null : previous));
  }, []);
  const closeSideQuestionsPanel = useCallback(() => {
    if (!viewer && toolRef.current === 'side_questions') collapsePanelRef.current();
  }, [viewer]);
  const openInFilesPane=useCallback((ref:FileRef)=>{
    const tab={...ref,nonce:Date.now()};
    setFileTabs(previous=>{
      const index=previous.findIndex(item=>item.path===ref.path);
      if(index>=0)return previous.map((item,i)=>i===index?tab:item);
      return [...previous,tab].slice(-MAX_FILE_TABS);
    });
    setSelectedFile(ref.path);selectToolRef.current('files');
  },[]);
  const openProjectFileInBrowserRef=useRef<(ref:FileRef,options?:{reusePendingId?:string;knownFileUrl?:string;knownRelativePath?:string})=>void>(()=>{});
  const openFile=useCallback((ref:FileRef)=>{
    if(isBrowserPreviewFilePath(ref.path)){
      openProjectFileInBrowserRef.current(ref);
      return;
    }
    openInFilesPane(ref);
  },[openInFilesPane]);
  const closeFileTab=(path:string)=>{
    const index=fileTabs.findIndex(item=>item.path===path);
    const rest=fileTabs.filter(item=>item.path!==path);
    setFileTabs(rest);
    if(selectedFile===path)setSelectedFile((rest[index]??rest[index-1])?.path??'');
    if(!rest.length&&!viewer&&toolRef.current==='files')collapsePanelRef.current();
  };
  const [capabilities,setCapabilities]=useState<FileCapabilities|null>(null);
  useEffect(()=>{
    let alive=true;
    capabilityLookup??=read('files.external_capabilities',{project_id:projectId}).catch(()=>{capabilityLookup=null;return null;});
    void capabilityLookup.then(value=>{if(alive)setCapabilities(value);});
    return()=>{alive=false;};
  },[projectId]);
  const openExternal=useCallback(async(ref:FileRef,action:ExternalAction)=>{
    try{
      // Opens an app on this computer; it changes nothing in the project, so no intent is recorded.
      const result=await read('files.open_external',{project_id:projectId,...(workspaceId?{workspace_id:workspaceId}:{}),path:ref.path,action,...(ref.line?{line:ref.line}:{})});
      if(action==='editor')toast(tr(`已在 ${result.editor} 中打开 `,`Opened in ${result.editor}: `)+fileName(result.path),'ok');
      return true;
    }catch(failure){
      toast(toApiError(failure).message,'bad');
      return false;
    }
  },[projectId,workspaceId]);
  const attach=useCallback((ref:FileRef)=>{
    const key='conversation:'+targetId,current=readComposerDraft(projectId,key);
    const token='`'+ref.path+lineSuffix(ref)+'` ';
    seedComposerDraft(projectId,key,current+(current&&!/\s$/.test(current)?' ':'')+token);
    document.querySelector<HTMLElement>('.chat-input')?.focus();
    toast(tr('已添加到输入框','Added to the message box'),'ok');
  },[projectId,targetId]);
  useEffect(()=>()=>previewCache.current.clear(),[projectId,workspaceId]);
  const readPreview=useCallback((path:string,_signal?:AbortSignal,scopeKey?:string)=>{
    const cache=previewCache.current;
    const key=replyPreviewCacheKey(path,scopeKey);
    let pending=cache.get(key);
    if(!pending){
      pending=read('files.preview',{project_id:projectId,...(workspaceId?{workspace_id:workspaceId}:{}),path});
      cache.set(key,pending);
      pending.catch(()=>{if(cache.get(key)===pending)cache.delete(key);});
      if(cache.size>64)cache.delete(cache.keys().next().value!);
    }
    return pending;
  },[projectId,workspaceId]);
  // Bare file names (`app.tsx`) share a module-level batched cache keyed by project + workspace.
  const locateScope = useMemo(() => ({ projectId, workspaceId }), [projectId, workspaceId]);
  const locate = useCallback((name: string) => sharedFileLocateCache.locate(locateScope, name), [locateScope]);
  const peekLocate = useCallback((name: string) => sharedFileLocateCache.peek(locateScope, name), [locateScope]);
  const invalidateLocate = useCallback((pathOrName: string) => sharedFileLocateCache.invalidateFile(locateScope, pathOrName), [locateScope]);
  const createRef=useRef<(source:{url:string},options?:{revealImmediately?:boolean})=>void>(()=>{});
  const openUrlInPanel=useCallback((url:string)=>{selectToolRef.current('browser',true);createRef.current({url},{revealImmediately:true});},[]);
  const hasHtmlHintRef=useRef(false);
  const prewarmTimerRef=useRef<ReturnType<typeof setTimeout>|null>(null);
  const lastPrewarmAtRef=useRef(0);
  const schedulePrewarmRef=useRef<()=>void>(()=>{});
  const onPreviewFileHint=useCallback((_path:string)=>{
    hasHtmlHintRef.current=true;
    schedulePrewarmRef.current();
  },[]);
  const replyActions=useMemo<ReplyActions>(()=>({
    openFile,openExternal,capabilities,openUrlInPanel,readPreview,locate,peekLocate,invalidateLocate,onPreviewFileHint,
    // The composer draft key is known for ordinary conversations only.
    ...(targetKind==='conversation'?{attach}:{}),
  }),[openFile,openExternal,capabilities,openUrlInPanel,readPreview,locate,peekLocate,invalidateLocate,onPreviewFileHint,attach,targetKind]);
  const [selected, setSelected] = useState(saved.selected);
  const [width, setWidth] = useState(saved.width);
  const widthRef = useRef(width);
  widthRef.current = width;
  const [chatReserve, setChatReserve] = useState(0);
  const [list, setList] = useState<BrowserList | null>(null);
  const listRef = useRef<BrowserList | null>(list);
  listRef.current = list;
  const [error, setError] = useState<ReturnType<typeof toApiError> | null>(null);
  const [listError, setListError] = useState<ReturnType<typeof toApiError> | null>(null);
  const [busy, setBusy] = useState('');
  const [pendingOpens, setPendingOpens] = useState<PendingBrowserOpen[]>([]);
  const pendingOpensRef = useRef<PendingBrowserOpen[]>([]);
  pendingOpensRef.current = pendingOpens;
  const updatePendingOpens = useCallback((updater: (previous: PendingBrowserOpen[]) => PendingBrowserOpen[]) => {
    const next = updater(pendingOpensRef.current);
    pendingOpensRef.current = next;
    setPendingOpens(next);
  }, []);
  const pendingPreviewAborts = useRef(new Map<string, AbortController>());
  const startedBackendOpenIds = useRef(new Set<string>());
  const verifyingFileRefs = useRef(new Map<string, Promise<void>>());
  const cancelledOpenIds = useRef(new Set<string>());
  const openFileUnsupported = useRef(false);
  const prewarmUnsupported = useRef(false);
  useEffect(() => {
    hasHtmlHintRef.current = false;
    lastPrewarmAtRef.current = 0;
    if (prewarmTimerRef.current) {
      clearTimeout(prewarmTimerRef.current);
      prewarmTimerRef.current = null;
    }
    const aborts = pendingPreviewAborts.current;
    const started = startedBackendOpenIds.current;
    const verifying = verifyingFileRefs.current;
    return () => {
      if (prewarmTimerRef.current) {
        clearTimeout(prewarmTimerRef.current);
        prewarmTimerRef.current = null;
      }
      for (const controller of aborts.values()) controller.abort();
      aborts.clear();
      started.clear();
      verifying.clear();
      pendingOpensRef.current = [];
      setPendingOpens([]);
    };
  }, [preferenceKey]);
  const handledPopupIds = useRef(new Set<string>());
  const pendingPopupSelect = useRef<{ parentId: string; childId: string } | null>(null);
  const [dismissedPopups, setDismissedPopups] = useState<Record<string, Set<string>>>({});
  const [adding, setAdding] = useState(false);
  const addingRef = useRef(adding);
  addingRef.current = adding;
  const [website, setWebsite] = useState('');
  const [websiteError, setWebsiteError] = useState('');
  const revealed = useRef(new Set(saved.revealed));
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const wrapper = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const [panelBounds, setPanelBounds] = useState({ top: 40, bottom: 12, width:0, right:0 });
  const resizer = useRef<{ pointer: number; startX: number; startWidth: number } | null>(null);
  const loading = useRef(false);
  const alive = useRef(true);
  const base: TaskBrowserBase = { project_id: projectId, target };
  const schedulePrewarm = useCallback(() => {
    if (viewer || prewarmUnsupported.current || !alive.current) return;
    const currentList = listRef.current;
    if (!currentList || currentList.capabilities?.prewarm !== true || currentList.auto_open === false) return;
    const currentActiveCount = currentList.tabs.filter((tab) => tab.active && !hiddenByCloseRef.current(tab.browser_id)).length;
    if (currentActiveCount >= 8) return;
    const now = Date.now();
    if (prewarmTimerRef.current || now - lastPrewarmAtRef.current < 5000) return;
    const scopeAtSchedule = preferenceKey;
    prewarmTimerRef.current = setTimeout(() => {
      prewarmTimerRef.current = null;
      if (!alive.current || currentScope.current !== scopeAtSchedule || prewarmUnsupported.current) return;
      const latest = listRef.current;
      if (!latest || latest.capabilities?.prewarm !== true || latest.auto_open === false) return;
      const latestActive = latest.tabs.filter((tab) => tab.active && !hiddenByCloseRef.current(tab.browser_id)).length;
      if (latestActive >= 8) return;
      lastPrewarmAtRef.current = Date.now();
      const panel = panelRef.current;
      void read('task_browsers.prewarm', {
        project_id: projectId,
        target: { kind: targetKind, id: targetId },
        width: Math.max(320, Math.min(1600, Math.round(panel?.clientWidth || widthRef.current || 480))),
        height: Math.max(240, Math.min(1200, Math.round((panel?.clientHeight || window.innerHeight || 800) - 176))),
      }).catch((failure) => {
        if (toApiError(failure).code === 'NOT_FOUND') prewarmUnsupported.current = true;
      });
    }, 250);
  }, [viewer, preferenceKey, projectId, targetKind, targetId]);
  schedulePrewarmRef.current = schedulePrewarm;
  const listCanPrewarm = list?.capabilities?.prewarm === true && list.auto_open !== false;
  useEffect(() => {
    if (!listCanPrewarm) return;
    if ((open && tool === 'browser') || hasHtmlHintRef.current) {
      schedulePrewarm();
    }
  }, [listCanPrewarm, open, tool, schedulePrewarm]);
  useEffect(()=>{
    if(!active)return;
    const shortcut=(event:KeyboardEvent)=>{
      if(!event.ctrlKey || event.altKey || event.metaKey || event.code!=='Backquote')return;
      event.preventDefault();event.stopPropagation();
      if(open && toolRef.current==='terminal' && !viewer)collapsePanelRef.current();
      else selectToolRef.current('terminal');
    };
    const storage=(event:StorageEvent)=>{
      if(event.key!==preferenceKey)return;
      const nextPreference=preference(preferenceKey), next=nextPreference.tool;
      if(!(viewer && next==='swarm')){toolRef.current=next;setTool(next);if(next==='terminal')setTerminalVisited(true);}
      if(nextPreference.autoOpenSuppressed){autoOpenSuppressedRef.current=true;setAutoOpenSuppressed(true);}
      if(nextPreference.manualTool){manualToolRef.current=true;setManualTool(true);}
    };
    window.addEventListener('keydown',shortcut,true);window.addEventListener('storage',storage);
    return()=>{window.removeEventListener('keydown',shortcut,true);window.removeEventListener('storage',storage);};
  },[active,preferenceKey,open,viewer]);
  const mergeRevealed = useCallback(() => {
    revealed.current = mergeBrowserRevealed(revealed.current, preference(preferenceKey).revealed);
  }, [preferenceKey]);
  const collapsePanel = () => {
    if (viewer) { void browserDockBridge()?.closeBrowserViewer?.(); return; }
    if (toolRef.current === 'overview') writeOverviewOpenPref(false);
    autoOpenSuppressedRef.current = true;
    setAutoOpenSuppressed(true);
    mergeRevealed();
    openRef.current = false;
    setOpen(false);
    try {
      localStorage.setItem(preferenceKey, JSON.stringify({
        ...preference(preferenceKey),
        open: false,
        tool: toolRef.current,
        autoOpenSuppressed: true,
        manualTool: manualToolRef.current,
        revealed: [...revealed.current],
      }));
    } catch {}
  };
  const collapsePanelRef = useRef(collapsePanel);
  collapsePanelRef.current = collapsePanel;
  const activeChangesRequest = changesState?.request ?? defaultChangesScope;
  const activeChangesRef = useRef(activeChangesRequest);
  activeChangesRef.current = activeChangesRequest;
  const openChanges = useCallback((request: ChangesPaneRequest) => {
    const nextRequest: ChangesPaneRequest = { projectId, ...request };
    activeChangesRef.current = nextRequest;
    setChangesState({ request: nextRequest, nonce: Date.now() });
    selectToolRef.current('changes', true);
  }, [projectId]);
  const toggleChanges = useCallback((request: ChangesPaneRequest) => {
    const currentScope = activeChangesRef.current;
    const sameScope =
      openRef.current &&
      toolRef.current === 'changes' &&
      currentScope?.conversationId === request.conversationId &&
      Boolean(currentScope?.team) === Boolean(request.team) &&
      (currentScope?.sessionId ?? '') === (request.sessionId ?? '');
    if (sameScope) collapsePanelRef.current();
    else openChanges(request);
  }, [openChanges]);
  // Retire any legacy expanded/detached dock, but never open a separate native window.
  // The shared tools panel now belongs to this Owner document.
  useBrowserDock({ project_id: projectId, ...target }, false, width, viewer, collapsePanel);
  const hasDockHostRect = Boolean(dockHostRect);
  useLayoutEffect(() => {
    const element = wrapper.current;
    if (!element || viewer || hasDockHostRect) return;
    const measure = () => {
      const rect = element.getBoundingClientRect();
      const next={top:Math.max(0,rect.top),bottom:Math.max(0,window.innerHeight-rect.bottom),width:rect.width,right:rect.right};
      setPanelBounds(previous=>previous.top===next.top&&previous.bottom===next.bottom&&previous.width===next.width&&previous.right===next.right?previous:next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    window.addEventListener('resize', measure);
    return () => { observer.disconnect(); window.removeEventListener('resize', measure); };
  }, [open, viewer, hasDockHostRect]);
  const closePanel = () => {
    collapsePanel();
  };
  const reload = useCallback(async (signal?: AbortSignal) => {
    if (loading.current || !alive.current) return;
    loading.current = true;
    try {
      const value = await read('task_browsers.list', { project_id: projectId, target:{kind:targetKind,id:targetId} }, signal);
      if (!alive.current || signal?.aborted || currentScope.current!==preferenceKey) return;
      // Only an explicit closed backend state settles an uncertain close.
      // A stale active list cannot bring a detached closing surface back.
      for(const tab of value.tabs)if(['closed','closed_after_restart','closed_unexpected'].includes(tab.status)){
        const key=closeKey(preferenceKey,tab.browser_id),entry=browserCloses.get()[key];
        const original=intents.get().filter(intent=>closeIntent(intent,projectId,{kind:targetKind,id:targetId})===tab.browser_id);
        // Backend terminal display state can precede native process cleanup.
        // Pending RPCs retain their own result; an uncertain result requires
        // explicit cleanup confirmation rather than absence from the live list.
        if(entry?.phase==='pending'||original.some(intent=>!intent.error))continue;
        if(entry?.phase!=='confirmed'&&(!('cleanup_pending'in tab)||tab.cleanup_pending!==false))continue;
        if(entry){const next={...browserCloses.get()};delete next[key];browserCloses.set(next);}
        setCloseFailures(previous=>{if(!previous[key])return previous;const next={...previous};delete next[key];return next;});
        for(const intent of original)forgetIntent(intent.requestId);
      }
      const active = value.tabs.filter((tab) => tab.active&&!hiddenByClose(tab.browser_id));
      revealed.current = mergeBrowserRevealed(revealed.current, preference(preferenceKey).revealed);
      const pendingOpenIds = new Set(pendingOpensRef.current.map((item) => item.id));
      const added = newlyReadyBrowserTabs(
        value.tabs.filter((tab) => !hiddenByClose(tab.browser_id) && !pendingOpenIds.has(tab.browser_id)),
        revealed.current,
      );
      for (const tab of added) revealed.current.add(tab.browser_id);
      revealed.current = new Set([...revealed.current].slice(-100));
      if (added.length) {
        try { localStorage.setItem(preferenceKey, JSON.stringify({ ...preference(preferenceKey),
          revealed: [...revealed.current] })); } catch {}
      }
      listRef.current = value;
      setList(value);
      setListError(null);
      const pendingSelect = pendingPopupSelect.current;
      if (pendingSelect && active.some((tab) => tab.browser_id === pendingSelect.childId)) {
        pendingPopupSelect.current = null;
        if (selectedRef.current === pendingSelect.parentId || !active.some((tab) => tab.browser_id === selectedRef.current)) {
          selectedRef.current = pendingSelect.childId;
          setSelected(pendingSelect.childId);
          setAdding(false);
        }
      } else if (added.length) {
        // Keep the current page selected while background work arrives. The first
        // ready page is handled below; later pages use the unread marker.
        const viewingPending = pendingOpensRef.current.some((item) => item.id === selectedRef.current);
        if(!viewingPending && !active.some(tab=>tab.browser_id===selectedRef.current))setSelected(added[0].browser_id);
        const firstReady = !hasSeenReadyBrowser.current;
        hasSeenReadyBrowser.current = true;
        if (firstReady && !autoOpenSuppressedRef.current) {
          // The first Agent-created page is the useful hand-off point: show it
          // immediately and switch to Browser so the user sees the result.
          toolRef.current='browser';
          setTool('browser');
          setBrowserUnread(false);
          openRef.current = true;
          setOpen(true);
        } else if (!(openRef.current && toolRef.current === 'browser')) {
          // Once the user has collapsed the panel, later pages stay in the
          // background but leave a visible unread marker on Browser.
          setBrowserUnread(true);
        }
      } else if (
        !pendingOpensRef.current.some((item) => item.id === selectedRef.current) &&
        !active.some((tab) => tab.browser_id === selectedRef.current)
      ) {
        setSelected(active[0]?.browser_id ?? pendingOpensRef.current[0]?.id ?? '');
      }
    } catch (failure) {
      if (alive.current && !signal?.aborted&&currentScope.current===preferenceKey) setListError(toApiError(failure));
    } finally { loading.current = false; }
  }, [projectId, targetKind, targetId,preferenceKey,hiddenByClose]);
  useEffect(() => {
    alive.current = true;
    const controller = new AbortController();
    void reload(controller.signal);
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void reload(controller.signal);
    }, 2500);
    const visible = () => { if (document.visibilityState === 'visible') void reload(controller.signal); };
    const onNativeViewEvent = (event: Event) => {
      const detail = (event as CustomEvent<Record<string, unknown>>).detail;
      if (detail?.reason === 'new_window') void reload(controller.signal);
    };
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('crossnode:browser-view-state', onNativeViewEvent);
    return () => {
      alive.current = false;
      controller.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('crossnode:browser-view-state', onNativeViewEvent);
    };
  }, [reload]);
  useEffect(() => {
    mergeRevealed();
    try { localStorage.setItem(preferenceKey, JSON.stringify({
      ...preference(preferenceKey), ...(viewer ? {} : { open }), selected, width, tool,
      autoOpenSuppressed, manualTool, revealed: [...revealed.current],
    })); } catch {}
  }, [preferenceKey, open, selected, width, tool, autoOpenSuppressed, manualTool, viewer, mergeRevealed]);

  const activeTabs = list?.tabs.filter((tab) => tab.active&&!hiddenByClose(tab.browser_id)) ?? [];
  const openingCount = pendingOpens.filter((item) => item.status === 'opening').length;
  const activeCount=(list?.tabs.filter(tab=>tab.active).length??0) + openingCount;
  const closeIds=[...new Set([...Object.values(closeStates).filter(value=>value.scope===preferenceKey).map(value=>value.browserId),
    ...Object.values(closeFailures).filter(value=>value.scope===preferenceKey).map(value=>value.browserId),
    ...savedIntents.flatMap(intent=>{const id=closeIntent(intent,projectId,target);return id?[id]:[];})])];
  const closeFeedback=closeIds.map(id=>closingFor(id)).filter((value):value is BrowserClose=>!!value&&value.phase!=='confirmed');
  const current = activeTabs.find((tab) => tab.browser_id === selected);
  const currentPending = !current ? pendingOpens.find((item) => item.id === selected) : undefined;
  const [fallbackTab, setFallbackTab] = useState('');
  const runningServices = list?.services.filter((service) => service.status === 'running') ?? [];
  const run = async (name: string, work: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(name); setError(null);
    try { await work(); if(alive.current&&currentScope.current===preferenceKey)await reload(); }
    catch (failure) { if (alive.current&&currentScope.current===preferenceKey) setError(toApiError(failure)); }
    finally { if (alive.current&&currentScope.current===preferenceKey) setBusy(''); }
  };
  const cancelPendingOpen = (openId: string) => {
    cancelledOpenIds.current.add(openId);
    const controller = pendingPreviewAborts.current.get(openId);
    if (controller) {
      controller.abort();
      pendingPreviewAborts.current.delete(openId);
    }
    const hadBackendOpen = startedBackendOpenIds.current.has(openId);
    startedBackendOpenIds.current.delete(openId);
    updatePendingOpens((previous) => previous.filter((item) => item.id !== openId));
    const remaining = pendingOpensRef.current;
    if (selectedRef.current === openId) {
      const fallback = activeTabs[0]?.browser_id ?? remaining[0]?.id ?? '';
      selectedRef.current = fallback;
      setSelected(fallback);
    }
    if (hadBackendOpen) {
      void mutate('task_browsers.close', { ...base, browser_id: openId }, tr('取消打开页面', 'Cancel opening page'), { project_id: projectId }).catch(() => {});
    }
  };
  const dismissPendingOpen = (openId: string) => {
    const controller = pendingPreviewAborts.current.get(openId);
    if (controller) {
      controller.abort();
      pendingPreviewAborts.current.delete(openId);
    }
    startedBackendOpenIds.current.delete(openId);
    updatePendingOpens((previous) => previous.filter((item) => item.id !== openId));
    const remaining = pendingOpensRef.current;
    if (selectedRef.current === openId) {
      const fallback = activeTabs[0]?.browser_id ?? remaining[0]?.id ?? '';
      selectedRef.current = fallback;
      setSelected(fallback);
    }
  };
  const acceptOpenedTab = (id: string, tab: BrowserList['tabs'][number]) => {
    revealed.current.add(tab.browser_id);
    hasSeenReadyBrowser.current = true;
    setList((previous) => {
      const next: BrowserList = previous
        ? { ...previous, tabs: [tab, ...previous.tabs.filter((item) => item.browser_id !== tab.browser_id)] }
        : {
            tabs: [tab],
            recent_previews: [],
            services: [],
            auto_open: true,
            app_mode: true,
            service_ids: [],
            web_enabled: true,
            capabilities: undefined,
          };
      listRef.current = next;
      return next;
    });
    // Only focus the newly opened tab if the user stayed on its opening placeholder;
    // if they collapsed the panel or switched away while loading, never steal focus.
    if (selectedRef.current === id) {
      selectedRef.current = tab.browser_id;
      setSelected(tab.browser_id);
      setAdding(false);
    }
    if (!(openRef.current && toolRef.current === 'browser')) {
      setBrowserUnread(true);
    }
  };
  const openResolvedProjectFile = async (
    id: string,
    preview: Extract<FilePreview, { kind: 'web' }>,
    scopeAtStart: string,
    signal: AbortSignal,
    fallbackLabel: string,
    freshTabsInput?: BrowserList['tabs'],
  ) => {
    const canonicalUrl = preview.file_url;
    const canonicalPath = preview.path;
    const canonicalKey = canonicalFileUrlKey(canonicalUrl) ?? canonicalUrl;
    const resolvedLabel = fileName(canonicalPath) || fallbackLabel;
    updatePendingOpens((previous) =>
      previous.map((item) =>
        item.id === id
          ? {
              ...item,
              url: canonicalUrl,
              label: resolvedLabel,
              canonicalFileKey: canonicalKey,
              canonicalFilePath: canonicalPath,
            }
          : item,
      ),
    );
    const canonicalIdentity: ProjectFileIdentity = {
      fileUrl: canonicalUrl,
      relativePath: canonicalPath,
      projectRoot: preview.root || projectRootRef.current || undefined,
    };

    // Coalesce if another request for the exact same canonical file is already in flight.
    const concurrentOther = pendingOpensRef.current.find(
      (item) =>
        item.id !== id &&
        item.status === 'opening' &&
        matchesPendingProjectFileOpen(item, '', canonicalIdentity),
    );
    if (concurrentOther) {
      updatePendingOpens((previous) => previous.filter((item) => item.id !== id));
      if (selectedRef.current === id) {
        selectedRef.current = concurrentOther.id;
        setSelected(concurrentOther.id);
        setAdding(false);
      }
      return;
    }

    // Check fresh active tabs in this project & task BEFORE enforcing the 4-tab limit.
    let freshTabs = freshTabsInput;
    if (!freshTabs) {
      try {
        const freshList = await read(
          'task_browsers.list',
          { project_id: projectId, target: { kind: targetKind, id: targetId } },
          signal,
        );
        if (!alive.current || currentScope.current !== scopeAtStart) return;
        if (cancelledOpenIds.current.has(id)) {
          cancelledOpenIds.current.delete(id);
          updatePendingOpens((previous) => previous.filter((item) => item.id !== id));
          return;
        }
        markBrowserOpenTiming(id, 'list');
        freshTabs = freshList.tabs;
        listRef.current = freshList;
        setList(freshList);
        setListError(null);
      } catch {
        freshTabs = listRef.current?.tabs ?? [];
      }
    }

    const scopeInfo = { projectId, target: { kind: targetKind, id: targetId } };
    const existingActive = freshTabs.find(
      (tab) =>
        tab.active &&
        !hiddenByCloseRef.current(tab.browser_id) &&
        matchesActiveProjectFileTab(tab, scopeInfo, canonicalIdentity),
    );
    if (existingActive) {
      updatePendingOpens((previous) => previous.filter((item) => item.id !== id));
      if (selectedRef.current === id) {
        selectedRef.current = existingActive.browser_id;
        setSelected(existingActive.browser_id);
        setAdding(false);
      }
      return;
    }

    // Only enforce the 8-tab limit once confirmed no active/opening tab matches this file.
    const liveActiveCount = freshTabs.filter(
      (tab) => tab.active && !hiddenByCloseRef.current(tab.browser_id),
    ).length;
    const otherOpeningCount = pendingOpensRef.current.filter(
      (item) => item.id !== id && item.status === 'opening' && item.stage !== 'resolving',
    ).length;
    if (liveActiveCount + otherOpeningCount >= 8) {
      const limitError = toApiError({
        code: 'BROWSER_LIMIT',
        message: tr('此会话已打开 8 个页面，关闭一个后可再打开。', 'Close a tab before opening more than eight task browsers.'),
      });
      updatePendingOpens((previous) =>
        previous.map((item) => (item.id === id ? { ...item, status: 'error', error: limitError } : item)),
      );
      return;
    }

    updatePendingOpens((previous) =>
      previous.map((item) => (item.id === id ? { ...item, stage: 'opening', url: canonicalUrl } : item)),
    );
    startedBackendOpenIds.current.add(id);
    revealed.current.add(id);
    const panel = panelRef.current;
    markBrowserOpenTiming(id, 'open_sent');
    const tab = await mutate(
      'task_browsers.open',
      {
        ...base,
        id,
        url: canonicalUrl,
        width: Math.max(320, Math.min(1600, Math.round(panel?.clientWidth ?? 900))),
        height: Math.max(240, Math.min(1200, Math.round((panel?.clientHeight ?? 900) - 176))),
        initial_snapshot: false,
      },
      tr('打开任务浏览器', 'Open task browser'),
      { project_id: projectId },
    );
    markBrowserOpenTiming(id, 'open_returned');
    attachBrowserOpenBackendTiming(id, tab.timing);
    startedBackendOpenIds.current.delete(id);
    if (!alive.current || currentScope.current !== scopeAtStart) return;
    updatePendingOpens((previous) => previous.filter((item) => item.id !== id));
    if (cancelledOpenIds.current.has(id)) {
      cancelledOpenIds.current.delete(id);
      void mutate('task_browsers.close', { ...base, browser_id: tab.browser_id }, tr('关闭任务浏览器', 'Close task browser'), { project_id: projectId }).catch(() => {});
      return;
    }
    acceptOpenedTab(id, tab);
    void reload();
  };
  const openProjectFileInBrowser = (
    ref: FileRef,
    options?: { reusePendingId?: string; knownFileUrl?: string; knownRelativePath?: string },
  ) => {
    const scopeAtStart = preferenceKey;
    const scopeInfo = { projectId, target: { kind: targetKind, id: targetId } };
    const parsedInput = normalizeProjectFileInput(ref.path, projectRootRef.current);
    const preliminaryIdentity: ProjectFileIdentity = {
      ...(options?.knownFileUrl
        ? { fileUrl: options.knownFileUrl }
        : parsedInput.fileUrlKey
          ? { fileUrl: parsedInput.fileUrlKey }
          : {}),
      ...(options?.knownRelativePath
        ? { relativePath: options.knownRelativePath }
        : parsedInput.relativePath
          ? { relativePath: parsedInput.relativePath }
          : {}),
      ...(projectRootRef.current ? { projectRoot: projectRootRef.current } : {}),
    };
    const rawKey = parsedInput.rawKey;

    selectToolRef.current('browser', true);
    setAdding(false);
    setError(null);

    // 1. Merge into an existing in-flight open for the same file.
    const matchingPending = pendingOpensRef.current.find((item) => {
      if (item.status !== 'opening') return false;
      if (options?.reusePendingId && item.id === options.reusePendingId) return false;
      return matchesPendingProjectFileOpen(item, rawKey, preliminaryIdentity);
    });
    if (matchingPending) {
      selectedRef.current = matchingPending.id;
      setSelected(matchingPending.id);
      setAdding(false);
      return;
    }

    // 2. If an active tab already appears to display this file, focus it immediately with zero
    //    unmount/flicker and verify live document identity against Host in the background.
    const cachedActive = (listRef.current?.tabs ?? []).filter(
      (tab) => tab.active && !hiddenByCloseRef.current(tab.browser_id),
    );
    const likelyActive = !options?.reusePendingId
      ? cachedActive.find((tab) => matchesActiveProjectFileTab(tab, scopeInfo, preliminaryIdentity))
      : undefined;
    if (likelyActive) {
      selectedRef.current = likelyActive.browser_id;
      setSelected(likelyActive.browser_id);
      setAdding(false);
      if (verifyingFileRefs.current.has(rawKey)) return;
      let verifyPromise: Promise<void> | undefined;
      verifyPromise = (async () => {
        const controller = new AbortController();
        const verifyKey = 'verify:' + rawKey;
        pendingPreviewAborts.current.set(verifyKey, controller);
        try {
          const [previewResult, listResult] = await Promise.allSettled([
            read('files.preview', { project_id: projectId, ...(workspaceId ? { workspace_id: workspaceId } : {}), path: ref.path }, controller.signal),
            read(
              'task_browsers.list',
              { project_id: projectId, target: { kind: targetKind, id: targetId } },
              controller.signal,
            ),
          ]);
          pendingPreviewAborts.current.delete(verifyKey);
          if (!alive.current || currentScope.current !== scopeAtStart) return;
          const freshList = listResult.status === 'fulfilled' ? listResult.value : listRef.current;
          if (listResult.status === 'fulfilled') {
            listRef.current = listResult.value;
            setList(listResult.value);
            setListError(null);
          }
          const freshTabs = freshList?.tabs ?? [];
          if (previewResult.status === 'fulfilled') {
            const preview = previewResult.value;
            if (preview.root) {
              projectRootRef.current = preview.root;
              setProjectRoot(preview.root);
            }
            if (preview.kind !== 'web') return;
            const authoritative: ProjectFileIdentity = {
              fileUrl: preview.file_url,
              relativePath: preview.path,
              projectRoot: preview.root || projectRootRef.current || undefined,
            };
            const confirmed = freshTabs.find(
              (tab) =>
                tab.active &&
                !hiddenByCloseRef.current(tab.browser_id) &&
                matchesActiveProjectFileTab(tab, scopeInfo, authoritative),
            );
            if (confirmed) {
              if (
                openRef.current &&
                toolRef.current === 'browser' &&
                (selectedRef.current === likelyActive.browser_id || !selectedRef.current)
              ) {
                selectedRef.current = confirmed.browser_id;
                setSelected(confirmed.browser_id);
                setAdding(false);
              }
              return;
            }
            // The previously matched tab navigated to another document or closed before this click.
            if (!(openRef.current && toolRef.current === 'browser')) return;
            const id = newId('task-browser');
            const label = fileName(preview.path) || fileName(ref.path) || ref.path;
            const entry: PendingBrowserOpen = {
              id,
              url: preview.file_url,
              preview: {
                kind: 'project_file',
                node_id: 'local',
                node_label: '',
                original_port: 0,
                original_origin: '',
                forwarded: false,
              },
              label,
              isLocalOrService: true,
              status: 'opening',
              stage: 'opening',
              fileRef: ref,
              rawFileKey: rawKey,
              canonicalFileKey: canonicalFileUrlKey(preview.file_url) ?? undefined,
              canonicalFilePath: preview.path,
            };
            updatePendingOpens((previous) => [entry, ...previous.filter((item) => item.id !== id)]);
            if (selectedRef.current === likelyActive.browser_id || !selectedRef.current) {
              selectedRef.current = id;
              setSelected(id);
              setAdding(false);
            }
            const openController = new AbortController();
            pendingPreviewAborts.current.set(id, openController);
            try {
              await openResolvedProjectFile(id, preview, scopeAtStart, openController.signal, label, freshTabs);
            } catch (failure) {
              pendingPreviewAborts.current.delete(id);
              startedBackendOpenIds.current.delete(id);
              if (!alive.current || currentScope.current !== scopeAtStart) return;
              if (cancelledOpenIds.current.has(id)) {
                cancelledOpenIds.current.delete(id);
                updatePendingOpens((previous) => previous.filter((item) => item.id !== id));
                return;
              }
              const apiError = toApiError(failure);
              updatePendingOpens((previous) =>
                previous.map((item) => (item.id === id ? { ...item, status: 'error', error: apiError } : item)),
              );
              void reload();
            } finally {
              pendingPreviewAborts.current.delete(id);
            }
          } else {
            // File read failed: if the active tab is still displaying the loaded page, keep it;
            // otherwise surface the real file-read error in the Browser panel.
            const stillShowing = freshTabs.find(
              (tab) =>
                tab.browser_id === likelyActive.browser_id &&
                tab.active &&
                !hiddenByCloseRef.current(tab.browser_id) &&
                matchesActiveProjectFileTab(tab, scopeInfo, preliminaryIdentity),
            );
            if (stillShowing || !(openRef.current && toolRef.current === 'browser')) return;
            const id = newId('task-browser');
            const label = fileName(ref.path) || ref.path;
            const apiError = toApiError(previewResult.reason);
            updatePendingOpens((previous) => [
              {
                id,
                preview: {
                  kind: 'project_file',
                  node_id: 'local',
                  node_label: '',
                  original_port: 0,
                  original_origin: '',
                  forwarded: false,
                },
                label,
                isLocalOrService: true,
                status: 'error',
                error: apiError,
                fileRef: ref,
                rawFileKey: rawKey,
              },
              ...previous.filter((item) => item.id !== id),
            ]);
            selectedRef.current = id;
            setSelected(id);
            setAdding(false);
          }
        } finally {
          pendingPreviewAborts.current.delete(verifyKey);
          if (verifyingFileRefs.current.get(rawKey) === verifyPromise) {
            verifyingFileRefs.current.delete(rawKey);
          }
        }
      })();
      verifyingFileRefs.current.set(rawKey, verifyPromise);
      return;
    }

    // 3. No active tab matches yet: show Frame-1 placeholder directly in the Browser panel,
    //    reuse any prior error card for the same file, then resolve and open in the same slot.
    const existingError = !options?.reusePendingId
      ? pendingOpensRef.current.find(
          (item) => item.status === 'error' && matchesPendingProjectFileOpen(item, rawKey, preliminaryIdentity),
        )
      : undefined;
    const id = options?.reusePendingId ?? existingError?.id ?? newId('task-browser');
    const label = fileName(options?.knownRelativePath || ref.path) || ref.path;
    const entry: PendingBrowserOpen = {
      id,
      ...(options?.knownFileUrl ? { url: options.knownFileUrl } : {}),
      preview: {
        kind: 'project_file',
        node_id: 'local',
        node_label: '',
        original_port: 0,
        original_origin: '',
        forwarded: false,
      },
      label,
      isLocalOrService: true,
      status: 'opening',
      stage: 'resolving',
      fileRef: ref,
      rawFileKey: rawKey,
      ...(options?.knownFileUrl ? { canonicalFileKey: canonicalFileUrlKey(options.knownFileUrl) ?? undefined } : {}),
      ...(options?.knownRelativePath ? { canonicalFilePath: options.knownRelativePath } : {}),
    };
    startBrowserOpenTiming(id);
    cancelledOpenIds.current.delete(id);
    updatePendingOpens((previous) => [entry, ...previous.filter((item) => item.id !== id)]);
    selectedRef.current = id;
    setSelected(id);
    setAdding(false);

    const controller = new AbortController();
    pendingPreviewAborts.current.set(id, controller);
    void (async () => {
      try {
        const useSingleRpc = listRef.current?.capabilities?.open_file === true && !openFileUnsupported.current;
        if (useSingleRpc) {
          startedBackendOpenIds.current.add(id);
          revealed.current.add(id);
          const panel = panelRef.current;
          markBrowserOpenTiming(id, 'open_sent');
          let opened: Data<'task_browsers.open_file'> | null = null;
          try {
            opened = await mutate(
              'task_browsers.open_file',
              {
                ...base,
                id,
                path: ref.path,
                width: Math.max(320, Math.min(1600, Math.round(panel?.clientWidth || widthRef.current || 480))),
                height: Math.max(240, Math.min(1200, Math.round((panel?.clientHeight || window.innerHeight || 800) - 176))),
                initial_snapshot: false,
              },
              tr('打开任务浏览器', 'Open task browser'),
              { project_id: projectId },
            );
          } catch (singleError) {
            const apiErr = toApiError(singleError);
            if (apiErr.code === 'NOT_FOUND' && /Unsupported procedure/i.test(apiErr.message)) {
              openFileUnsupported.current = true;
              startedBackendOpenIds.current.delete(id);
            } else {
              throw singleError;
            }
          }
          if (opened) {
            startedBackendOpenIds.current.delete(id);
            markBrowserOpenTiming(id, 'open_returned');
            attachBrowserOpenBackendTiming(id, opened.timing);
            if (!alive.current || currentScope.current !== scopeAtStart) return;
            if (opened.preview?.root) {
              projectRootRef.current = opened.preview.root;
              setProjectRoot(opened.preview.root);
            }
            if (opened.status === 'non_web') {
              finishBrowserOpenTiming(id, 'cancelled');
              pendingPreviewAborts.current.delete(id);
              updatePendingOpens((previous) => previous.filter((item) => item.id !== id));
              if (selectedRef.current === id && openRef.current && toolRef.current === 'browser') {
                openInFilesPane(ref);
              }
              return;
            }
            updatePendingOpens((previous) => previous.filter((item) => item.id !== id));
            if (cancelledOpenIds.current.has(id)) {
              cancelledOpenIds.current.delete(id);
              finishBrowserOpenTiming(id, 'cancelled');
              if (opened.status === 'opened') {
                void mutate('task_browsers.close', { ...base, browser_id: opened.tab.browser_id }, tr('关闭任务浏览器', 'Close task browser'), { project_id: projectId }).catch(() => {});
              }
              return;
            }
            if (opened.status === 'reused') {
              finishBrowserOpenTiming(id, 'visible');
            }
            acceptOpenedTab(id, opened.tab);
            void reload();
            return;
          }
        }
        // Fallback for older Hosts without `task_browsers.open_file`: resolve preview and list in parallel.
        const [preview, listResult] = await Promise.all([
          read('files.preview', { project_id: projectId, ...(workspaceId ? { workspace_id: workspaceId } : {}), path: ref.path }, controller.signal),
          read(
            'task_browsers.list',
            { project_id: projectId, target: { kind: targetKind, id: targetId } },
            controller.signal,
          ).then(
            (value) => ({ ok: true as const, value }),
            () => ({ ok: false as const }),
          ),
        ]);
        markBrowserOpenTiming(id, 'preview');
        if (!alive.current || currentScope.current !== scopeAtStart) return;
        if (cancelledOpenIds.current.has(id)) {
          cancelledOpenIds.current.delete(id);
          finishBrowserOpenTiming(id, 'cancelled');
          updatePendingOpens((previous) => previous.filter((item) => item.id !== id));
          return;
        }
        let freshTabs: BrowserList['tabs'] | undefined;
        if (listResult.ok) {
          markBrowserOpenTiming(id, 'list');
          freshTabs = listResult.value.tabs;
          listRef.current = listResult.value;
          setList(listResult.value);
          setListError(null);
        }
        if (preview.root) {
          projectRootRef.current = preview.root;
          setProjectRoot(preview.root);
        }
        if (preview.kind !== 'web') {
          finishBrowserOpenTiming(id, 'cancelled');
          pendingPreviewAborts.current.delete(id);
          updatePendingOpens((previous) => previous.filter((item) => item.id !== id));
          if (selectedRef.current === id && openRef.current && toolRef.current === 'browser') {
            openInFilesPane(ref);
          }
          return;
        }
        await openResolvedProjectFile(id, preview, scopeAtStart, controller.signal, label, freshTabs);
      } catch (failure) {
        startedBackendOpenIds.current.delete(id);
        finishBrowserOpenTiming(id, cancelledOpenIds.current.has(id) ? 'cancelled' : 'failed');
        if (!alive.current || currentScope.current !== scopeAtStart) return;
        if (cancelledOpenIds.current.has(id)) {
          cancelledOpenIds.current.delete(id);
          updatePendingOpens((previous) => previous.filter((item) => item.id !== id));
          return;
        }
        const apiError = toApiError(failure);
        updatePendingOpens((previous) =>
          previous.map((item) => (item.id === id ? { ...item, status: 'error', error: apiError } : item)),
        );
        void reload();
      } finally {
        pendingPreviewAborts.current.delete(id);
      }
    })();
  };
  const openProjectFileUrlInBrowser = (fileUrl: string, relativePath?: string) => {
    openProjectFileInBrowser(
      { path: relativePath || fileUrl },
      {
        knownFileUrl: fileUrl,
        ...(relativePath ? { knownRelativePath: relativePath } : {}),
      },
    );
  };
  openProjectFileInBrowserRef.current = openProjectFileInBrowser;
  const create = (source: { service_id: string } | { url: string; profile_mode?: 'named'; profile_id?: string }, options?: { revealImmediately?: boolean }) => {
    if ('url' in source && /^file:\/\//i.test(source.url.trim())) {
      openProjectFileUrlInBrowser(source.url);
      return;
    }
    if (activeCount >= 8) {
      setError(toApiError({ code: 'BROWSER_LIMIT', message: tr('此会话已打开 8 个页面，关闭一个后可再打开。', 'Close a tab before opening more than eight task browsers.') }));
      return;
    }
    const id = newId('task-browser');
    const scopeAtStart = preferenceKey;
    const service = 'service_id' in source ? list?.services.find((item) => item.id === source.service_id) : undefined;
    const url = 'url' in source ? source.url : service?.url;
    const isLocalOrService = 'service_id' in source || isLoopbackAddress(url);
    const label = ('service_id' in source ? (service?.label || source.service_id) : formatBrowserDestination(url)) || tr('网页', 'Web page');
    const entry: PendingBrowserOpen = {
      id,
      ...source,
      label,
      isLocalOrService,
      status: 'opening',
      stage: 'opening',
    };
    setError(null);
    updatePendingOpens((previous) => [entry, ...previous.filter((item) => item.id !== id)]);
    setAdding(false);
    setWebsite('');
    if (options?.revealImmediately || !selectedRef.current || addingRef.current) {
      selectedRef.current = id;
      setSelected(id);
    }
    startedBackendOpenIds.current.add(id);
    revealed.current.add(id);
    void (async () => {
      try {
        const panel = panelRef.current;
        const bridge = embeddedBrowser();
        let native: Awaited<ReturnType<typeof prepareEmbeddedBrowser>> | undefined;
        // Public web pages honor the saved engine: a real Edge window never binds an embedded WebView2.
        const isPublicWeb = 'url' in source && !isLocalOrService;
        const effectiveEngine = list?.edge_bridge_available && (list?.browser_engine ?? 'edge_bridge') === 'edge_bridge'
          ? 'edge_bridge' : 'embedded';
        const useEdgeBridge = isPublicWeb && effectiveEngine === 'edge_bridge';
        if (bridge && !viewer && isPublicWeb && !useEdgeBridge) {
          try {
            native = await prepareEmbeddedBrowser(base, id, source);
          } catch {
            await bridge.close(id).catch(() => {});
            setFallbackTab(id);
          }
          if (cancelledOpenIds.current.has(id) || !alive.current || currentScope.current !== scopeAtStart) {
            startedBackendOpenIds.current.delete(id);
            await bridge.close(id).catch(() => {});
            return;
          }
        }
        const open = (browserId: string, attachment?: typeof native) => mutate(
          'task_browsers.open',
          {
            ...base,
            id: browserId,
            ...(attachment ? { native: attachment } : {}),
            ...(isPublicWeb ? { engine: useEdgeBridge ? 'edge_bridge' as const : 'embedded' as const } : {}),
            ...source,
            width: Math.max(320, Math.min(1600, Math.round(panel?.clientWidth ?? 900))),
            height: Math.max(240, Math.min(1200, Math.round((panel?.clientHeight ?? 900) - 176))),
            initial_snapshot: false,
          },
          tr('打开任务浏览器', 'Open task browser'),
          { project_id: projectId },
        );
        const tab = await open(id, native).catch(async failure => {
          if (!native || !bridge) throw failure;
          if (toApiError(failure).code !== 'NATIVE_ATTACH_FAILED') throw failure;
          await bridge.close(id).catch(() => {});
          if (cancelledOpenIds.current.has(id)) throw failure;
          const retryId = newId('task-browser');
          setFallbackTab(retryId);
          return open(retryId);
        });
        startedBackendOpenIds.current.delete(id);
        if (!alive.current || currentScope.current !== scopeAtStart) return;
        updatePendingOpens((previous) => previous.filter((item) => item.id !== id));
        if (cancelledOpenIds.current.has(id)) {
          cancelledOpenIds.current.delete(id);
          void mutate('task_browsers.close', { ...base, browser_id: tab.browser_id }, tr('关闭任务浏览器', 'Close task browser'), { project_id: projectId }).catch(() => {});
          return;
        }
        acceptOpenedTab(id, tab);
        void reload();
      } catch (failure) {
        startedBackendOpenIds.current.delete(id);
        if (!alive.current || currentScope.current !== scopeAtStart) return;
        if (cancelledOpenIds.current.has(id)) {
          cancelledOpenIds.current.delete(id);
          updatePendingOpens((previous) => previous.filter((item) => item.id !== id));
          return;
        }
        const apiError = toApiError(failure);
        updatePendingOpens((previous) =>
          previous.map((item) => (item.id === id ? { ...item, status: 'error', error: apiError } : item)),
        );
        void reload();
      }
    })();
  };
  const handlePopupNotice = useCallback(
    (parentId: string, notice: BrowserPopupNotice) => {
      if (handledPopupIds.current.has(notice.id)) return;
      handledPopupIds.current.add(notice.id);
      if (handledPopupIds.current.size > 128) {
        handledPopupIds.current.delete(handledPopupIds.current.values().next().value!);
      }
      if (notice.kind === 'opened' && notice.browser_id) {
        if (!notice.background) {
          pendingPopupSelect.current = { parentId, childId: notice.browser_id };
        }
        void reload();
      }
    },
    [reload],
  );
  const dismissPopupNotice = useCallback((browserId: string, noticeId: string) => {
    setDismissedPopups((previous) => {
      const next = new Set(previous[browserId] ?? []);
      next.add(noticeId);
      return { ...previous, [browserId]: next };
    });
  }, []);
  const reopenTerminalPreview = (terminalId: string, url: string, preview?: BrowserPreviewProvenance) => {
    if (activeCount >= 8) {
      setError(toApiError({ code: 'BROWSER_LIMIT', message: tr('此会话已打开 8 个页面，关闭一个后可再打开。', 'Close a tab before opening more than eight task browsers.') }));
      return;
    }
    const id = newId('terminal-browser');
    const scopeAtStart = preferenceKey;
    const label = (preview ? formatPreviewOriginBadge(preview).label : formatBrowserDestination(url)) || tr('终端预览', 'Terminal preview');
    const entry: PendingBrowserOpen = {
      id,
      url,
      terminal_id: terminalId,
      preview,
      label,
      isLocalOrService: true,
      status: 'opening',
    };
    setError(null);
    updatePendingOpens((previous) => [entry, ...previous.filter((item) => item.id !== id)]);
    setAdding(false);
    selectedRef.current = id;
    setSelected(id);
    startedBackendOpenIds.current.add(id);
    revealed.current.add(id);
    void (async () => {
      try {
        const tab = await mutate(
          'terminals.preview',
          { ...base, terminal_id: terminalId, id, url },
          tr('重新打开终端预览', 'Reopen terminal preview'),
          { project_id: projectId },
        );
        startedBackendOpenIds.current.delete(id);
        if (!alive.current || currentScope.current !== scopeAtStart) return;
        updatePendingOpens((previous) => previous.filter((item) => item.id !== id));
        if (cancelledOpenIds.current.has(id)) {
          cancelledOpenIds.current.delete(id);
          void mutate('task_browsers.close', { ...base, browser_id: tab.browser_id }, tr('关闭任务浏览器', 'Close task browser'), { project_id: projectId }).catch(() => {});
          return;
        }
        acceptOpenedTab(id, tab);
        void reload();
      } catch (failure) {
        finishBrowserOpenTiming(id, cancelledOpenIds.current.has(id) ? 'cancelled' : 'failed');
        startedBackendOpenIds.current.delete(id);
        if (!alive.current || currentScope.current !== scopeAtStart) return;
        if (cancelledOpenIds.current.has(id)) {
          cancelledOpenIds.current.delete(id);
          updatePendingOpens((previous) => previous.filter((item) => item.id !== id));
          return;
        }
        const apiError = toApiError(failure);
        updatePendingOpens((previous) =>
          previous.map((item) => (item.id === id ? { ...item, status: 'error', error: apiError } : item)),
        );
        void reload();
      }
    })();
  };
  const openWebsite = () => {
    try { const url = browserAddress(website); setWebsiteError(''); create({ url }); }
    catch (failure) { setWebsiteError(failure instanceof Error ? failure.message : tr("请输入有效的网址", "Enter a valid URL")); }
  };
  const close = (browserId: string) => {
    if(hiddenByClose(browserId))return;
    const key=closeKey(preferenceKey,browserId),tab=activeTabs.find(value=>value.browser_id===browserId);
    if(!tab)return;
    setCloseFailures(previous=>{const next={...previous};delete next[key];return next;});
    browserCloses.set({...browserCloses.get(),[key]:{scope:preferenceKey,browserId,title:tab.title,phase:'pending'}});
    if(selectedRef.current===browserId){
      const index=activeTabs.indexOf(tab),next=activeTabs[index+1]??activeTabs[index-1];
      selectedRef.current=next?.browser_id??'';setSelected(selectedRef.current);
    }
    void (async()=>{
      try{
        await mutate('task_browsers.close',{...base,browser_id:browserId},tr('关闭任务浏览器','Close task browser'),{project_id:projectId});
        if (tab.state?.presentation === 'native') await embeddedBrowser()?.close(browserId).catch(() => {});
        if (tab.state?.presentation === 'edge_bridge') {
          const closingPid = tab.state?.edge_pid;
          const hasPeerSharingPid = (listRef.current?.tabs ?? []).some(
            (other) =>
              other.browser_id !== browserId &&
              other.active &&
              !hiddenByCloseRef.current(other.browser_id) &&
              other.state?.presentation === 'edge_bridge' &&
              closingPid !== undefined &&
              other.state?.edge_pid === closingPid,
          );
          if (!hasPeerSharingPid) {
            await edgeHostBridge()?.edgeHostClose({
              browserId,
              ...(closingPid !== undefined ? { edgePid: closingPid } : {}),
            }).catch(() => {});
          }
        }
        browserCloses.set({...browserCloses.get(),[key]:{scope:preferenceKey,browserId,title:tab.title,phase:'confirmed'}});
        if(alive.current&&currentScope.current===preferenceKey)setList(previous=>{
          if(!previous)return previous;
          const nextTabs=previous.tabs.map(item=>
            item.browser_id===browserId?{...item,active:false,status:'closed',state:null}:item);
          const stillActive=nextTabs.some(item=>item.active&&!hiddenByClose(item.browser_id));
          const hasUnconfirmedClose=Object.values(browserCloses.get()).some(entry=>
            entry.scope===preferenceKey&&entry.browserId!==browserId&&entry.phase==='unknown');
          if(!stillActive&&!hasUnconfirmedClose&&!viewer&&toolRef.current==='browser'&&openRef.current&&!addingRef.current){
            queueMicrotask(()=>{
              if(alive.current&&currentScope.current===preferenceKey&&toolRef.current==='browser'&&openRef.current&&!addingRef.current)
                collapsePanelRef.current();
            });
          }
          return {...previous,tabs:nextTabs};
        });
      }catch(failure){
        const error=toApiError(failure,null,true);
        if(error.uncertain)browserCloses.set({...browserCloses.get(),[key]:{scope:preferenceKey,browserId,title:tab.title,phase:'unknown',error}});
        else{
          const next={...browserCloses.get()};delete next[key];browserCloses.set(next);
          if(alive.current&&currentScope.current===preferenceKey)setCloseFailures(previous=>({...previous,[key]:{scope:preferenceKey,browserId,title:tab.title,phase:'failed',error}}));
        }
      }finally{if(alive.current&&currentScope.current===preferenceKey)void reload();}
    })();
  };
  const configure = (enabled: boolean, serviceIds: string[], webEnabled?: boolean) => void run('configure', async () => {
    const result = await mutate('task_browsers.configure', { ...base, enabled, service_ids: serviceIds,
      ...(webEnabled === undefined ? {} : { web_enabled: webEnabled }) },
      tr("设置任务浏览器", "Task browser settings"), { project_id: projectId });
    if (alive.current&&currentScope.current===preferenceKey) setList(result);
  });
  const adjustWidth = (next: number) => {
    if (toolRef.current === 'overview') return;
    setWidth(Math.max(320, Math.min(960, next)));
  };
  createRef.current=create;
  const tools:Tool[]=[
    ...(canShowOverview ? (['overview'] as Tool[]) : []),
    ...(sideQuestionHost ? (['side_questions'] as Tool[]) : []),
    ...(swarmHost ? (['swarm'] as Tool[]) : []),
    ...(defaultChangesScope ? (['terminal','browser','files','changes'] as Tool[]) : (['terminal','browser','files'] as Tool[])),
  ];
  const currentFile=fileTabs.find(item=>item.path===selectedFile)??fileTabs[fileTabs.length-1];
  const [stage, setStage] = useState<'focus' | 'split' | null>(null);
  const [urlTab, setUrlTab] = useState<string | null>(null);
  const browserVisible = active && open && tool === 'browser';
  const expanded = !viewer && browserVisible && stage !== null;
  useEffect(() => {
    if (!browserVisible) setStage(null);
  }, [browserVisible, preferenceKey]);
  const shownTabs = current
    ? [current, ...(expanded && stage === 'split' ? activeTabs.filter(tab => tab !== current).slice(0, 3) : [])]
    : [];
  const isOverviewTool = tool === 'overview';
  const activeMinWidth = isOverviewTool ? OVERVIEW_FIXED_WIDTH : 320;
  const activeMaxWidth = isOverviewTool ? OVERVIEW_FIXED_WIDTH : 960;
  const desiredWidth = isOverviewTool ? OVERVIEW_FIXED_WIDTH : width;
  const effectiveBounds = dockHostRect ?? panelBounds;
  const effectiveReserve = dockHostRect?.callReserve ?? chatReserve;
  const effectiveMinChat = dockHostRect?.minChatWidth ?? 372;
  const split=effectiveBounds.width>=700;
  const maxSplitWidth=split?Math.max(activeMinWidth,effectiveBounds.width-effectiveMinChat-effectiveReserve):desiredWidth;
  const panelWidth=split?Math.min(desiredWidth,maxSplitWidth):desiredWidth;
  const wideTarget=Math.min(900,maxSplitWidth);
  const canToggleWide=!expanded&&!isOverviewTool&&split&&wideTarget>=600;
  const isWide=panelWidth>=660;
  const hostedInSplitDock = Boolean(dockHostElement && split);
  const [dockMounted, setDockMounted] = useState(open);
  useEffect(() => {
    if (open) {
      setDockMounted(true);
      return;
    }
    if (!hostedInSplitDock) {
      setDockMounted(false);
      return;
    }
    const timer = window.setTimeout(() => setDockMounted(false), 340);
    return () => window.clearTimeout(timer);
  }, [open, hostedInSplitDock]);
  const onDockReservedWidthRef = useRef(onDockReservedWidth);
  onDockReservedWidthRef.current = onDockReservedWidth;
  const onDockResizingChangeRef = useRef(onDockResizingChange);
  onDockResizingChangeRef.current = onDockResizingChange;
  const reportedDockWidth = open && split && (dockHostElement ? true : active) ? panelWidth : 0;
  const hasDockReporter = Boolean(onDockReservedWidth);
  useLayoutEffect(() => {
    if (!hasDockReporter) return;
    onDockReservedWidthRef.current?.(reportedDockWidth);
  }, [reportedDockWidth, hasDockReporter]);
  useLayoutEffect(() => () => {
    onDockReservedWidthRef.current?.(0);
    onDockResizingChangeRef.current?.(false);
  }, []);

  const panelActions = (
    <div className="task-browser-panel-actions">
      {canPinDock && onToggleDockPin ? (
        <Button small variant="quiet" iconOnly icon="pin" aria-pressed={dockPinned}
          className={dockPinned ? 'task-browser-pin-btn is-pinned' : 'task-browser-pin-btn'}
          title={dockPinned ? tr('取消锁定右侧面板（随聚焦切换）', 'Unpin right dock (follow focused pane)') : tr('锁定右侧面板到当前会话', 'Pin right dock to this pane')}
          onClick={onToggleDockPin}>
          {dockPinned ? tr('取消锁定右侧面板', 'Unpin right dock') : tr('锁定右侧面板', 'Pin right dock')}
        </Button>
      ) : null}
      {canToggleWide ? (
        <Button small variant="quiet" iconOnly icon="expand" aria-pressed={isWide}
          onClick={() => adjustWidth(isWide ? 480 : wideTarget)}>
          {isWide ? tr('恢复默认宽度', 'Restore panel width') : tr('加宽面板', 'Widen panel')}
        </Button>
      ) : null}
      <Button small variant="quiet" iconOnly icon="close" onClick={closePanel}>
        {tr('收起工具栏', 'Collapse tools panel')}
      </Button>
    </div>
  );

  const toolsContextValue: TaskBrowserToolsState = {
    open,
    viewer,
    hostedInTitlebar,
    tool,
    count: activeTabs.length,
    unread: browserUnread,
    hasOverview: canShowOverview,
    hasChanges: !!defaultChangesScope,
    changesStats,
    hasSideQuestions: !!sideQuestionHost,
    sideQuestionCount: sideQuestionSummary.count,
    sideQuestionRunning: sideQuestionSummary.running,
    subagentActiveCount: subagentSummary.active,
    subagentAttentionCount: subagentSummary.attention,
    changesScope: activeChangesRequest,
    openChanges,
    toggleChanges,
    registerOverviewHost,
    registerSubagentHost,
    registerSideQuestionHost,
    openSideQuestion,
    swarmStatus: swarmHost?.status ?? null,
    registerSwarmHost,
    openSwarm,
    reserveChatWidth: setChatReserve,
    toggle: (next) => {
      if (open && tool === next) closePanel();
      else selectTool(next);
    },
    openOverview: (focus) => {
      selectTool('overview');
      if (focus) setOverviewFocus({ section: focus, nonce: Date.now() });
    },
  };

  const fileTabStrip = fileTabs.length ? (
    <div className={viewer ? 'task-browser-tabs' : 'task-browser-pills'} role="tablist" aria-label={tr('打开的文件', 'Open files')}>
      {fileTabs.map((tab, index) => (
        <div key={tab.path} className={viewer ? 'task-browser-tab' : 'task-browser-pill'} data-selected={currentFile?.path === tab.path}>
          <button type="button" role="tab" aria-selected={currentFile?.path === tab.path} title={tab.path}
            tabIndex={currentFile?.path === tab.path ? 0 : -1}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
              event.preventDefault();
              const next = fileTabs[(index + (event.key === 'ArrowLeft' ? -1 : 1) + fileTabs.length) % fileTabs.length];
              setSelectedFile(next.path);
              const strip = event.currentTarget.closest('[role="tablist"]');
              requestAnimationFrame(() => strip?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus());
            }}
            onClick={() => setSelectedFile(tab.path)}>
            <span className="file-tab-name">
              <span className="file-tab-label">{fileName(tab.path)}</span>
            </span>
          </button>
          <button type="button" className="task-browser-tab-close" title={tr('关闭文件', 'Close file')}
            aria-label={tr('关闭 ', 'Close ') + fileName(tab.path)} onClick={() => closeFileTab(tab.path)}>
            <Icon name="close" size={12} />
          </button>
        </div>
      ))}
    </div>
  ) : null;

  const browserTabStrip = activeTabs.length || pendingOpens.length ? (
    <div className={viewer ? 'task-browser-tabs' : 'task-browser-pills'} role="tablist" aria-label={tr('浏览器标签页', 'Browser tabs')}>
      {pendingOpens.map((entry) => (
        <div key={entry.id} className={`${viewer ? 'task-browser-tab' : 'task-browser-pill'} task-browser-pill-pending`}
          data-selected={selected === entry.id} data-pending-open={entry.id} data-pending-status={entry.status}>
          <button type="button" role="tab" aria-selected={selected === entry.id} title={entry.canonicalFilePath || entry.fileRef?.path || entry.url || entry.label}
            tabIndex={selected === entry.id ? 0 : -1}
            onClick={() => { setSelected(entry.id); setAdding(false); }}>
            {entry.status === 'opening' ? tr('正在打开…', 'Opening…') : tr('打开失败', 'Open failed')} · {entry.label}
          </button>
          <button type="button" className="task-browser-tab-close"
            title={entry.status === 'opening' ? tr('取消打开', 'Cancel opening') : tr('关闭提示', 'Dismiss')}
            aria-label={(entry.status === 'opening' ? tr('取消打开 ', 'Cancel opening ') : tr('关闭 ', 'Close ')) + entry.label}
            onClick={() => entry.status === 'opening' ? cancelPendingOpen(entry.id) : dismissPendingOpen(entry.id)}>
            <Icon name="close" size={12} />
          </button>
        </div>
      ))}
      {activeTabs.map((tab, index) => {
        const serviceLabel = list?.services.find((service) => service.id === tab.service_id)?.label;
        const previewBadge = tab.preview ? formatPreviewOriginBadge(tab.preview) : null;
        const fileFallbackLabel = tab.local_preview?.authorization === 'project_file'
          ? fileNameFromFileUrl(tab.local_preview.file_url)
          : '';
        const primaryLabel =
          tab.title ||
          serviceLabel ||
          fileFallbackLabel ||
          (previewBadge ? previewBadge.shortLabel : tab.source === 'local' ? tr('本地预览', 'Local preview') : tr('网页', 'Web page'));
        const closeLabel =
          tab.title ||
          fileFallbackLabel ||
          (previewBadge ? previewBadge.shortLabel : tab.source === 'local' ? tr('本地预览', 'Local preview') : tr('网页', 'Web page'));
        const showOriginTag = Boolean(previewBadge && (tab.title || serviceLabel || fileFallbackLabel));
        return (
          <div key={tab.browser_id} className={viewer ? 'task-browser-tab' : 'task-browser-pill'}
            data-selected={selected === tab.browser_id}>
            <button type="button" role="tab" aria-selected={selected === tab.browser_id}
              title={previewBadge ? (tab.title ? `${tab.title} — ${previewBadge.detail}` : previewBadge.detail) : (tab.title || tab.url)}
              tabIndex={selected === tab.browser_id ? 0 : -1}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                event.preventDefault();
                const next = activeTabs[(index + (event.key === 'ArrowLeft' ? -1 : 1) + activeTabs.length) % activeTabs.length];
                setSelected(next.browser_id); setAdding(false);
                const strip = event.currentTarget.closest('[role="tablist"]');
                requestAnimationFrame(() => strip?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus());
              }}
              onClick={() => { setSelected(tab.browser_id); setAdding(false); }}>
              <span className="task-browser-tab-label">{primaryLabel}</span>
              {showOriginTag && previewBadge ? (
                <span className="task-browser-tab-origin" data-forward-status={previewBadge.status}>
                  {previewBadge.shortLabel}
                </span>
              ) : null}
            </button>
            <button type="button" className="task-browser-tab-close" title={tr('关闭标签页', 'Close tab')}
              aria-label={tr('关闭 ', 'Close ') + closeLabel}
              onClick={() => close(tab.browser_id)}>
              <Icon name="close" size={12} />
            </button>
          </div>
        );
      })}
    </div>
  ) : null;

  const panel = <>
      {!viewer && !isOverviewTool && !expanded ?
        <div className="task-browser-resizer" role="separator" aria-label={tr("调整工具栏宽度", "Resize tools panel")}
          aria-orientation="vertical" aria-valuemin={activeMinWidth} aria-valuemax={activeMaxWidth} aria-valuenow={Math.round(panelWidth)}
          tabIndex={0}
          onKeyDown={(event) => {
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
              event.preventDefault(); adjustWidth(panelWidth + (event.key === 'ArrowLeft' ? 24 : -24));
            }
          }}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            resizer.current = { pointer: event.pointerId, startX: event.clientX, startWidth: panelWidth };
            onDockResizingChangeRef.current?.(true);
          }}
          onPointerMove={(event) => {
            if (resizer.current?.pointer === event.pointerId)
              adjustWidth(resizer.current.startWidth - (event.clientX - resizer.current.startX));
          }}
          onPointerUp={(event) => {
            resizer.current = null;
            onDockResizingChangeRef.current?.(false);
            if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
          }}
          onPointerCancel={() => { resizer.current = null; onDockResizingChangeRef.current?.(false); }} /> : null}
        <aside ref={panelRef} className="task-browser-panel" data-active-tool={tool} aria-label={tr("会话工具", "Conversation tools")}>
          {viewer ? (
            <header className="task-browser-panel-head">
              <div className="conversation-tool-tabs" role="tablist" aria-label={tr('会话工具','Conversation tools')}>
                {tools.map((name,index)=><button type="button" role="tab" key={name} aria-selected={tool===name} tabIndex={tool===name?0:-1}
                  onClick={()=>selectTool(name,false)} onKeyDown={event=>{
                    if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
                    event.preventDefault();
                    const next=tools[event.key==='Home'?0:event.key==='End'?tools.length-1:(index+(event.key==='ArrowLeft'?-1:1)+tools.length)%tools.length];
                    selectTool(next,false);
                    event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(`[data-tool="${next}"]`)?.focus();
                  }} data-tool={name}><Icon name={name==='overview'?'panelRight':name==='side_questions'?'sideQuestion':name==='swarm'?'squads':name==='terminal'?'terminal':name==='files'?'folder':name==='changes'?'diff':'globe'} size={14}/>{name==='overview'?tr('概览','Overview'):name==='side_questions'?tr('旁路','Side'):name==='swarm'?'Swarm':name==='terminal'?'Terminal':name==='files'?'Files':name==='changes'?'Changes':'Browser'}{name==='browser'&&browserUnread?<i aria-label={tr('新页面','New page')}/>:null}</button>)}
              </div>
              {tool==='browser'?<Button small variant="quiet" icon="plus" disabled={!!busy || activeCount >= 8}
                onClick={() => setAdding((value) => !value)}>{tr("新标签", "New tab")}</Button>:null}
              <Button small variant="quiet" iconOnly icon="close" onClick={closePanel}>{tr("收起工具栏", "Collapse tools panel")}</Button>
            </header>
          ) : !hostedInTitlebar ? (
            <header className="task-browser-dock-bar">
              <div className="task-browser-dock-bar-tools">
                <TaskBrowserToolStrip tools={toolsContextValue} />
              </div>
              {panelActions}
            </header>
          ) : null}
          {!viewer && tool === 'files' && fileTabStrip ? (
            <div className="task-browser-subhead">
              {fileTabStrip}
            </div>
          ) : !viewer && browserVisible ? (
            <div className="task-browser-subhead">
              {expanded && <div className="browser-stage-layout">
                <button type="button" aria-pressed={stage === 'focus'} onClick={() => setStage('focus')}>{tr('大屏专注', 'Focus')}</button>
                <button type="button" aria-pressed={stage === 'split'} onClick={() => setStage('split')}>{tr('分屏', 'Split')}</button>
              </div>}
              {browserTabStrip ?? <span className="task-browser-panel-title"><Icon name="globe" size={14} /><span>Browser</span></span>}
              <Button small variant="quiet" iconOnly icon="plus" disabled={!!busy || activeCount >= 8}
                onClick={() => setAdding((value) => !value)}>{tr("新标签", "New tab")}</Button>
              <Button small variant="quiet" icon={expanded ? 'panelRight' : 'expand'} aria-pressed={expanded}
                onClick={() => setStage(expanded ? null : 'focus')}>
                {expanded ? tr('收回侧栏', 'Dock to sidebar') : tr('放大到主页面', 'Expand to main pane')}
              </Button>
            </div>
          ) : null}
          {tool === 'overview' && canShowOverview ? (
            <OverviewPane
              host={overviewHost}
              subagents={subagentHost}
              projectId={projectId}
              workspaceId={overviewHost?.workspaceId ?? workspaceId ?? null}
              changesRequest={defaultChangesScope}
              hideHeader
              focusRequest={overviewFocus}
              onOpenChanges={openChanges}
              onOpenFiles={() => selectTool('files')}
              onOpenFile={openFile}
              onOpenExternal={(action) => void openExternal({ path: '.' }, action)}
            />
          ) : null}
          {sideQuestionHost && (sideQuestionVisited || tool === 'side_questions') ? (
            <div style={{ display: tool === 'side_questions' ? 'contents' : 'none' }}>
              <SideQuestionsPane
                host={sideQuestionHost}
                openRequest={sideQuestionRequest}
                viewer={viewer}
                onSummaryChange={setSideQuestionSummary}
                onClosePanel={viewer ? undefined : closeSideQuestionsPanel}
                onConsumeOpenRequest={consumeSideQuestionRequest}
              />
            </div>
          ) : null}
          {tool === 'swarm' ? (
            swarmHost ? (
              <SwarmPane key={swarmHost.swarmId} host={{ projectId: swarmHost.projectId, conversationId: swarmHost.conversationId, swarmId: swarmHost.swarmId }} />
            ) : (
              <div
                className="swarm-pane"
                data-swarm-loading="true"
                style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, padding: 16 }}
              >
                <Loading label={tr('读取协作编队', 'Loading swarm')} />
              </div>
            )
          ) : null}
          {terminalVisited?<TerminalPane base={base} active={active && open && tool==='terminal'} focusRequest={terminalFocus} onPreview={tab=>{
            setList(previous=>previous?{...previous,tabs:[tab,...previous.tabs.filter(item=>item.browser_id!==tab.browser_id)]}:previous);
            setSelected(tab.browser_id);setAdding(false);selectTool('browser',false);void reload();
          }}/>:null}
          {tool==='changes' && activeChangesRequest ? (
            <ConversationChangesPane
              request={activeChangesRequest}
              focusNonce={changesState?.nonce ?? 0}
              conversationScope={defaultChangesScope ?? undefined}
              onSwitchScope={(nextRequest) => {
                setChangesState({ request: nextRequest, nonce: Date.now() });
              }}
              onOpenFile={openFile}
            />
          ) : null}
          {tool==='files'?<>
            {viewer ? fileTabStrip : null}
            {currentFile ? (
              <FilePane
                key={(workspaceId ?? 'primary') + ':' + currentFile.path + ':' + currentFile.nonce}
                projectId={projectId}
                workspaceId={workspaceId}
                fileRef={currentFile}
                actions={replyActions}
                projectRoot={projectRoot}
                onProjectRoot={setProjectRoot}
                onOpenWeb={(url, filePath) => openProjectFileUrlInBrowser(url, filePath)}
              />
            ) : <FilePaneEmpty />}
          </>:null}
          {tool==='browser'?<>
          {viewer ? browserTabStrip : null}
          {browserVisible && <BrowserSiteBar key={preferenceKey} base={base} list={list} tabs={activeTabs}
            current={adding ? undefined : current} readOnly={Boolean(overviewHost?.readOnly)}
            onSelect={id => { setSelected(id); setAdding(false); }}
            onOpen={site => create({ url: site.url, ...webAiHubOpenParams(site) }, { revealImmediately: true })}
            urlOpen={urlTab === selected} onToggleUrl={() => setUrlTab(urlTab === selected ? null : selected)}
            onReload={() => void reload()} />}
          {fallbackTab && fallbackTab === selected && <div className="task-browser-list-error" role="status">
            {tr('内嵌视图暂不可用，已切换到实时画面。', 'Embedded view unavailable. Using live streaming.')}
          </div>}
          {closeFeedback.length?<div className="task-browser-list-error" aria-live="polite">{closeFeedback.map(item=><div key={item.browserId} data-browser-close={item.browserId} data-close-phase={item.phase}>
            <span>{item.phase==='pending'?tr('正在关闭：','Closing: '):item.phase==='unknown'?tr('关闭结果未确认：','Close outcome unconfirmed: '):tr('关闭失败：','Close failed: ')}{item.title||list?.tabs.find(tab=>tab.browser_id===item.browserId)?.title||tr('网页','Web page')}</span>
            {item.error?<ErrorNote error={item.error}/>:null}
            {item.phase!=='pending'?<Button small variant="quiet" onClick={()=>void reload()}>{tr('核对关闭状态','Check close status')}</Button>:null}
          </div>)}</div>:null}
          {error || listError ? <div className="task-browser-list-error"><ErrorNote error={error ?? listError} onRetry={() => void reload()} /></div> : null}
          {adding || (!current && !currentPending) ? <div className="task-browser-start" style={{ justifyContent: 'safe center' }}>
            <div className="task-browser-start-mark"><Icon name="globe" size={24} /></div>
            <h2>{tr("新标签页", "New tab")}</h2>
            <form className="stack tight" style={{ width: '100%', maxWidth: 360 }}
              onSubmit={(event) => { event.preventDefault(); openWebsite(); }}>
              <input className="input" aria-label={tr("网站地址", "Website address")} inputMode="url" autoComplete="off" spellCheck={false}
                placeholder={tr("输入网址，如 github.com 或 localhost:5173", "URL, e.g. github.com or localhost:5173")} value={website} aria-invalid={!!websiteError}
                disabled={!!busy}
                onChange={(event) => { setWebsite(event.target.value); setWebsiteError(''); }} />
              {websiteError ? <p className="err" role="alert">{websiteError}</p> : null}
              <Button type="submit" variant="primary" busy={busy === 'open-web'} disabled={!website.trim() || !!busy || activeCount >= 8}>{tr("打开网页", "Open page")}</Button>
            </form>
            {list ? <label className="task-browser-auto-open">
              <input type="checkbox" checked={list.web_enabled} disabled={!!busy}
                onChange={(event) => configure(event.target.checked || list.auto_open, list.service_ids, event.target.checked)} />{tr("允许 Agent 浏览网页", "Allow Agent to browse")}</label> : null}
            {runningServices.length ? (
              <section className="task-browser-start-section" aria-label={tr("本地开发服务", "Local development services")}>
                <span className="hint">{tr("运行中的开发服务", "Running development services")}</span>
                <div className="task-browser-services">
                  {runningServices.map((service) => {
                    const agentAllowed = list?.auto_open === true && list.service_ids.includes(service.id);
                    return (
                      <div key={service.id} className="task-browser-service-row" data-service-row={service.id}>
                        <button
                          type="button"
                          className="task-browser-service-open"
                          disabled={!!busy || activeCount >= 8}
                          onClick={() => create({ service_id: service.id }, { revealImmediately: true })}
                        >
                          <span>
                            <b>{service.label || service.id}</b>
                            <small>{service.url}</small>
                          </span>
                          <Icon name="chev" size={15} />
                        </button>
                        <label className="task-browser-service-agent">
                          <input
                            type="checkbox"
                            checked={agentAllowed}
                            disabled={!!busy}
                            onChange={(event) => {
                              const ids = new Set(list?.service_ids ?? []);
                              if (event.target.checked) ids.add(service.id);
                              else ids.delete(service.id);
                              configure(true, [...ids]);
                            }}
                          />
                          <span>{tr("允许 Agent 使用", "Allow Agent")}</span>
                        </label>
                      </div>
                    );
                  })}
                </div>
              </section>
            ) : list ? (
              <a className="btn quiet" href={'#/p/' + encodeURIComponent(projectId) + '/lab'}>{tr("本地开发服务", "Local development services")}</a>
            ) : null}
            {list?.recent_previews?.length ? (
              <section className="task-browser-start-section" aria-label={tr("最近预览", "Recent previews")}>
                <span className="hint">{tr("最近预览", "Recent previews")}</span>
                <div className="task-browser-recent">
                  {(list.recent_previews as RecentBrowserPreview[]).map((entry) => {
                    const badge = entry.preview ? formatPreviewOriginBadge(entry.preview) : null;
                    const dest = formatBrowserDestination(entry.url) || entry.url;
                    const primaryText = entry.title || dest || tr('网页', 'Web page');
                    const unavailable = entry.action === 'unavailable'
                      ? describeUnavailablePreview(entry.unavailable_reason, entry.preview)
                      : null;
                    return (
                      <div
                        key={entry.key}
                        className="task-browser-recent-item"
                        data-recent-preview-key={entry.key}
                        data-recent-action={entry.action}
                        data-unavailable-reason={entry.unavailable_reason ?? ''}
                      >
                        <div className="task-browser-recent-meta">
                          <div className="task-browser-recent-head">
                            <b>{primaryText}</b>
                            {badge ? (
                              <span
                                className="task-browser-recent-badge"
                                data-forward-status={badge.status}
                                title={badge.detail}
                              >
                                {badge.label}
                              </span>
                            ) : null}
                          </div>
                          {entry.title && dest ? <small>{dest}</small> : null}
                          {unavailable ? (
                            <span className="task-browser-recent-reason">{unavailable.message}</span>
                          ) : null}
                        </div>
                        <div className="task-browser-recent-action">
                          {entry.action === 'focus_active' && entry.active_browser_id ? (
                            <Button
                              small
                              variant="quiet"
                              onClick={() => {
                                setSelected(entry.active_browser_id!);
                                setAdding(false);
                              }}
                            >
                              {tr('切换到标签', 'Switch to tab')}
                            </Button>
                          ) : entry.action === 'reopen_service' && entry.preview?.service_id ? (
                            <Button
                              small
                              variant="quiet"
                              disabled={!!busy || activeCount >= 8}
                              onClick={() => create({ service_id: entry.preview!.service_id! }, { revealImmediately: true })}
                            >
                              {tr('重新打开', 'Reopen')}
                            </Button>
                          ) : entry.action === 'reopen_terminal' && entry.preview?.terminal_id ? (
                            <Button
                              small
                              variant="quiet"
                              disabled={!!busy || activeCount >= 8}
                              onClick={() => reopenTerminalPreview(entry.preview!.terminal_id!, entry.url, entry.preview)}
                            >
                              {tr('重新打开', 'Reopen')}
                            </Button>
                          ) : entry.action === 'reopen_file' ? (
                            <Button
                              small
                              variant="quiet"
                              disabled={!!busy || activeCount >= 8}
                              onClick={() => openProjectFileUrlInBrowser(entry.file_url || entry.url)}
                            >
                              {tr('重新打开', 'Reopen')}
                            </Button>
                          ) : entry.action === 'reopen_local' || entry.action === 'reopen_web' ? (
                            <Button
                              small
                              variant="quiet"
                              disabled={!!busy || activeCount >= 8}
                              onClick={() => create({ url: entry.url }, { revealImmediately: true })}
                            >
                              {tr('重新打开', 'Reopen')}
                            </Button>
                          ) : unavailable?.recovery === 'terminal' ? (
                            <Button
                              small
                              variant="quiet"
                              icon="terminal"
                              onClick={() => openTerminalForPreview(entry.preview)}
                            >
                              {tr('查看终端', 'View terminal')}
                            </Button>
                          ) : unavailable?.recovery === 'services' ? (
                            <a className="btn quiet small" href={'#/p/' + encodeURIComponent(projectId) + '/lab'}>
                              {tr('开发服务', 'Dev services')}
                            </a>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            ) : null}
            {activeTabs.length ? <Button variant="quiet" onClick={() => { setSelected(activeTabs[0].browser_id); setAdding(false); }}>{tr("返回页面", "Return to page")}</Button> : null}
          </div> : currentPending ? (
            currentPending.status === 'opening' ? (
              <div className="task-browser-pending-card" data-browser-opening={currentPending.id} data-browser-opening-stage={currentPending.stage ?? 'opening'} aria-live="polite">
                <div className="task-browser-start-mark"><Icon name="globe" size={24} /></div>
                <h3>
                  {currentPending.fileRef
                    ? tr(`正在打开 ${currentPending.label}`, `Opening ${currentPending.label}`)
                    : tr('正在打开页面…', 'Opening page…')}
                </h3>
                <span className="task-browser-pending-dest">
                  {currentPending.fileRef
                    ? (currentPending.canonicalFilePath || currentPending.fileRef.path)
                    : currentPending.label}
                </span>
                <p>{tr('你可以继续在对话中输入或切换到其他标签页，打开完成后不会抢走焦点。', 'You can keep typing in chat or switch tabs while this page opens.')}</p>
                <div className="task-browser-pending-actions">
                  <Button small variant="quiet" onClick={() => cancelPendingOpen(currentPending.id)}>{tr('取消打开', 'Cancel opening')}</Button>
                  {activeTabs.length ? <Button small variant="quiet" onClick={() => setSelected(activeTabs[0].browser_id)}>{tr('返回已有标签', 'Return to existing tab')}</Button> : null}
                </div>
              </div>
            ) : (() => {
              const view = describeOpenError(
                currentPending.error!,
                currentPending.url,
                currentPending.isLocalOrService,
                currentPending.preview,
                currentPending.label,
              );
              const external = canOpenPreviewInSystemBrowser(currentPending.preview, currentPending.isLocalOrService)
                ? safeExternalBrowserUrl(currentPending.url)
                : null;
              return (
                <div
                  className="task-browser-pending-card"
                  role="alert"
                  data-open-failure-category={view.category}
                  data-failure-uncertain={view.uncertain ? 'true' : 'false'}
                  data-file-missing={currentPending.fileRef && currentPending.error?.code === 'NOT_FOUND' ? 'true' : undefined}
                >
                  <div className="task-browser-start-mark"><Icon name="alert" size={24} /></div>
                  <h3>{view.title}</h3>
                  {currentPending.fileRef
                    ? <span className="task-browser-pending-dest">{currentPending.canonicalFilePath || currentPending.fileRef.path}</span>
                    : currentPending.label ? <span className="task-browser-pending-dest">{currentPending.label}</span> : null}
                  <p>{view.summary}</p>
                  <details className="task-browser-failure-details">
                    <summary>{tr('技术详情', 'Technical details')}</summary>
                    <code>{view.detail}</code>
                  </details>
                  <div className="task-browser-pending-actions">
                    {view.canCheckTerminal ? (
                      <Button small variant="quiet" icon="terminal" onClick={() => openTerminalForPreview(currentPending.preview)}>{tr('查看终端', 'View terminal')}</Button>
                    ) : null}
                    {view.canCheckStatus ? (
                      <Button small variant="quiet" onClick={() => void reload()}>{tr('核对状态', 'Check status')}</Button>
                    ) : null}
                    <Button small variant="primary" onClick={() => {
                      if (currentPending.fileRef) {
                        openProjectFileInBrowser(currentPending.fileRef, { reusePendingId: currentPending.id });
                        return;
                      }
                      const pendingTerminalId = currentPending.terminal_id;
                      const pendingUrl = currentPending.url;
                      const pendingPreview = currentPending.preview;
                      const nextSource = currentPending.service_id ? { service_id: currentPending.service_id } : { url: currentPending.url!, ...(currentPending.profile_id ? { profile_mode: 'named' as const, profile_id: currentPending.profile_id } : {}) };
                      dismissPendingOpen(currentPending.id);
                      if (pendingTerminalId && pendingUrl) {
                        reopenTerminalPreview(pendingTerminalId, pendingUrl, pendingPreview);
                      } else {
                        create(nextSource, { revealImmediately: true });
                      }
                    }}>{currentPending.fileRef ? tr('重试', 'Retry') : tr('重新打开', 'Reopen')}</Button>
                    {external && view.canOpenExternal ? (
                      <Button small variant="quiet" icon="external" onClick={() => { window.open(external, '_blank', 'noopener,noreferrer'); }}>{tr('在系统浏览器打开', 'Open in system browser')}</Button>
                    ) : null}
                    <Button small variant="quiet" onClick={() => dismissPendingOpen(currentPending.id)}>{tr('关闭', 'Close')}</Button>
                  </div>
                </div>
              );
            })()
          ) : current ? (
            <div className="browser-stage-views" data-count={shownTabs.length}>
              {shownTabs.map((tab, tabIndex) => {
                const presentation = tab.state?.presentation;
                if (presentation === 'edge_bridge') {
                  const tabPid = tab.state?.edge_pid;
                  const embedEligible = !tabPid || !shownTabs.slice(0, tabIndex).some(
                    (earlier) => earlier.state?.presentation === 'edge_bridge' && earlier.state?.edge_pid === tabPid,
                  );
                  return <EdgeBridgeBrowser key={tab.browser_id} base={base} browserId={tab.browser_id}
                    active={browserVisible} initialState={tab.state}
                    embedEligible={embedEligible}
                    appWindow={Boolean((list?.app_mode ?? true) && webAiAppWindow(tab.url))}
                    appUrlOpen={urlTab === tab.browser_id} />;
                }
                const BrowserContents = presentation === 'native' && embeddedBrowser() ? NativeEmbeddedBrowser : LiveBrowser;
                return (
                <BrowserContents key={tab.browser_id} base={base} browserId={tab.browser_id}
            active={browserVisible}
            stageAppMode={webAiAppWindow(tab.url) ? list?.app_mode ?? true : undefined}
            appWindow={Boolean((list?.app_mode ?? true) && webAiAppWindow(tab.url))}
            appUrlOpen={urlTab === tab.browser_id}
            initialState={tab.state} agentEnabled={tab.source === 'local' || tab.source === 'service' ||
              (!tab.source && tab.service_id !== '') || list?.web_enabled !== false}
            source={tab.source}
            preview={tab.preview}
            dismissedPopupIds={dismissedPopups[tab.browser_id]}
            onDismissPopupNotice={(noticeId) => dismissPopupNotice(tab.browser_id, noticeId)}
            onPopupNotice={(notice) => handlePopupNotice(tab.browser_id, notice)}
            onOpenTerminal={() => openTerminalForPreview(tab.preview)}
            onOpenPublicTab={(url) => create({ url }, { revealImmediately: true })}
            opening={openingCount > 0 && selected === tab.browser_id} />
                );
              })}
            </div>
          ) : null}
          </>:null}
          {!viewer ? <button type="button" className="task-browser-mobile-back" onClick={closePanel}><Icon name="back" size={15} />{tr("返回对话", "Return to chat")}</button> : null}
        </aside>
      </>;
  return <div className="task-browser-workspace" ref={wrapper} data-open={open ? 'true' : 'false'} data-active-dock={active ? 'true' : 'false'} data-viewer={viewer || undefined}
    style={{ '--task-browser-width': desiredWidth + 'px' } as CSSProperties}>
    {hostedInTitlebar && active ? (
      <TitlebarToolsPortal>
        <div className="app-titlebar-tools-inner">
          <TaskBrowserToolStrip tools={toolsContextValue} />
          {canPinDock && onToggleDockPin ? (
            <Tip
              label={dockPinned ? tr('取消锁定右侧面板（随聚焦切换）', 'Unpin right dock (follow focused pane)') : tr('锁定右侧面板到当前会话', 'Pin right dock to this pane')}
              side="bottom"
            >
              <button
                type="button"
                className={'chat-header-tool app-titlebar-pin-btn' + (dockPinned ? ' is-pinned' : '')}
                aria-pressed={dockPinned}
                aria-label={dockPinned ? tr('取消锁定右侧面板', 'Unpin right dock') : tr('锁定右侧面板', 'Pin right dock')}
                onClick={onToggleDockPin}
              >
                <Icon name="pin" size={14} />
                {dockPinned && dockTargetLabel ? <span className="app-titlebar-pin-badge">{dockTargetLabel}</span> : null}
              </button>
            </Tip>
          ) : null}
          {open && canToggleWide ? (
            <Tip
              label={isWide ? tr('恢复默认宽度', 'Restore panel width') : tr('加宽面板', 'Widen panel')}
              side="bottom"
            >
              <button
                type="button"
                className="chat-header-tool app-titlebar-widen-btn"
                aria-pressed={isWide}
                aria-label={isWide ? tr('恢复默认宽度', 'Restore panel width') : tr('加宽面板', 'Widen panel')}
                onClick={() => adjustWidth(isWide ? 480 : wideTarget)}
              >
                <Icon name="expand" size={15} />
              </button>
            </Tip>
          ) : null}
        </div>
      </TitlebarToolsPortal>
    ) : null}
    <ReplyActionsContext.Provider value={replyActions}>
      {viewer ? <div className="task-browser-viewer">{panel}</div> : <div className="task-browser-layout">
        <div className="task-browser-chat">
          <div className="task-browser-chat-content">
            <TaskBrowserToolsContext.Provider value={toolsContextValue}>{children}</TaskBrowserToolsContext.Provider>
          </div>
        </div>
        {open || (hostedInSplitDock && dockMounted) ? (() => {
          const dockVisible = open && active;
          return <>
            {split && active && !dockHostRect ? <div aria-hidden="true" data-tool-layout-space="true" style={{flex:`0 0 ${panelWidth}px`,width:panelWidth,minWidth:0,minHeight:0}}/> : null}
            {createPortal(
              <div
                className="task-browser-dock"
                data-hosted={hostedInSplitDock ? 'split' : undefined}
                data-inactive={!dockVisible ? 'true' : undefined}
                data-mode={expanded ? 'stage' : split ? 'embedded' : 'overlay'}
                data-tool-layout={split ? 'split' : 'overlay'}
                aria-hidden={!dockVisible || undefined}
                style={
                  expanded ? centerStageDockStyle({
                    top: effectiveBounds.top, left: effectiveBounds.right - effectiveBounds.width,
                    width: effectiveBounds.width,
                    height: window.innerHeight - effectiveBounds.top - effectiveBounds.bottom,
                  }, true) : hostedInSplitDock
                    ? ({
                        '--task-browser-width': desiredWidth + 'px',
                        '--dock-panel-width': panelWidth + 'px',
                      } as CSSProperties & { '--task-browser-width': string; '--dock-panel-width': string })
                    : ({
                        '--task-browser-width': desiredWidth + 'px',
                        top: split ? effectiveBounds.top : Math.max(8, effectiveBounds.top),
                        bottom: split ? effectiveBounds.bottom : Math.max(8, effectiveBounds.bottom),
                        width: split ? panelWidth : panelWidth + 12,
                        ...(split ? { left: effectiveBounds.right - panelWidth } : {}),
                        ...(!dockVisible ? { display: 'none', pointerEvents: 'none' } : {}),
                      } as CSSProperties & { '--task-browser-width': string; '--task-browser-gap'?: string })
                }
              >
                {panel}
              </div>,
              hostedInSplitDock && dockHostElement ? dockHostElement : document.body,
            )}
          </>;
        })() : null}
      </div>
      }
    </ReplyActionsContext.Provider>
  </div>;
}
