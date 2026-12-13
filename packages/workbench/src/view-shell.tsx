import { hydrateWordWrap } from './ui-word-wrap.tsx';
import { useAgentProfiles } from './lib-catalog-resources.ts';
import { useLiveResource } from './lib-live-resource.ts';
import { preloadHistoryPrefix, takeBootstrap } from './lib-bootstrap.ts';
import { lazyView, startupView } from './ui-lazy-view.tsx';
import { useStartupPhase, useStartupRoute } from './lib-startup.ts';
import { t, useLocale, liveMessages } from './lib-i18n.ts';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { StreamEvent } from '../../client/src/index.ts';
import {
  client,
  forgetIntent,
  openProjectOnce,
  intents,
  mutate,
  read,
  replayIntent,
  type ApiError,
  type Data,
} from './lib-api.ts';
import {
  useCoalesced,
  useEventStream,
  useLocal,
  useResource,
  useRoute,
  href,
  type Route,
  type StreamStatus,
  type View,
} from './lib-hooks.ts';
import { ago } from './lib-format.ts';
import { useVisiblePoll } from './lib-hooks2.ts';
import { errorHint } from './lib-labels.ts';
import {
  applyTypographyToDocument,
  normalizeTypographyPreferences,
  writeStoredTypography,
} from './lib-typography.ts';
import {
  bumpMemorySignal,
  bumpProjectSignal,
  bumpSubagentSignal,
  bumpSwarmSignal,
  bumpSystemSignal,
  toast,
  useEventCallback,
  useStore,
} from './lib-store.ts';
import { notifyNative, requestNativeAttention, setNativeTitle } from './lib-native.ts';
import type { Project } from './lib-types.ts';
import { applyUsageLimitEvent, resetUsageLimitOverrides } from './lib-usage-limit-continue.ts';
import { Button, Empty, ErrorNote, Notice, Toasts, useAction } from './ui-kit.tsx';
import { BootRailSkeleton, BootShell, StartupStage } from './ui-boot-stage.tsx';
import { Icon, Mark, type IconName } from './ui-icons.tsx';
import { AppTitlebar, TitlebarProvider, type WindowControlsBridge } from './ui-titlebar.tsx';
import { ProjectSwitcher } from './ui-project-switcher.tsx';
import { ProjectActionDialog, ProjectSettingsDialog, type ProjectAction } from './ui-project-actions.tsx';
import { HistorySearchDialog } from './ui-history-search.tsx';
import { selectProjectRoute, useNavigationMemory, type ProjectLifecycle, type ProjectRestore } from './lib-navigation-memory.ts';
import { CharacterProfilesProvider } from './ui-avatar.tsx';

const RecordsView = lazyView(async () => ({ default: (await import('./view-records.tsx')).RecordsView }));
const AgentsView = lazyView(async () => ({ default: (await import('./view-agents.tsx')).AgentsView }));
const NodesView = lazyView(async () => ({ default: (await import('./view-nodes.tsx')).NodesView }));
const ExtensionsView = lazyView(async () => ({ default: (await import('./view-extensions.tsx')).ExtensionsView }));
const SystemView = lazyView(async () => ({ default: (await import('./view-system.tsx')).SystemView }));
const ProjectsView = lazyView(async () => ({ default: (await import('./view-projects.tsx')).ProjectsView }));
const SessionsView = startupView(async () => ({ default: (await import('./view-sessions-entry.tsx')).SessionsView }), {
  label: () => t('正在加载工作区', 'Loading workspace'),
});
/** Start the already preloaded chat module before the first React commit.
 * A bare launch with a confirmed open target can also use its route at once.
 * Closed projects still go through the normal restore and permission checks. */
export function prepareInitialChat() {
  if (location.hash) return;
  SessionsView.preload();
  const saved = takeBootstrap('preferences', 'initial-route')?.last_route;
  if (!saved || saved.view !== 'sessions') return;
  const projects = takeBootstrap('projects', 'initial-route');
  if (!projects?.some(p => p.id === saved.project_id && p.open)) return;
  try {
    history.replaceState(history.state, '', href({ project: saved.project_id, view: saved.view, item: saved.item }));
  } catch { return; /* Navigation memory will resolve the route after mount. */ }
  preloadHistoryPrefix(saved.project_id, saved.item, (conversation_id, before, limit) =>
    read('conversations.messages', { conversation_id, before, limit }),
  );
}
const LabView = lazyView(async () => ({ default: (await import('./view-lab.tsx')).LabView }));
const MemoriesView = lazyView(async () => ({ default: (await import('./view-memories.tsx')).MemoriesView }));
const ConnectionsView = lazyView(async () => ({ default: (await import('./view-connection-status.tsx')).ConnectionsView }));
const UsageView = lazyView(async () => ({ default: (await import('./view-usage.tsx')).UsageView }));
import { handleModelCatalogEvent, invalidateModelCatalogs } from './lib-model-catalog-cache.ts';
import { preparationNodeConnected } from './lib-conversation-preparation.ts';
import { handleClaudeAccountEvent, claudeAccountSnapshots } from './lib-claude-account-cache.ts';
import { useScratchChat } from './ui-scratch-chat.ts';

export interface AppState {
  route: Route;
  go: (next: Partial<Route>) => void;
  projects: Project[];
  project: Project | null;
  reloadProjects: () => void;
  projectLifecycle?: ProjectLifecycle;
  projectRestore?: ProjectRestore | null;
  pending: Data<'pending.summary'> | undefined;
  reloadPending: () => void;
  refreshProjectEvents: (projectId: string, kind?: string) => void;
  onProjectEvent: (projectId: string, event: StreamEvent) => void;
  /** Increments whenever the project event stream delivers something. */
  projectTick: number;
  lastProjectKind: string | null;
  projectStream: StreamStatus;
  systemTick: number;
  theme: ThemeMode;
  setTheme: (mode: ThemeMode) => void;
  /** Which light surface family is used whenever the page renders light (light, or auto + light OS). */
  lightPalette: LightPalette;
  setLightPalette: (palette: LightPalette) => void;
  /** Unread + attention counts per project, for the sidebar project folders. */
  unreadByProject?: Record<string, number>;
  /** Project open/remove actions, shared by the switcher and the sidebar folders. */
  onProjectAction?: (project: Project, action: ProjectAction) => void;
  projectActionsBusy?: boolean;
  /** Opens a closed project silently before navigating into it; resolves false on failure. */
  ensureProjectOpen?: (project: Project) => Promise<boolean>;
  /** Creates (or reopens) the shared scratch workspace for conversations without a folder; resolves its project id. */
  openScratch?: () => Promise<string>;
}
const AppContext = createContext<AppState | null>(null);
export function useOptionalApp(): AppState | null {
  return useContext(AppContext);
}
export function useApp() {
  const value = useContext(AppContext);
  if (!value) throw new Error('AppContext missing');
  return value;
}

const WORKSPACE_NAV: Array<{ view: View; label: string; icon: IconName; shortcut: string }> = liveMessages(() => ([
  { view: 'sessions', label: t("会话", "Chats"), icon: 'terminal', shortcut: '1' },
]));
const MANAGEMENT_NAV: Array<{ view: View; label: string; icon: IconName; group?: string; shortcut: string }> = liveMessages(() => ([
  { view: 'executions', label: t("执行记录", "Executions"), icon: 'history', group: t("项目", "Project"), shortcut: 'e' },
  { view: 'records', label: t("操作记录", "Operation records"), icon: 'records', shortcut: '3' },
  { view: 'memories', label: t("长期记忆", "Memories"), icon: 'memory', shortcut: 'm' },
  { view: 'lab', label: t("环境", "Environment"), icon: 'eye', shortcut: '4' },
  { view: 'agents', label: t("成员档案", "Agents"), icon: 'person', group: t("全局", "Global"), shortcut: '5' },
  { view: 'nodes', label: t("节点", "Nodes"), icon: 'nodes', shortcut: '6' },
  { view: 'connections', label: t("连接与调度", "Connections"), icon: 'link', shortcut: '7' },
  { view: 'extensions', label: t("扩展", "Extensions"), icon: 'extensions', shortcut: '8' },
  { view: 'usage', label: t("用量统计", "Usage"), icon: 'usage', shortcut: '9' },
  { view: 'system', label: t("设置", "Settings"), icon: 'manage', shortcut: '0' },
]));
const NAV = [...WORKSPACE_NAV, ...MANAGEMENT_NAV];
const shortcut = (index: number) => NAV[index]?.shortcut;
const WORKSPACE_VIEWS = new Set<string>(['sessions']);
const MANAGEMENT_VIEWS = new Set<string>(MANAGEMENT_NAV.map((item) => item.view));
const LAST_MANAGE = 'crossnode.lastManage';
const SIDEBAR_OPEN_KEY = 'crossnode.sidebar.open.v1';
const lastWorkspaceKey = (projectId: string) => `crossnode.lastWorkspace.${projectId}`;
/** Swarm lifecycle & member-activity events that affect sidebar working/attention state. */
const SWARM_SIDEBAR_SYNC_EVENTS = new Set<string>([
  'swarm.started',
  'swarm.paused',
  'swarm.resumed',
  'swarm.shutdown',
  'swarm.completed',
  'swarm.cancelled',
  'swarm.members.spawned',
  'swarm.member.state_changed',
  'swarm.member.killed',
  'swarm.member.reconciled',
  'swarm.member.turn_cancelled',
  'swarm.recovery.auto_reconciled',
  'swarm.recovery.fenced_unknown',
  'swarm.watchdog.stall_unresolved',
  'swarm.quota.cooldown',
]);
/** High-frequency diagnostic or self-handled management events that must not trigger a full-app refresh cascade. */
const NON_STRUCTURAL_SYSTEM_EVENTS = new Set<string>([
  'runtime.claude_prewarm',
  'runtime.claude_prewarm_failed',
  'runtime.prewarm_failed',
  'model_catalog.updated',
  'agent_account.updated',
  'claude_account.updated',
  'conversation.title_observation',
]);

function readSidebarOpen(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_OPEN_KEY) !== 'false';
  } catch {
    return true;
  }
}

type WorkspaceTarget = { view: View; item: string | null };

function readWorkspaceTarget(projectId: string | null | undefined): WorkspaceTarget | null {
  if (!projectId) return null;
  try {
    const value = JSON.parse(localStorage.getItem(lastWorkspaceKey(projectId)) ?? 'null');
    if (
      value &&
      typeof value === 'object' &&
      WORKSPACE_VIEWS.has(String(value.view)) &&
      (value.item == null || typeof value.item === 'string')
    )
      return { view: value.view as View, item: (value.item as string | null | undefined) ?? null };
  } catch {
    /* ignored malformed local state */
  }
  return null;
}

function readManageView(): View {
  try {
    const value = localStorage.getItem(LAST_MANAGE);
    if (value && MANAGEMENT_VIEWS.has(value)) return value as View;
  } catch {
    /* ignored malformed local state */
  }
  return 'agents';
}

export type ThemeMode = 'auto' | 'light' | 'dark';
const THEMES: ThemeMode[] = ['auto', 'light', 'dark'];
export const themeMode = (value: unknown): ThemeMode =>
  THEMES.includes(value as ThemeMode) ? (value as ThemeMode) : 'auto';

/**
 * Light surface palette, kept separate from ThemeMode so the desktop shell (which mirrors
 * light/dark/auto onto the native frame) never sees an unknown mode. Lives on
 * <html data-light-palette>; styles-theme.css only reads it while the page is light.
 */
export type LightPalette = 'classic' | 'ivory';
const LIGHT_PALETTES: LightPalette[] = ['classic', 'ivory'];
export const LIGHT_PALETTE_KEY = 'crossnode.lightPalette';
export const DEFAULT_LIGHT_PALETTE: LightPalette = 'ivory';
export const lightPalette = (value: unknown): LightPalette =>
  LIGHT_PALETTES.includes(value as LightPalette) ? (value as LightPalette) : DEFAULT_LIGHT_PALETTE;

declare global {
  interface Window {
    /** Present only inside the new desktop shell; ordinary browsers never have it. */
    crossnodeDesktop?: {
      setTheme?: (mode: ThemeMode) => Promise<void>;
      windowControls?: WindowControlsBridge;
    };
  }
}

/**
 * The page theme lives on <html data-theme>. The desktop shell observes that attribute and
 * mirrors it onto the native title bar/frame (auto follows the OS); the optional bridge is
 * called as well when it exists. A missing bridge or a rejected call never affects the page.
 */
function applyTheme(mode: ThemeMode) {
  document.documentElement.dataset.theme = mode;
  const bridge = typeof window !== 'undefined' ? window.crossnodeDesktop : undefined;
  if (typeof bridge?.setTheme !== 'function') return;
  try {
    void Promise.resolve(bridge.setTheme(mode)).catch(() => {});
  } catch {
    /* old shell or denied origin: the attribute observer remains the source of truth */
  }
}

export function App() {
  useLocale();
  const [route, go] = useRoute();
  useEffect(() => {
    if (route.view === 'sessions') SessionsView.preload();
  }, [route.view]);
  const [railOpen, setRailOpen] = useState<boolean>(readSidebarOpen);
  const toggleRail = useCallback(() => {
    setRailOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(SIDEBAR_OPEN_KEY, next ? 'true' : 'false');
      } catch {
        /* ignore storage failures */
      }
      return next;
    });
  }, []);
  const [storedTheme, setTheme] = useLocal<ThemeMode>('crossnode.theme', 'auto');
  const theme = themeMode(storedTheme);
  useEffect(() => applyTheme(theme), [theme]);
  useEffect(() => {
    const syncTheme = (event: StorageEvent) => {
      if (event.key !== 'crossnode.theme' && event.key !== null) return;
      try { setTheme(themeMode(JSON.parse(event.newValue ?? '"auto"'))); }
      catch { setTheme('auto'); }
    };
    window.addEventListener('storage', syncTheme);
    return () => window.removeEventListener('storage', syncTheme);
  }, [setTheme]);
  const [storedPalette, setLightPalette] = useLocal<LightPalette>(LIGHT_PALETTE_KEY, DEFAULT_LIGHT_PALETTE);
  const palette = lightPalette(storedPalette);
  useEffect(() => {
    document.documentElement.dataset.lightPalette = palette;
  }, [palette]);
  useEffect(() => {
    const syncPalette = (event: StorageEvent) => {
      if (event.key !== LIGHT_PALETTE_KEY && event.key !== null) return;
      try { setLightPalette(lightPalette(JSON.parse(event.newValue ?? 'null'))); }
      catch { setLightPalette(DEFAULT_LIGHT_PALETTE); }
    };
    window.addEventListener('storage', syncPalette);
    return () => window.removeEventListener('storage', syncPalette);
  }, [setLightPalette]);

  const projects = useResource(
    'projects',
    (signal) => read('projects.list', {}, signal),
    takeBootstrap('projects', 'view-shell'),
  );
  const lastPosition = useResource(
    'navigation-preferences',
    (signal) => read('system.preferences.get', {}, signal),
    takeBootstrap('preferences', 'view-shell'),
  );
  useEffect(() => {
    const data = lastPosition.data;
    if (!data || typeof data !== 'object') return;
    hydrateWordWrap(data.word_wrap);
    if (
      !(
        'reply_font_style' in data ||
        'local_font_family' in data ||
        'ui_font_family' in data ||
        'mono_font_family' in data
      )
    ) {
      return;
    }
    const prefs = normalizeTypographyPreferences(data);
    applyTypographyToDocument(prefs);
    writeStoredTypography(prefs);
  }, [lastPosition.data]);
  const [summariesReady, setSummariesReady] = useState(false);
  const [summarySeed] = useState(() => ({
    unread: takeBootstrap('unread_counts', 'view-shell'),
    pending: takeBootstrap('pending', 'view-shell'),
  }));
  const unreadCounts = useLiveResource(
    'conversation-unread-counts',
    (signal) => read('conversations.unread_counts', {}, signal),
    summarySeed.unread,
    { enabled: summariesReady || !!summarySeed.unread, skipInitialFetch: !!summarySeed.unread },
  );
  const characterProfiles = useAgentProfiles(true);
  const pending = useLiveResource(
    'pending',
    (signal) => read('pending.summary', {}, signal),
    summarySeed.pending,
    { enabled: summariesReady || !!summarySeed.pending, skipInitialFetch: !!summarySeed.pending },
  );
  const activeProjectIdRef = useRef<string | null>(null);
  const refreshSystem = useCoalesced(() => {
    projects.reload();
    pending.reload();
    unreadCounts.reload();
    characterProfiles.reload();
    bumpSystemSignal();
  }, 400);
  const system = useEventStream(
    'system',
    (after, signal, onOpen, options) => client.managementEvents(after, signal, onOpen, options),
    (event) => {
      if (event.kind === 'nodes.runtime_connected') {
        const nodeId = (event.payload as {node_id?: unknown})?.node_id;
        if (typeof nodeId === 'string') preparationNodeConnected(nodeId, event.sequence);
        return;
      }
      handleModelCatalogEvent(event);
      handleClaudeAccountEvent(event);
      // Usage-limit auto-continue updates are applied in place (composer card + sidebar);
      // they never need the app-wide refresh cascade.
      if (applyUsageLimitEvent(event)) return;
      if (NON_STRUCTURAL_SYSTEM_EVENTS.has(event.kind)) return;
      if (event.kind.startsWith('memory.')) {
        bumpMemorySignal();
        return;
      }
      if (event.kind.startsWith('swarm.')) {
        // Ignore high-frequency board/overview chatter on the global system stream.
        // Lifecycle & member-activity transitions refresh inactive project folders
        // (active project events are already handled on projectStream).
        if (SWARM_SIDEBAR_SYNC_EVENTS.has(event.kind)) {
          const eventProjectId =
            event.payload &&
            typeof event.payload === 'object' &&
            typeof (event.payload as { project_id?: unknown }).project_id === 'string'
              ? (event.payload as { project_id: string }).project_id
              : null;
          if (!eventProjectId || eventProjectId !== activeProjectIdRef.current) {
            bumpSwarmSignal(event.payload);
            refreshSystem();
          }
        }
        return;
      }
      refreshSystem();
    },
    (reconnected) => { if (reconnected) refreshSystem(); },
    () => { invalidateModelCatalogs(); claudeAccountSnapshots.reset(); resetUsageLimitOverrides(); refreshSystem(); },
  );

  const [openedProjectIds, setOpenedProjectIds] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    if (!projects.data) return;
    setOpenedProjectIds((previous) => {
      if (!previous.size) return previous;
      let changed = false;
      const next = new Set(previous);
      for (const id of previous) {
        const current = projects.data!.find((item) => item.id === id);
        if (!current || current.open) {
          next.delete(id);
          changed = true;
        }
      }
      return changed ? next : previous;
    });
  }, [projects.data]);
  const effectiveProjectsData = useMemo(
    () =>
      projects.data && openedProjectIds.size
        ? projects.data.map((item) => (!item.open && openedProjectIds.has(item.id) ? { ...item, open: true } : item))
        : projects.data,
    [projects.data, openedProjectIds],
  );
  const markProjectOpened = useCallback((projectId: string) => {
    setOpenedProjectIds((previous) => (previous.has(projectId) ? previous : new Set(previous).add(projectId)));
  }, []);
  const navigationMemory = useNavigationMemory(route, effectiveProjectsData, projects.reload, markProjectOpened);
  useEffect(() => {
    if (!navigationMemory.ready || summariesReady) return;
    // Let the first route replace its loading view and paint before asking the
    // Host to traverse other projects. Hidden windows still receive a baseline.
    const start = () => setSummariesReady(true);
    const fallback = window.setTimeout(start, 1500);
    let frame = 0;
    let idle: number | undefined;
    const afterRoute = () => {
      const main = document.getElementById('main');
      if (!main?.firstElementChild || main.querySelector('.boot-stage')) {
        frame = requestAnimationFrame(afterRoute);
        return;
      }
      frame = requestAnimationFrame(() => {
        if (typeof window.requestIdleCallback === 'function') {
          idle = window.requestIdleCallback(start, { timeout: 300 });
        } else start();
      });
    };
    frame = requestAnimationFrame(afterRoute);
    return () => {
      cancelAnimationFrame(frame);
      if (idle !== undefined) window.cancelIdleCallback(idle);
      window.clearTimeout(fallback);
    };
  }, [navigationMemory.ready, summariesReady]);
  const list = navigationMemory.projects;
  const project = navigationMemory.project;
  useStartupRoute(navigationMemory.ready, route, !!project?.open);
  const projectAction = useAction();
  const [management, setManagement] = useState<Project | null>(null);
  const [settingsProject, setSettingsProject] = useState<Project | null>(null);
  const [historySearchOpen, setHistorySearchOpen] = useState(false);
  const manageProject = useEventCallback((target: Project, action: ProjectAction) => {
    if (action === 'settings') { setSettingsProject(target); return; }
    if (action !== 'open') { setManagement(target); return; }
    void projectAction.run('open:' + target.id,
      () => openProjectOnce(target.id, { label: t('打开项目 ', 'Open project ') + target.name }),
      t('项目已打开', 'Project opened')).then(result => {
      if (!result) return;
      markProjectOpened(target.id);
      navigationMemory.lifecycle.restored(target.id);
      projects.reload();
      go({ project: target.id, view: 'sessions', item: null });
    });
  });

  const ensureProjectOpen = useEventCallback(async (target: Project) => {
    if (target.open || openedProjectIds.has(target.id)) return true;
    try {
      await openProjectOnce(target.id, { label: t('打开项目 ', 'Open project ') + target.name });
    } catch {
      toast(t('无法打开项目 ', 'Could not open project ') + target.name, 'bad');
      return false;
    }
    markProjectOpened(target.id);
    navigationMemory.lifecycle.restored(target.id);
    projects.reload();
    return true;
  });

  const openScratch = useEventCallback(async () => {
    const scratch = await mutate('projects.ensure_scratch', {}, t('准备 No folder', 'Prepare No folder'));
    markProjectOpened(scratch.id);
    navigationMemory.lifecycle.restored(scratch.id);
    projects.reload();
    return scratch.id;
  });

  const projectId = project?.open ? project.id : null;
  activeProjectIdRef.current = projectId;
  const projectRefreshes = useRef(new Map<string, string | undefined>());
  const flushProjectRefreshes = useCoalesced(() => {
    for (const [id, kind] of projectRefreshes.current) bumpProjectSignal(id, kind);
    projectRefreshes.current.clear();
    pending.reload();
    unreadCounts.reload();
  }, 300);
  const refreshProjectEvents = useCallback((id: string, kind?: string) => {
    // Use the stream's project, not whichever pane is focused when the batch flushes.
    projectRefreshes.current.set(id, kind ?? projectRefreshes.current.get(id));
    flushProjectRefreshes();
  }, [flushProjectRefreshes]);
  const onProjectEvent = useCallback((id: string, event: StreamEvent) => {
    if (event.kind === 'subagent.updated') {
      bumpSubagentSignal(event.payload);
      return;
    }
    if (event.kind.startsWith('memory.')) {
      bumpMemorySignal();
      return;
    }
    if (event.kind.startsWith('swarm.')) {
      bumpSwarmSignal(event.payload);
      // Board/overview chatter doesn't change sidebar working/attention state.
      if (!SWARM_SIDEBAR_SYNC_EVENTS.has(event.kind)) return;
    }
    refreshProjectEvents(id, event.kind);
  }, [refreshProjectEvents]);
  const unreadByProject = useMemo(
    () =>
      Object.fromEntries(
        (unreadCounts.data ?? []).map((item) => [item.project_id, item.unread + item.attention]),
      ),
    [unreadCounts.data],
  );
  const unreadTotal = Object.values(unreadByProject).reduce((sum, count) => sum + count, 0);
  useEffect(() => {
    const title = unreadTotal ? `(${unreadTotal}) Crossnode` : 'Crossnode';
    document.title = title;
    setNativeTitle(title);
  }, [unreadTotal]);
  const previousUnread = useRef<number | null>(null);
  useEffect(() => {
    if (!unreadCounts.data) return;
    const before = previousUnread.current;
    previousUnread.current = unreadTotal;
    if (before === null || unreadTotal <= before) return;
    const mode = lastPosition.data?.notify_mode ?? 'background';
    const hidden = document.visibilityState !== 'visible' || !document.hasFocus();
    if (mode === 'never' || (mode === 'background' && !hidden)) return;
    notifyNative('Crossnode', t(`${unreadTotal} 个会话有新的未读更新`, `${unreadTotal} conversations have new unread updates`));
    requestNativeAttention();
  }, [unreadCounts.data, unreadTotal, lastPosition.data?.notify_mode]);
  useEffect(() => {
    // A horizontal-only markdown table or fenced code block still computes
    // overflow-y:auto. WebView2 can trap vertical wheel gestures inside that
    // non-scrollable box (in chat logs, file preview markdown panes, diffs, dialogs, etc.);
    // forward vertical wheel events to the nearest real vertical scroller.
    const forwardWheel = (event: WheelEvent) => {
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        !event.deltaY ||
        Math.abs(event.deltaX) > Math.abs(event.deltaY)
      ) {
        return;
      }
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      let trapped = false;
      let scroller: HTMLElement | null = null;
      let node: HTMLElement | null = target instanceof HTMLElement ? target : target.parentElement;
      while (node && node !== document.documentElement) {
        const overflowY = getComputedStyle(node).overflowY;
        if (overflowY === 'auto' || overflowY === 'scroll') {
          const horizontalOnly = node.matches('.md-table, .md-math-block, .md-pre > pre');
          const canScrollVertically = !horizontalOnly && node.scrollHeight > node.clientHeight + 1;
          if (canScrollVertically) {
            scroller = node;
            break;
          }
          trapped = true;
        }
        node = node.parentElement;
      }
      if (!trapped || !scroller) return;
      const dy =
        event.deltaMode === 1
          ? event.deltaY * 16
          : event.deltaMode === 2
            ? event.deltaY * (scroller.clientHeight || window.innerHeight)
            : event.deltaY;
      const before = scroller.scrollTop;
      scroller.scrollTop = before + dy;
      if (scroller.scrollTop !== before) event.preventDefault();
    };
    document.addEventListener('wheel', forwardWheel, { passive: false });
    return () => document.removeEventListener('wheel', forwardWheel);
  }, []);
  const reloadUnreadCounts = unreadCounts.reload;
  const reloadLastPosition = lastPosition.reload;
  useEffect(() => {
    const refresh = () => reloadUnreadCounts();
    const refreshPreferences = () => reloadLastPosition();
    window.addEventListener('crossnode:unread-changed', refresh);
    window.addEventListener('crossnode:preferences-changed', refreshPreferences);
    return () => {
      window.removeEventListener('crossnode:unread-changed', refresh);
      window.removeEventListener('crossnode:preferences-changed', refreshPreferences);
    };
  }, [reloadUnreadCounts, reloadLastPosition]);
  const projectStream = useEventStream<StreamEvent>(
    projectId ? 'project:' + projectId : null,
    (after, signal, onOpen, options) => client.events(projectId ?? '', after, signal, onOpen, options),
    (event) => { if (projectId) onProjectEvent(projectId, event); },
    (reconnected) => { if (projectId && reconnected) refreshProjectEvents(projectId); },
    () => { if (projectId) refreshProjectEvents(projectId, 'stream.reset'); },
  );

  // Snapshot polling remains available while streams wait for a shared transport slot.
  useVisiblePoll(() => {
    if (system.status !== 'live') refreshSystem();
    if (projectId && projectStream.status !== 'live') refreshProjectEvents(projectId);
  }, 5000);

  // Alt+1…9, Alt+0 jump between sections; Ctrl/Cmd+Shift+F opens global history search.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        setHistorySearchOpen((open) => !open);
        return;
      }
      if (!event.altKey || event.ctrlKey || event.metaKey) return;
      if ((event.target as HTMLElement)?.closest('input,textarea,select,[contenteditable=true]')) return;
      const index = NAV.findIndex((_,i)=>shortcut(i)===event.key.toLowerCase());
      if (index >= 0 && index < NAV.length) {
        event.preventDefault();
        go({ view: NAV[index].view });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [go]);

  const projectActionsBusy = !!projectAction.busy || !!management || !!settingsProject;
  const state: AppState = useMemo(
    () => ({
      route,
      go,
      projects: list,
      project,
      reloadProjects: projects.reload,
      projectLifecycle: navigationMemory.lifecycle,
      projectRestore: navigationMemory.restore,
      pending: pending.data,
      reloadPending: pending.reload,
      refreshProjectEvents,
      onProjectEvent,
      // High-frequency SSE ticks live in workbenchLiveStore (useProjectTick / useSystemTick)
      // so SSE broadcasts never re-render the entire AppContext consumer tree.
      projectTick: 0,
      lastProjectKind: null,
      projectStream: projectStream.status,
      systemTick: 0,
      theme,
      setTheme,
      lightPalette: palette,
      setLightPalette,
      unreadByProject,
      onProjectAction: manageProject,
      projectActionsBusy,
      ensureProjectOpen,
      openScratch,
    }),
    [
      route,
      go,
      list,
      project,
      projects.reload,
      navigationMemory.lifecycle,
      navigationMemory.restore,
      pending.data,
      pending.reload,
      refreshProjectEvents,
      onProjectEvent,
      projectStream.status,
      theme,
      setTheme,
      palette,
      setLightPalette,
      unreadByProject,
      manageProject,
      projectActionsBusy,
      ensureProjectOpen,
      openScratch,
    ],
  );

  const workspace = WORKSPACE_VIEWS.has(route.view);
  // Mode is exclusively a function of the route. Remember where the user was so
  // entering/leaving management never destroys their conversation context.
  useEffect(() => {
    if (!workspace || !project) return;
    localStorage.setItem(
      lastWorkspaceKey(project.id),
      JSON.stringify({ view: route.view, item: route.item ?? null }),
    );
  }, [workspace, project, route.view, route.item]);
  useEffect(() => {
    if (workspace || !MANAGEMENT_VIEWS.has(route.view)) return;
    localStorage.setItem(LAST_MANAGE, route.view);
  }, [workspace, route.view]);

  if (!projects.data && projects.error)
    return <BootError error={projects.error} onRetry={projects.reload} />;
  if (!navigationMemory.ready)
    return <BootShell label={t('正在恢复上次位置', 'Restoring last position')} />;

  const summary = pending.data?.projects.find((p) => p.project_id === project?.id);
  const visibleNav: Array<{ view: View; label: string; icon: IconName; group?: string; shortcut: string }> =
    workspace ? WORKSPACE_NAV : MANAGEMENT_NAV;
  const counts: Partial<Record<View, number | null>> = {
    sessions: summary?.questions || null,
    records: null,
  };
  const lastWorkspace = readWorkspaceTarget(project?.id);
  const manageView = readManageView();
  const navigation = (
    <nav
      className={'nav' + (workspace ? '' : ' nav-manage-list')}
      aria-label={t("主导航", "Main navigation")}
    >
      {visibleNav.map((item) => {
        const current = route.view === item.view;

        const count = counts[item.view];
        return (
          <div key={item.view} style={{ display: 'contents' }}>
            {item.group ? (
              <div className="grp" role="presentation">
                {item.group}
              </div>
            ) : null}
            <a
              href={href({ project: project?.id ?? null, view: item.view, item: null })}
              aria-current={current ? 'page' : undefined}
              title={item.label + '（Alt+' + item.shortcut + '）'}
            >
              <Icon name={item.icon} />
              <span>{item.label}</span>
              {typeof count === 'number' ? (
                <span className={'count' + (count === 0 ? ' zero' : '')}
                  title={item.view === 'sessions' ? t('待回答的提问', 'Questions awaiting answers') : undefined}>{count}</span>
              ) : null}
            </a>
          </div>
        );
      })}
    </nav>
  );

  return (
    <AppContext.Provider value={state}>
      <CharacterProfilesProvider profiles={characterProfiles.data ?? []}>
      <TitlebarProvider>
      <div className="app" data-rail-collapsed={!railOpen ? 'true' : undefined}>
        <AppTitlebar
          railOpen={railOpen}
          onToggleRail={toggleRail}
          onBrandClick={() => go({ view: 'sessions', item: null })}
        />
        <aside className="rail">
          {route.view !== 'sessions' ? (
            <ProjectSwitcher
              projects={list}
              current={project}
              unread={unreadByProject}
              onProjectAction={manageProject}
              actionsBusy={projectActionsBusy}
              onSelect={(id) => {
                go(selectProjectRoute(route, id, readWorkspaceTarget(id)));
              }}
              openHref={href({ project: project?.id ?? null, view: 'projects', item: 'new' })}
              manageHref={href({ project: project?.id ?? null, view: 'projects', item: null })}
            />
          ) : null}
          <ErrorNote error={projectAction.error} />
          {workspace ? (
            <>
              <div id="workspace-conversation-list" className="workspace-conversation-list" />
              {route.view === 'sessions' && (!!project || !projects.data) ? (
                <BootRailSkeleton className="rail-loading-skeleton" />
              ) : null}
              {route.view !== 'sessions' ? navigation : null}
              <div className="rail-workspace-foot">
                <button
                  type="button"
                  className="nav-manage"
                  title={t('全局搜索项目历史对话与 Swarm（Ctrl+Shift+F）', 'Search project history & Swarms (Ctrl+Shift+F)')}
                  onClick={() => setHistorySearchOpen(true)}
                >
                  <Icon name="search" size={16} />
                  <span>{t('搜索历史', 'Search history')}</span>
                </button>
                {lastPosition.data?.memory_enabled !== false ? (
                  <button
                    type="button"
                    className="nav-manage"
                    onClick={() => go({ view: 'memories', item: null })}
                  >
                    <Icon name="memory" size={16} />
                    <span>{t('长期记忆', 'Memories')}</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  className="nav-manage"
                  onClick={() => go({ view: manageView, item: null })}
                >
                  <Icon name="system" size={16} />
                  <span>{t('设置', 'Settings')}</span>
                </button>
              </div>
            </>
          ) : (
            <>
              <button
                type="button"
                className="nav-manage nav-back"
                onClick={() =>
                  go(lastWorkspace ?? { view: 'sessions', item: null })
                }
              >
                <Icon name="back" size={16} />
                <span>{t('返回会话', 'Back to chats')}</span>
              </button>
              {navigation}
            </>
          )}
          <ConnectionNotice
            live={
              system.status === 'live' &&
              (!project?.open || projectStream.status === 'live')
            }
          />
        </aside>
        <main className="main" id="main">
          <Routed
            route={route}
            project={project}
            hasProjects={list.length > 0}
            loading={!navigationMemory.ready || (projects.loading && !projects.data)}
          />
        </main>
      </div>
      </TitlebarProvider>
      {management && <ProjectActionDialog key={management.id}
        project={management} onClose={() => setManagement(null)}
        onStart={target => navigationMemory.lifecycle.removing(target.id)}
        onFailure={(target, error) => navigationMemory.lifecycle.removalFailed(target.id, error.uncertain)}
        onSuccess={target => {
          setManagement(null);
          navigationMemory.lifecycle.removed(target.id);
        }}/>}
      {settingsProject && <ProjectSettingsDialog key={settingsProject.id}
        project={settingsProject}
        onClose={() => setSettingsProject(null)}
        onSaved={() => {
          setSettingsProject(null);
          projects.reload();
        }}/>}
      <HistorySearchDialog
        open={historySearchOpen}
        onClose={() => setHistorySearchOpen(false)}
        projectId={project?.id ?? null}
      />
      <IntentTray />
      <Toasts />
      </CharacterProfilesProvider>
    </AppContext.Provider>
  );
}

function Routed({
  route,
  project,
  hasProjects,
  loading,
}: {
  route: Route;
  project: Project | null;
  hasProjects: boolean;
  loading: boolean;
}) {
  useLocale();
  const global: Partial<Record<View, ReactNode>> = {
    agents: <AgentsView />,
    nodes: <NodesView />,
    connections: <ConnectionsView />,
    usage: <UsageView />,
    extensions: <ExtensionsView />,
    system: <SystemView />,
    projects: <ProjectsView />,
  };
  if (global[route.view]) return <>{global[route.view]}</>;
  if (loading) return <StartupStage label={t('正在准备项目', 'Preparing workspace')} />;
  if (!project)
    return hasProjects ? (
      <div className="page">
        <Empty
          title={t("找不到这个项目", "Project not found")}
          action={
            <a className="btn primary" href={href({ project: null, view: 'projects', item: 'new' })}>{t("打开项目", "Open project")}</a>
          }
        >
          {t("链接里的项目已不存在或已更改，请在左侧重新选择。", "This project is no longer available. Select another project in the sidebar.")}
        </Empty>
      </div>
    ) : (
      <FirstRun />
    );
  switch (route.view) {
    case 'sessions':
      return (
        <ProjectGate project={project}>
          <SessionsView project={project} focus={route.item} />
        </ProjectGate>
      );
    case 'executions':
      return (
        <ProjectGate project={project}>
          <SessionsView project={project} focus={route.item} executions />
        </ProjectGate>
      );
    case 'records':
      return (
        <ProjectGate project={project}>
          <RecordsView key={project.id} project={project} focus={route.item} />
        </ProjectGate>
      );
    case 'memories':
      return (
        <ProjectGate project={project}>
          <MemoriesView key={project.id} />
        </ProjectGate>
      );
    case 'lab':
      return (
        <ProjectGate project={project}>
          <LabView key={project.id} project={project} />
        </ProjectGate>
      );
    default:
      return <ProjectGate project={project}><SessionsView project={project} focus={null} /></ProjectGate>;
  }
}

/** No project yet: start chatting right away (in the scratch workspace), or open a folder first. */
function FirstRun() {
  useLocale();
  const scratch = useScratchChat();
  useStartupPhase('empty_workspace', true);
  return (
    <div className="page">
      <Empty
        title={t("开始使用 Crossnode", "Get started with Crossnode")}
        action={
          <div className="row" style={{ justifyContent: 'center' }}>
            <Button variant="primary" icon="plus" busy={scratch.busy} disabled={!scratch.available} onClick={scratch.start}>
              {t("直接开始对话", "Start a chat")}
            </Button>
            <a className="btn" href={href({ project: null, view: 'projects', item: 'new' })}>{t("打开项目", "Open project")}</a>
          </div>
        }
      >
        {t(
          "可以直接开始对话，会话会放在「No folder」里；也可以打开一个本地项目文件夹，让 Agent 在里面工作。",
          "Start a chat right away; it goes to No folder. Or open a local project folder for your agents to work in.",
        )}
      </Empty>
      <ErrorNote error={scratch.error} />
    </div>
  );
}

/** A saved chat can render its catalogue snapshot while the Host opens.
 * All other routes wait for a confirmed project before mounting. */
export function ProjectGate({ project, children }: { project: Project; children: ReactNode }) {
  useLocale();
  const { route, projectRestore, reloadProjects } = useApp();
  const [failure, setFailure] = useState<ApiError | null>(null);
  const [attempt, setAttempt] = useState(0);
  const startup = projectRestore?.projectId === project.id && !attempt ? projectRestore : null;
  useEffect(() => {
    if (project.open || startup) return;
    let live = true;
    setFailure(null);
    void openProjectOnce(project.id, { label: t('打开项目 ', 'Open project ') + project.name })
      .then(() => {
        if (live) reloadProjects();
      })
      .catch((caught) => {
        if (live) setFailure(caught as ApiError);
      });
    return () => {
      live = false;
    };
  }, [project.id, project.name, project.open, startup, attempt, reloadProjects]);
  if (project.open || (startup?.previewId && route.view === 'sessions' &&
      (!route.item || route.item === startup.previewId))) return <>{children}</>;
  const error = startup?.error ?? failure;
  if (error)
    return (
      <div className="page">
        <div className="panel pad stack" style={{ maxWidth: 620 }}>
          <Empty
            title={t('无法打开项目', 'Could not open project')}
            state="failed"
            seedId={project.id}
          >
            {error.message}
          </Empty>
          <ErrorNote error={error} />
          <div className="row" style={{ justifyContent: 'center' }}>
            <Button
              variant="primary"
              icon="refresh"
              onClick={() => setAttempt((value) => value + 1)}
            >
              {t('重试', 'Retry')}
            </Button>
            <a
              className="btn"
              href={href({ project: project.id, view: 'projects', item: null })}
            >
              {t('管理项目', 'Manage project')}
            </a>
          </div>
        </div>
      </div>
    );
  return <StartupStage label={t('正在打开 ', 'Opening ') + project.name} />;
}

function ConnectionNotice({ live }: { live: boolean }) {
  useLocale();
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (live) {
      setShown(false);
      return;
    }
    const timer = window.setTimeout(() => setShown(true), 10_000);
    return () => window.clearTimeout(timer);
  }, [live]);
  if (!shown) return null;
  return (
    <div className="connection-notice" role="status" aria-live="polite">
      <span className="connection-notice-dot" aria-hidden="true" />
      {t('连接中断，正在重连…', 'Connection lost. Reconnecting…')}
    </div>
  );
}

export function Beacon({
  status,
  lastAt,
  label,
}: {
  status: StreamStatus;
  lastAt: number | null;
  label: string;
}) {
  useLocale();
  const [pulse, setPulse] = useState(false);
  useEffect(() => {
    if (!lastAt) return;
    setPulse(true);
    const timer = setTimeout(() => setPulse(false), 900);
    return () => clearTimeout(timer);
  }, [lastAt]);
  const text =
    status === 'live'
      ? t("实时", "Live")
      : status === 'retrying'
        ? t("重连中", "Reconnecting")
        : status === 'connecting'
          ? t("连接中", "Connecting")
          : t("未连接", "Disconnected");
  return (
    <span className="beacon" data-status={status} data-pulse={pulse ? '1' : '0'}>
      <i aria-hidden="true" />
      {label} · {text}
    </span>
  );
}

function BootError({ error, onRetry }: { error: ApiError; onRetry: () => void }) {
  useLocale();
  return (
    <div className="page" style={{ maxWidth: 640, paddingTop: '12vh' }}>
      <div className="stack loose">
        <div className="row" style={{ gap: 12 }}>
          <Mark size={40} />
          <h1 className="h1">{t("连不上本机 Owner 接口", "Cannot connect to the local Owner API")}</h1>
        </div>
        <p className="lede">{t("工作台只通过同源 Owner API 工作，身份由桌面端的一次性启动链接写入。如果是直接打开了这个地址，或启动链接已经用过，请从 Crossnode 桌面端重新打开。", "Open Crossnode from its desktop shortcut to sign in through a one-time launch link. Direct URLs and previously used launch links cannot sign you in.")}</p>
        <Notice
          tone={error.uncertain ? 'unknown' : 'bad'}
          title={errorHint[error.code] ?? t("请求没有成功", "Request failed")}
          detail={
            <>
              <span className="mono">{error.code}</span> · {error.message}
            </>
          }
        />
        <div>
          <Button variant="primary" icon="refresh" onClick={onRetry}>{t("重试连接", "Retry connection")}</Button>
        </div>
      </div>
    </div>
  );
}

/** Compact tray for unconfirmed message sends from other conversations. */
export function IntentTray() {
  useLocale();
  const { route } = useApp();
  const all = useStore(intents);
  const [busy, setBusy] = useState<string | null>(null);
  const replay = useCallback(async (requestId: string) => {
    const intent = intents.get().find((i) => i.requestId === requestId);
    if (!intent) return;
    setBusy(requestId);
    try {
      await replayIntent(intent);
      toast(t("已重试：", "Retried: ") + intent.label, 'ok');
    } catch {
      /* keep the original unconfirmed intent when observation fails */
    } finally {
      setBusy(null);
    }
  }, []);
  const sorted = useMemo(
    () =>
      all
        .filter((intent) => {
          if (!intent.error) return false;
          const chatId = (intent.params as { conversation_id?: string } | null)?.conversation_id;
          // The active conversation already displays its own inline send-recovery bar.
          if (route.view === 'sessions' && chatId && route.item === chatId) return false;
          return true;
        })
        .sort((a, b) => a.created_at.localeCompare(b.created_at)),
    [all, route.view, route.item],
  );
  if (!sorted.length) return null;
  return (
    <details className="tray">
      <summary>
        <Icon name="alert" />
        <span className="grow">{sorted.length}{t(" 条发送待确认", " unconfirmed sends")}</span>
        <button
          type="button"
          className="btn quiet sm"
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            for (const intent of sorted) forgetIntent(intent.requestId);
          }}
        >
          {t("忽略", "Dismiss")}
        </button>
      </summary>
      <div className="items">
        {sorted.map((intent) => {
          const chatId = (intent.params as { conversation_id?: string } | null)?.conversation_id;
          const chatHref = intent.method === 'conversations.send' && intent.scope?.project_id && chatId
            ? href({ project: intent.scope.project_id, view: 'sessions', item: chatId }) : null;
          return <div key={intent.requestId} className="item">
            <div className="row">
              <b className="grow wrap">{intent.label}</b>
              <span className="muted" style={{ fontSize: 12 }}>
                {ago(intent.error?.at ?? intent.created_at)}
              </span>
            </div>
            <div style={{ fontSize: 12.5 }} className="ink2">
              {chatHref
                ? t('该消息尚未收到发送确认，可前往原会话查看是否已送达。', 'This send was not confirmed. Open the conversation to check whether it arrived.')
                : t('未收到发送确认，可直接重试或忽略。', 'Send confirmation was not received. You can retry or dismiss it.')}
            </div>
            <div className="row wrap-row">
              {chatHref ? <a className="btn small" href={chatHref}>{t('前往会话', 'Open chat')}</a> : <Button
                small
                icon="refresh"
                busy={busy === intent.requestId}
                onClick={() => void replay(intent.requestId)}
              >{t("重试", "Retry")}</Button>}
              <Button
                small
                variant="quiet"
                onClick={() => forgetIntent(intent.requestId)}
              >{t("忽略", "Dismiss")}</Button>
            </div>
          </div>;
        })}
      </div>
    </details>
  );
}
