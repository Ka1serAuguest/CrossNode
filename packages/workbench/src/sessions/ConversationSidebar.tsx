import { ConversationTree } from '../ui-conversation-tree.tsx';
import { FolderConversations, ProjectFolder, useFolderPreferences, type FolderConversationEntry } from '../ui-project-folders.tsx';
import { conversationForkTitle, FOLDER_CONVERSATION_LIMIT } from '../lib-conversation-tree.ts';
import { useConversationAncestors } from '../lib-conversation-ancestors.ts';
import { t as tr, useLocale as useChatLocale } from '../lib-i18n.ts';
import { createPortal } from 'react-dom';
import { ScrollingTitle } from '../ui-scrolling-title.tsx';
import { ConversationStatus } from '../ui-conversation-status.tsx';
import { UsageLimitAwareStatus, UsageLimitSidebarHint } from '../ui-usage-limit-continue.tsx';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent, type ReactNode, type MouseEvent as ReactMouseEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { client, read } from '../lib-api.ts';
import { href } from '../lib-hooks.ts';
import { useCachedList } from '../lib-list-cache.ts';
import { useOnChange, useVisiblePoll } from '../lib-hooks2.ts';
import { ago } from '../lib-format.ts';
import { toast, useEventCallback, useProjectTick, useSystemTick } from '../lib-store.ts';
import type { Profile, Project } from '../lib-types.ts';
import { Avatar } from '../ui-avatar.tsx';
import { ProviderMark } from '../ui-provider-mark.tsx';
import { Button, Empty, ErrorNote, Loading, useAction } from '../ui-kit.tsx';
import { useApp } from '../view-shell.tsx';
import { useBootstrapSessionList } from '../lib-bootstrap.ts';
import { useStartupPhase } from '../lib-startup.ts';
import {
  closePane,
  ensurePrimaryPane,
  findPaneByConversation,
  focusPane,
  getFocusedPane,
  insertConversationAtDrop,
  openInSplitPane,
  pruneInvalidPanes,
  readSplitWorkspaceState,
  replacePaneConversation,
  selectSidebarConversation,
  setSplitRatios,
  swapPanes,
  toggleMaximizePane,
  togglePinDock,
  writeSplitWorkspaceState,
  type SplitDropTarget,
  type SplitRatios,
  type SplitWorkspaceState,
} from '../lib-split-workspace.ts';
import {
  clearActiveSplitDrag,
  setActiveSplitDrag,
  SPLIT_CONVERSATION_DRAG_MIME,
  SplitWorkspace,
} from './SplitWorkspace.tsx';
import {
  ConversationActionDialog,
  type ConversationActionChoice,
  type ConversationActionTarget,
  type ConversationLifecycleChange,
} from '../ui-conversation-actions.tsx';
import { ContextMenu, menuAnchor, useContextMenuState, type ContextMenuItem } from '../ui-context-menu.tsx';
import type { ConversationSort } from '../lib-conversation-tree.ts';

/** The sidebar's own empty space, not a row, folder heading or control. */
const SIDEBAR_BLANK = '.chat-list, .chat-list-top, .chat-list-body, .chat-folder, .chat-folder-body, .chat-conversation-tree, .chat-list-none, .chat-folder-none, .chat-list-divider';
import { Icon } from '../ui-icons.tsx';
import { BackgroundTasksIndicator } from '../ui-background-tasks.tsx';
import { PAGE, PENDING_NEW, actionTarget, mergeConversations, type Conversation, type ConversationEntry } from './session-helpers.tsx';


const SIDEBAR_HOST = 'workspace-conversation-list';
/** Sidebar state that must survive the per-project remount of the sessions view. */
const sidebarMemory = { scrollTop: 0, search: '' };

type ConversationSwarmActivity = {
  swarm_id?: string;
  status?: string;
  working_members?: number;
  needs_attention?: boolean;
};

/** Background work that keeps a conversation "working" after its own reply ends: Swarm members and collaborator Calls. */
function conversationSwarmFlags(item: unknown): { swarmWorking: boolean; swarmAttention: boolean } {
  const record = item && typeof item === 'object'
    ? (item as { swarm_activity?: ConversationSwarmActivity | null; call_activity?: { working_calls?: number } | null })
    : null;
  const swarmActivity = record?.swarm_activity ?? null;
  return {
    swarmWorking: (swarmActivity?.working_members ?? 0) > 0 || (record?.call_activity?.working_calls ?? 0) > 0,
    swarmAttention: Boolean(swarmActivity?.needs_attention),
  };
}

function SidebarPortal({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  // The rail host already exists when a project's view mounts; resolving it during the first
  // render keeps the list from flashing inline in the page before moving into the rail.
  const [host, setHost] = useState<HTMLElement | null>(() =>
    typeof document === 'undefined' ? null : document.getElementById(SIDEBAR_HOST),
  );
  useLayoutEffect(() => {
    if (!enabled) return;
    const element = document.getElementById(SIDEBAR_HOST);
    if (element !== host) setHost(element);
  }, [enabled, host]);
  return enabled && host ? createPortal(children, host) : <>{children}</>;
}

export function ConversationsView({
  project,
  focus,
  profiles,
  tick,
  creating = false,
  onNew,
  onNewInProject,
}: {
  project: Project;
  focus: string | null;
  profiles: Profile[] | undefined;
  tick: number;
  creating?: boolean;
  onNew: () => void;
  onNewInProject?: (target: Project) => void;
}) {
  useChatLocale();
  const { projectTick: appProjectTick, systemTick: appSystemTick, go, projects, unreadByProject, onProjectAction, projectActionsBusy, ensureProjectOpen, projectRestore } = useApp();
  const projectTick = useProjectTick(project.id, appProjectTick);
  const systemTick = useSystemTick(appSystemTick);
  const folders = useFolderPreferences(project.id);
  const expandFolder = folders.expand;
  useEffect(() => expandFolder(project.id), [project.id, expandFolder]);
  const folderProjects = projects.some((item) => item.id === project.id) ? projects : [project, ...projects];
  const newIn = async (target: Project) => {
    if (target.id === project.id) return onNew();
    if (ensureProjectOpen && !(await ensureProjectOpen(target))) return;
    if (onNewInProject) {
      onNewInProject(target);
      return;
    }
    try {
      sessionStorage.setItem(PENDING_NEW, target.id);
    } catch {
      /* ignored: still switch to the project */
    }
    go({ project: target.id, view: 'sessions', item: null });
  };
  const [menu, setMenu] = useState<{
    project: Project;
    entry: ConversationEntry | FolderConversationEntry;
    anchor: { x: number; y: number };
    origin: HTMLElement;
  } | null>(null);
  const [management, setManagement] = useState<{
    target: ConversationActionTarget;
    choice: ConversationActionChoice;
  } | null>(null);
  const listMenu = useContextMenuState();
  const [managementTick, setManagementTick] = useState(0);
  const [wide, setWide] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(min-width: 821px)').matches,
  );
  useEffect(() => {
    const query = window.matchMedia('(min-width: 821px)');
    const update = () => {
      if (document.hidden || window.innerWidth === 0) return;
      setWide(query.matches);
    };
    update();
    query.addEventListener('change', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      query.removeEventListener('change', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, []);
  const [searchQuery, setSearchQueryState] = useState(sidebarMemory.search);
  const setSearchQuery = (value: string) => {
    sidebarMemory.search = value;
    setSearchQueryState(value);
  };
  const sidebarBody = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (sidebarBody.current) sidebarBody.current.scrollTop = sidebarMemory.scrollTop;
  }, []);
  const searchInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
        if (document.querySelector('dialog[open]')) return;
        event.preventDefault();
        if (!wide) {
          setListOpen(true);
          requestAnimationFrame(() => searchInput.current?.focus());
        } else {
          searchInput.current?.focus();
          searchInput.current?.select();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [wide]);
  const [windowActive, setWindowActive] = useState(
    () =>
      typeof document === 'undefined' ||
      (document.visibilityState === 'visible' && document.hasFocus()),
  );
  useEffect(() => {
    const sync = () => setWindowActive(document.visibilityState === 'visible' && document.hasFocus());
    sync();
    window.addEventListener('focus', sync);
    window.addEventListener('blur', sync);
    document.addEventListener('visibilitychange', sync);
    return () => {
      window.removeEventListener('focus', sync);
      window.removeEventListener('blur', sync);
      document.removeEventListener('visibilitychange', sync);
    };
  }, []);
  useEffect(() => setMenu(null), [focus]);
  useEffect(() => {
    setMenu(null);
    setManagement(null);
  }, [project.id]);
  // Confirmed receipts hide an item immediately, even while an older list request settles.
  const [visibilityChanges, setVisibilityChanges] = useState(
    () => new Map<string, ConversationLifecycleChange>(),
  );
  // Cached per project and shared with the sidebar folders, so switching projects shows the list at once.
  const bootstrapList = useBootstrapSessionList(project.id);
  const list = useCachedList(
    'conversations:' + project.id,
    (signal) => read('conversations.list', { project_id: project.id, limit: PAGE }, signal),
    bootstrapList,
  );
  const pagingEpoch = useRef(0);
  const pageScope = useRef('');
  const scope = project.id;
  if (pageScope.current !== scope) {
    pageScope.current = scope;
    pagingEpoch.current++;
  }
  const reload = useEventCallback(() => {
    ancestors.reload();
    list.reload();
    const epoch = pagingEpoch.current;
    if (older.length)
      void Promise.allSettled(
        older.map((item) => read('conversations.get', { conversation_id: item.id })),
      ).then((results) => {
        if (epoch !== pagingEpoch.current) return;
        const checked = new Map(
          results.flatMap((result, index) =>
            result.status === 'fulfilled' ? [[older[index].id, result.value] as const] : [],
          ),
        );
        setOlder((previous) =>
          previous.flatMap((item) => {
            const current = checked.get(item.id);
            return current ? (current.deleted ? [] : [current]) : [item];
          }),
        );
      });
  });
  useOnChange(reload, [projectTick, systemTick, tick]);
  useVisiblePoll(reload, 12000);
  const [olderPage, setOlderPage] = useState<{ projectId: string; items: Conversation[]; end: boolean }>({
    projectId: project.id,
    items: [],
    end: false,
  });
  const older = olderPage.projectId === project.id ? olderPage.items : [];
  const end = olderPage.projectId === project.id ? olderPage.end : false;
  const setOlder = (next: Conversation[] | ((previous: Conversation[]) => Conversation[])) =>
    setOlderPage((current) => {
      const base = current.projectId === project.id ? current.items : [];
      const items = typeof next === 'function' ? next(base) : next;
      return { projectId: project.id, items, end: current.projectId === project.id ? current.end : false };
    });
  const setEnd = (next: boolean) =>
    setOlderPage((current) => ({
      projectId: project.id,
      items: current.projectId === project.id ? current.items : [],
      end: next,
    }));
  useEffect(() => {
    setOlderPage({ projectId: project.id, items: [], end: false });
  }, [project.id]);
  const lifecycleChanged = (change?: ConversationLifecycleChange) => {
    pagingEpoch.current++;
    setManagementTick((value) => value + 1);
    if (change) {
      setVisibilityChanges((previous) => new Map(previous).set(change.conversationId, change));
      const hidden = change.deleted || change.archived;
      if (hidden) {
        const closedInSplit = findPaneByConversation(splitStateRef.current.panes, project.id, change.conversationId)
          ?? splitStateRef.current.panes.find((pane) => pane.conversationId === change.conversationId);
        if (closedInSplit && splitStateRef.current.panes.length > 1) {
          applySplitState((prev) => closePane(prev, closedInSplit.id), true);
        } else if (currentId === change.conversationId) {
          go({
            view: 'sessions',
            item: entries.find((entry) => entry.id !== change.conversationId)?.id ?? null,
          });
        }
      }
    }
    setOlder([]);
    setEnd(false);
    window.dispatchEvent(new Event('crossnode:unread-changed'));
    reload();
  };
  // Below 960px the list is a drawer over the chat; CSS ignores this state on wider screens.
  const [listOpen, setListOpen] = useState(false);
  const layout = useRef<HTMLDivElement>(null);
  const action = useAction();
  const pagedAgents = mergeConversations(list.data ?? [], older);
  const ancestors = useConversationAncestors(project.id, pagedAgents);
  const conversations = mergeConversations(pagedAgents, ancestors.data ?? [])
    .map((item) => {
      const change = visibilityChanges.get(item.id);
      return change?.kind === 'agent' && change.revision >= item.revision
        ? { ...item, deleted: change.deleted, archived: change.archived ?? item.archived, title: change.title ?? item.title }
        : item;
    })
    .filter((item) => !item.deleted && !item.archived);
  type Entry = ConversationEntry;
  const entries: Entry[] = conversations.map((value) => ({
    kind: 'agent',
    id: value.id,
    created_at: value.created_at,
    value,
  }));
  // A restored row may sort ahead of the open chat; visibility updates must not discard its draft.
  const lastShownConversation = useRef<{ projectId: string; id: string } | undefined>(undefined);
  const currentId =
    focus ??
    (lastShownConversation.current?.projectId === project.id
      ? entries.find((entry) => entry.id === lastShownConversation.current?.id)?.id
      : undefined) ??
    entries[0]?.id;
  useEffect(() => {
    lastShownConversation.current = currentId ? { projectId: project.id, id: currentId } : undefined;
  }, [project.id, currentId]);

  const [maxSplitPanes, setMaxSplitPanes] = useState<1 | 2 | 4>(4);
  const [splitState, setSplitState] = useState<SplitWorkspaceState>(() => {
    const restored = readSplitWorkspaceState(typeof window !== 'undefined' ? window.localStorage : null);
    if (focus) return ensurePrimaryPane(restored, project.id, focus);
    if (restored.panes.length > 1) return restored;
    if (currentId) return ensurePrimaryPane(restored, project.id, currentId);
    return restored;
  });
  useStartupPhase('empty_workspace', !!list.data && !currentId && !splitState.panes.length && project.open);
  const splitStateRef = useRef(splitState);
  splitStateRef.current = splitState;

  // Persist split layout whenever non-empty.
  useEffect(() => {
    if (splitState.panes.length === 0 || typeof window === 'undefined') return;
    writeSplitWorkspaceState(window.localStorage, splitState);
  }, [splitState]);

  // Drop panes whose project no longer exists once the project list is loaded.
  useEffect(() => {
    if (!projects.length) return;
    const validIds = new Set(projects.map((item) => item.id));
    validIds.add(project.id);
    setSplitState((prev) => {
      const next = pruneInvalidPanes(prev, (pane) => validIds.has(pane.projectId));
      splitStateRef.current = next;
      return next;
    });
  }, [projects, project.id]);

  const syncRouteToFocused = useCallback(
    (nextState: SplitWorkspaceState) => {
      const focused = getFocusedPane(nextState);
      if (!focused) return;
      const targetProject = projects.find((item) => item.id === focused.projectId);
      if (targetProject && !targetProject.open && ensureProjectOpen) {
        const expectedPaneId = focused.id;
        void ensureProjectOpen(targetProject).then((opened) => {
          if (!opened) return;
          // Re-verify focus hasn't moved elsewhere while the project was opening.
          const latestFocused = getFocusedPane(splitStateRef.current);
          if (!latestFocused || latestFocused.id !== expectedPaneId) return;
          go({ project: latestFocused.projectId, view: 'sessions', item: latestFocused.conversationId });
        });
        return;
      }
      if (focused.projectId !== project.id || focused.conversationId !== currentId) {
        go({ project: focused.projectId, view: 'sessions', item: focused.conversationId });
      }
    },
    [projects, ensureProjectOpen, go, project.id, currentId],
  );

  const applySplitState = useCallback(
    (updater: (prev: SplitWorkspaceState) => SplitWorkspaceState, syncRoute = false) => {
      const next = updater(splitStateRef.current);
      splitStateRef.current = next;
      setSplitState(next);
      if (syncRoute) syncRouteToFocused(next);
    },
    [syncRouteToFocused],
  );

  // Synchronize external route changes into split state.
  // When focus is absent while multi-pane layout is active, steer the route back to the focused pane
  // instead of overwriting the user's arranged split layout with entries[0].
  useEffect(() => {
    if (creating) return;
    try {
      if (sessionStorage.getItem(PENDING_NEW) === project.id) return;
    } catch {
      /* ignore */
    }
    if (!focus && splitStateRef.current.panes.length > 1) {
      syncRouteToFocused(splitStateRef.current);
      return;
    }
    if (!currentId) return;
    const next = selectSidebarConversation(splitStateRef.current, project.id, currentId);
    if (next !== splitStateRef.current) {
      splitStateRef.current = next;
      setSplitState(next);
    }
  }, [project.id, currentId, focus, creating, syncRouteToFocused]);

  const ensureProjectReady = useCallback(
    async (projectId: string): Promise<boolean> => {
      const target = projects.find((item) => item.id === projectId);
      if (!target || target.open || !ensureProjectOpen) return true;
      return ensureProjectOpen(target);
    },
    [projects, ensureProjectOpen],
  );

  const refocus = useRef<string | null>(null);
  const closeList = useEventCallback((target = currentId) => {
    setListOpen(false);
    refocus.current = target ?? null;
  });

  const handleSelectSidebarConversation = useCallback(
    (targetProject: Project, conversationId: string) => {
      void (async () => {
        if (!(await ensureProjectReady(targetProject.id))) return;
        applySplitState((prev) => selectSidebarConversation(prev, targetProject.id, conversationId), true);
        if (listOpen) closeList(conversationId);
      })();
    },
    [ensureProjectReady, applySplitState, listOpen, closeList],
  );

  const handleOpenInSplit = useCallback(
    (targetProject: Project, conversationId: string) => {
      if (maxSplitPanes <= 1) {
        toast(tr('当前窗口空间不足，请拉宽窗口后再开启分屏', 'Window is too narrow for split panes'), 'bad');
        handleSelectSidebarConversation(targetProject, conversationId);
        return;
      }
      void (async () => {
        if (!(await ensureProjectReady(targetProject.id))) return;
        applySplitState((prev) => openInSplitPane(prev, targetProject.id, conversationId, maxSplitPanes), true);
        if (listOpen) closeList(conversationId);
      })();
    },
    [maxSplitPanes, handleSelectSidebarConversation, ensureProjectReady, applySplitState, listOpen, closeList],
  );

  const handleDropConversation = useCallback(
    (target: SplitDropTarget, projectId: string, conversationId: string) => {
      void (async () => {
        if (!(await ensureProjectReady(projectId))) return;
        applySplitState(
          (prev) => insertConversationAtDrop(prev, target, projectId, conversationId, maxSplitPanes),
          true,
        );
      })();
    },
    [ensureProjectReady, applySplitState, maxSplitPanes],
  );

  const handleDragStartConversation = useCallback(
    (event: ReactDragEvent<HTMLElement>, targetProject: Project, conversationId: string, title?: string) => {
      setActiveSplitDrag({ kind: 'conversation', projectId: targetProject.id, conversationId, title });
      event.dataTransfer.clearData();
      event.dataTransfer.effectAllowed = 'copyMove';
      event.dataTransfer.setData(
        SPLIT_CONVERSATION_DRAG_MIME,
        JSON.stringify({ projectId: targetProject.id, conversationId, title }),
      );
    },
    [],
  );

  const splitBadges = useMemo(() => {
    const map = new Map<string, { index: number; focused: boolean }>();
    if (splitState.panes.length < 2) return map;
    splitState.panes.forEach((pane, idx) => {
      map.set(pane.projectId + ':' + pane.conversationId, {
        index: idx + 1,
        focused: pane.id === splitState.focusedPaneId,
      });
    });
    return map;
  }, [splitState.panes, splitState.focusedPaneId]);

  const entriesByConversationId = useMemo(() => {
    const map = new Map<string, Conversation>();
    for (const entry of entries) map.set(entry.id, entry.value);
    return map;
  }, [entries]);
  useEffect(() => {
    // The automatically displayed conversation is also a real navigation target.
    if (creating || splitStateRef.current.panes.length > 1) return;
    if (!focus && currentId && !list.loading)
      location.replace(href({ project: project.id, view: 'sessions', item: currentId }));
  }, [focus, currentId, project.id, list.loading, creating]);
  const readInFlight = useRef(new Set<string>());
  useEffect(() => {
    for (const entry of entries)
      if (!entry.value.unread) readInFlight.current.delete(entry.id);
    if (!project.open || !currentId || !windowActive) return;
    const entry = entries.find((item) => item.id === currentId);
    if (!entry?.value.unread || readInFlight.current.has(entry.id)) return;
    readInFlight.current.add(entry.id);
    void client
      .call('conversations.mark_read', { conversation_id: entry.id })
      .then(() => {
        window.dispatchEvent(new Event('crossnode:unread-changed'));
        reload();
      })
      .catch(() => readInFlight.current.delete(entry.id));
  }, [project.open, currentId, windowActive, entries, reload]);
  const openConversationMenu = (
    targetProject: Project,
    entry: ConversationEntry | FolderConversationEntry,
    anchor: { x: number; y: number },
    origin: HTMLElement,
    toggle = false,
  ) => {
    setMenu((previous) =>
      toggle && previous?.entry.id === entry.id ? null : { project: targetProject, entry, anchor, origin },
    );
  };
  const openMenuAtButton = (
    targetProject: Project,
    entry: ConversationEntry | FolderConversationEntry,
    origin: HTMLButtonElement,
  ) => {
    const rect = origin.getBoundingClientRect();
    openConversationMenu(targetProject, entry, { x: rect.left, y: rect.bottom + 4 }, origin, true);
  };
  const rowMenu = (entry: ConversationEntry) => ({
    'aria-haspopup': 'menu' as const,
    'aria-expanded': menu?.entry.id === entry.id,
    'data-menu-open': menu?.entry.id === entry.id ? 'true' : undefined,
    onContextMenu: (event: ReactMouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();
      openConversationMenu(project, entry, { x: event.clientX, y: event.clientY }, event.currentTarget);
    },
    onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
      event.preventDefault();
      event.stopPropagation();
      const rect = event.currentTarget.getBoundingClientRect();
      openConversationMenu(project, entry, { x: rect.left + 18, y: rect.top + 32 }, event.currentTarget);
    },
  });
  const menuGroups: ContextMenuItem[][] = [];
  if (menu) {
    const menuProject = menu.project;
    const target = actionTarget(menu.entry);
    const copy = async (text: string, label: string) => {
      try {
        await navigator.clipboard.writeText(text);
        toast(label + tr('已复制', ' copied'), 'ok');
      } catch {
        toast(tr('复制失败，请重试', 'Copy failed. Try again.'), 'bad');
      }
    };
    const alreadyInSplit = Boolean(findPaneByConversation(splitState.panes, menuProject.id, menu.entry.id));
    menuGroups.push([
      {
        id: 'open-split',
        label: alreadyInSplit
          ? tr('聚焦到此分屏', 'Focus split pane')
          : tr('在分屏中打开', 'Open in split pane'),
        icon: <Icon name="split" size={16} />,
        onSelect: () => {
          handleOpenInSplit(menuProject, menu.entry.id);
        },
      },
      {
        id: 'rename',
        label: tr('重命名', 'Rename'),
        icon: <Icon name="rename" size={16} />,
        disabled: target.archived,
        onSelect: () => setManagement({ target, choice: 'rename' }),
      },
    ]);
    const sessionId = menu.entry.value.active_session_id ?? menu.entry.value.last_session_id;
    if (sessionId)
      menuGroups.push([
        {
          id: 'records',
          label: tr('查看执行记录', 'View execution records'),
          icon: <Icon name="records" size={16} />,
          onSelect: () => {
            if (menuProject.id === project.id) {
              go({ view: 'sessions', item: sessionId });
              return;
            }
            void (async () => {
              if (ensureProjectOpen && !(await ensureProjectOpen(menuProject))) return;
              go({ project: menuProject.id, view: 'sessions', item: sessionId });
            })();
          },
        },
      ]);
    menuGroups.push([
      {
        id: 'copy-title',
        label: tr('复制名称', 'Copy name'),
        icon: <Icon name="copy" size={16} />,
        onSelect: () => void copy(target.title, tr('会话名称', 'Conversation name')),
      },
      {
        id: 'copy-link',
        label: tr('复制会话链接', 'Copy conversation link'),
        icon: <Icon name="link" size={16} />,
        onSelect: () =>
          void copy(
            new URL(
              href({ project: menuProject.id, view: 'sessions', item: target.routeId }),
              location.origin + '/',
            ).href,
            tr('会话链接', 'Conversation link'),
          ),
      },
    ]);
    menuGroups.push([
      {
        id: 'archive',
        label: target.archived
          ? tr('取消归档', 'Unarchive conversation')
          : tr('归档会话', 'Archive conversation'),
        icon: <Icon name={target.archived ? 'undo' : 'archive'} size={16} />,
        onSelect: () => setManagement({ target, choice: 'archive' }),
      },
      {
        id: 'delete',
        label: tr('删除会话', 'Delete conversation'),
        icon: <Icon name="trash" size={16} />,
        danger: true,
        onSelect: () => setManagement({ target, choice: 'delete' }),
      },
    ]);
  }
  const replying =
    conversations.filter(
      (item) => (item.active_session_id && !item.response_completed_at) || conversationSwarmFlags(item).swarmWorking,
    ).length;
  const hasOlderAgents = !end && (older.length > 0 || (list.data?.length ?? 0) >= PAGE);
  // Picking a conversation remounts the chat pane (and its toggle), so focus returns only
  // once the pane for the target conversation is showing.
  useEffect(() => {
    if (!refocus.current || refocus.current !== currentId) return;
    const toggle = layout.current?.querySelector<HTMLElement>('.chat-list-toggle');
    if (!toggle) return;
    toggle.focus();
    refocus.current = null;
  });
  useEffect(() => {
    if (!listOpen) return;
    const options = layout.current?.querySelector('.chat-list');
    (
      options?.querySelector<HTMLElement>('[aria-selected="true"]') ??
      options?.querySelector<HTMLElement>('[role="treeitem"]')
    )?.focus();
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') closeList();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [listOpen, closeList]);
  const loadMore = () => {
    const epoch = pagingEpoch.current;
    void action.run('more', async () => {
      const last = pagedAgents.at(-1);
      if (!hasOlderAgents || !last) return;
      const page = await read('conversations.list', {
        project_id: project.id,
        limit: PAGE,
        before: last.id,
      });
      if (epoch !== pagingEpoch.current) return;
      setOlder((previous) => [...previous, ...page]);
      if (page.length < PAGE) setEnd(true);
    });
  };
  const listToggle = (
    <>
      <Button
        small
        variant="quiet"
        icon="records"
        className="chat-list-toggle"
        aria-expanded={listOpen}
        title={
          replying
            ? replying + tr(' 个会话正在回复', ' conversations responding')
            : tr('会话列表', 'Conversation list')
        }
        onClick={() => setListOpen(true)}
      >
        {tr('会话', 'Conversations')}
        {replying ? (
          <span className="chat-toggle-count" aria-label={replying + tr(' 个回复中', ' responding')}>
            {replying}
          </span>
        ) : null}
      </Button>
      <Button
        small
        variant="quiet"
        icon="plus"
        iconOnly
        className="chat-list-toggle"
        title={tr('新建会话', 'New conversation')}
        onClick={onNew}
      >
        {tr('新建会话', 'New conversation')}
      </Button>
    </>
  );
  const normalizedSearch = searchQuery.trim().toLowerCase();
  const filteredEntries = normalizedSearch
    ? entries.filter((entry) => {
        const item = entry.value;
        const profile = item.agent_profile ?? profiles?.find((p) => p.id === item.agent_profile_id);
        const haystack = [item.title, profile?.name, profile?.provider].filter(Boolean).join(' ').toLowerCase();
        return haystack.includes(normalizedSearch);
      })
    : entries;
  const shortcutHint = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform) ? '⌘K' : 'Ctrl K';
  const openListMenu = (event: ReactMouseEvent<HTMLElement>) => {
    if (event.defaultPrevented || event.shiftKey) return;
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (!target || !target.matches(SIDEBAR_BLANK)) return;
    event.preventDefault();
    const sorts: [ConversationSort, string][] = [
      ['updated', tr('最近更新', 'Last updated')],
      ['created', tr('创建时间', 'Created')],
      ['title', tr('名称', 'Name')],
    ];
    const open = folderProjects.filter((folder) => folders.expanded(folder.id));
    const collapse = open.length > 0;
    listMenu.open(menuAnchor(event, target), event.currentTarget, {
      label: tr('会话列表', 'Conversation list'),
      header: {
        title: tr('会话列表', 'Conversation list'),
        meta: tr('{0} 个项目', folderProjects.length === 1 ? '{0} project' : '{0} projects', { 0: folderProjects.length }),
      },
      groups: [
        [
          { id: 'new', label: tr('新建会话', 'New conversation'), icon: <Icon name="plus" size={16} />, onSelect: onNew },
          { id: 'open-project', label: tr('打开项目…', 'Open project…'), icon: <Icon name="folder" size={16} />,
            onSelect: () => { window.location.hash = href({ project: project.id, view: 'projects', item: 'new' }); } },
        ],
        [
          { id: 'sort', label: tr('排序方式', 'Sort by'), icon: <Icon name="sort" size={16} />,
            submenu: sorts.map(([value, label]) => ({ id: 'sort-' + value, label, radio: true,
              checked: folders.sort === value, onSelect: () => folders.setSort(value) })) },
          { id: 'fold', label: collapse ? tr('折叠所有项目', 'Collapse all projects') : tr('展开所有项目', 'Expand all projects'),
            icon: <Icon name="expand" size={16} />,
            onSelect: () => (collapse ? open : folderProjects).forEach((folder) => folders.toggle(folder.id)) },
        ],
        [
          { id: 'archived', label: tr('查看已归档的会话', 'View archived conversations'), icon: <Icon name="archive" size={16} />,
            onSelect: () => { window.location.hash = href({ project: project.id, view: 'system', item: 'archive' }); } },
        ],
      ],
      footer: tr('Shift + 右键：浏览器菜单', 'Shift + right-click: browser menu'),
    });
  };
  return (
    <div className="page chat-page">
      <h1 className="sr">{tr('会话', 'Conversations')}</h1>
      <div
        ref={layout}
        className="chat-layout"
        data-list-open={listOpen ? '1' : '0'}
        data-sidebar={wide ? 'rail' : 'inline'}
      >
        <SidebarPortal enabled={wide}>
        <aside className="chat-list" aria-label={tr('会话列表', 'Conversation list')} onContextMenu={openListMenu}>
          <div className="chat-list-top">
            <div className="chat-list-new">
              <Button small variant="quiet" icon="plus" onClick={onNew}>
                {tr('新建会话', 'New conversation')}
              </Button>
            </div>
            <div className="chat-list-search">
              <Icon name="search" size={14} />
              <input
                ref={searchInput}
                type="search"
                className="chat-list-search-input"
                value={searchQuery}
                placeholder={tr('搜索会话…', 'Search chats…')}
                aria-label={tr('搜索会话', 'Search conversations')}
                onChange={(event) => setSearchQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.stopPropagation();
                    if (searchQuery) setSearchQuery('');
                    else event.currentTarget.blur();
                  }
                }}
              />
              {normalizedSearch ? <span className="chat-list-count">{filteredEntries.length}</span> : null}
              {searchQuery ? (
                <button
                  type="button"
                  className="chat-list-search-clear"
                  aria-label={tr('清空搜索', 'Clear search')}
                  onClick={() => {
                    setSearchQuery('');
                    searchInput.current?.focus();
                  }}
                >
                  <Icon name="close" size={12} />
                </button>
              ) : (
                <kbd className="chat-list-search-kbd" aria-hidden="true">{shortcutHint}</kbd>
              )}
            </div>
            <a
              className="chat-list-open-project"
              href={href({ project: project.id, view: 'projects', item: 'new' })}
              title={tr('打开项目文件夹', 'Open project folder')}
            >
              <Icon name="folder" size={14} />
              <span>{tr('打开项目', 'Open project')}</span>
            </a>
          </div>
          <div className="chat-list-divider" role="separator" />
          <div
            ref={sidebarBody}
            className="chat-list-body chat-folders"
            onScroll={(event) => {
              sidebarMemory.scrollTop = event.currentTarget.scrollTop;
            }}
          >
            {folderProjects.map((folder) => folder.id !== project.id ? (
              <ProjectFolder
                key={folder.id}
                project={folder}
                current={false}
                expanded={folders.expanded(folder.id)}
                unread={unreadByProject?.[folder.id]}
                sort={folders.sort}
                onToggle={() => folders.toggle(folder.id)}
                onSort={folders.setSort}
                onNew={() => void newIn(folder)}
                onProjectAction={onProjectAction}
                actionsBusy={projectActionsBusy}
              >
                <FolderConversations
                  project={folder}
                  profiles={profiles}
                  sort={folders.sort}
                  search={normalizedSearch}
                  showAll={folders.showingAll(folder.id)}
                  onToggleShowAll={(next) => folders.setShowingAll(folder.id, next)}
                  menuOpenId={menu?.entry.id ?? null}
                  onOpenMenu={(targetProject, entry, anchor, origin) =>
                    openConversationMenu(
                      targetProject,
                      entry,
                      anchor,
                      origin,
                      origin.classList.contains('chat-row-more'),
                    )
                  }
                  visibilityChanges={visibilityChanges}
                  refreshTick={managementTick}
                  splitBadges={splitBadges}
                  onSelectConversation={handleSelectSidebarConversation}
                  onOpenInSplit={handleOpenInSplit}
                  onDragStartConversation={(event, targetProject, entry) =>
                    handleDragStartConversation(
                      event,
                      targetProject,
                      entry.id,
                      entry.value.title || tr('新会话', 'New conversation'),
                    )
                  }
                  onDragEndConversation={clearActiveSplitDrag}
                />
              </ProjectFolder>
            ) : (
            <ProjectFolder
              key={folder.id}
              project={folder}
              current
              expanded={folders.expanded(folder.id)}
              unread={unreadByProject?.[folder.id]}
              sort={folders.sort}
              onToggle={() => folders.toggle(folder.id)}
              onSort={folders.setSort}
              onNew={() => void newIn(folder)}
              onProjectAction={onProjectAction}
              actionsBusy={projectActionsBusy}
            >
            <ErrorNote error={list.error} onRetry={reload} />
            {!entries.length && list.loading ? (
              <Loading label={tr('读取会话', 'Loading conversation')} />
            ) : !entries.length ? (
              <p className="chat-list-none">{tr('还没有会话', 'No conversations yet')}</p>
            ) : !filteredEntries.length ? (
              <p className="chat-list-none">{tr('没有匹配的会话', 'No matching conversations')}</p>
            ) : (
              <ConversationTree
                entries={filteredEntries}
                selectedId={currentId}
                sort={folders.sort}
                limit={normalizedSearch ? undefined : FOLDER_CONVERSATION_LIMIT}
                expanded={folders.showingAll(folder.id)}
                onToggleExpand={(next) => folders.setShowingAll(folder.id, next)}
                hasMoreRemote={hasOlderAgents}
                menuOpenId={menu?.entry.id ?? null}
                onOpenMenu={(entry, origin) => openMenuAtButton(project, entry, origin)}
                onOpenInSplit={(entry) => handleOpenInSplit(project, entry.id)}
                isPriority={(entry) => {
                  const item = entry.value;
                  const { swarmWorking, swarmAttention } = conversationSwarmFlags(item);
                  return (
                    (!!item.active_session_id && !item.response_completed_at) ||
                    swarmWorking ||
                    swarmAttention ||
                    item.attention === 'input'
                  );
                }}
              >
                {(entry) => {
                  const item = entry.value;
                  const profile =
                    item.agent_profile ??
                    profiles?.find((entry) => entry.id === item.agent_profile_id);
                  const active = !!item.active_session_id;
                  const { swarmWorking, swarmAttention } = conversationSwarmFlags(item);
                  const forkTitle = conversationForkTitle(item.title || tr('新会话', 'New conversation'));
                  const working = (active && !item.response_completed_at) || swarmWorking;
                  const finishing = active && !!item.response_completed_at && !!item.cleanup_pending;
                  const splitBadge = splitBadges.get(project.id + ':' + item.id);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="option"
                      className="li"
                      draggable
                      data-split-open={splitBadge ? '1' : undefined}
                      {...rowMenu(entry)}
                      aria-selected={currentId === item.id}
                      onDragStart={(event) =>
                        handleDragStartConversation(
                          event,
                          project,
                          item.id,
                          item.title || tr('新会话', 'New conversation'),
                        )
                      }
                      onDragEnd={clearActiveSplitDrag}
                      onClick={() => {
                        handleSelectSidebarConversation(project, item.id);
                      }}
                    >
                      <span className="top">
                        <Avatar
                          seedId={item.agent_profile_id}
                          provider={profile?.provider}
                          state={working ? 'working' : 'standby'}
                          size={35}
                          label={profile?.name ?? item.agent_profile_id}
                        />
                        <ProviderMark provider={profile?.provider} size={14} />
                        {forkTitle.suffix ? <b className="grow chat-fork-title" title={item.title}>
                          <span className="chat-fork-name">{forkTitle.title}</span>
                          <span className="chat-fork-number">{forkTitle.suffix}</span>
                        </b> : <ScrollingTitle text={item.title || tr('新会话', 'New conversation')}>{forkTitle.title}</ScrollingTitle>}
                        {splitBadge ? (
                          <span
                            className="chat-split-badge"
                            data-focused={splitBadge.focused ? '1' : '0'}
                            title={tr('分屏 {0}', 'Pane {0}', { 0: splitBadge.index })}
                          >
                            {splitBadge.index}
                          </span>
                        ) : null}
                        <UsageLimitAwareStatus
                          conversation={item}
                          suppress={working || finishing || item.attention === 'input'}
                          fallback={
                            item.attention === 'input'
                              ? 'attention'
                              : item.attention === 'failed'
                                ? 'failed'
                                : working
                                  ? 'working'
                                  : swarmAttention
                                    ? 'attention'
                                    : finishing
                                      ? 'finishing'
                                      : item.unread
                                        ? 'unread'
                                        : 'idle'
                          }
                        />
                      </span>
                      <span className="sub">
                        {profile?.name ?? item.agent_profile_id}
                        {item.checkout_id && item.checkout_id !== 'primary' ? (
                          <span title={item.checkout_id}> · {tr('工作树', 'Worktree')}</span>
                        ) : null}{' '}
                        ·{' '}
                        {item.turn_count
                          ? item.turn_count + tr(' 轮', ' turns')
                          : tr('尚未发送', 'Not sent yet')}{' '}
                        ·{' '}
                        <UsageLimitSidebarHint
                          conversation={item}
                          suppress={working || finishing}
                          fallback={ago(item.updated_at)}
                        />
                      </span>
                    </button>
                  );
                }}
              </ConversationTree>
            )}
            <ErrorNote error={action.error} onRetry={loadMore} />
            {hasOlderAgents &&
            (normalizedSearch || folders.showingAll(folder.id) || filteredEntries.length <= FOLDER_CONVERSATION_LIMIT) ? (
              <Button small variant="quiet" busy={action.busy === 'more'} onClick={loadMore}>
                {tr('更早的会话', 'Earlier conversations')}
              </Button>
            ) : null}
            </ProjectFolder>
            ))}
          </div>
        </aside>
        </SidebarPortal>
        <div className="chat-scrim" aria-hidden="true" onClick={() => closeList()} />
        {splitState.panes.length > 0 || currentId ? (
          <SplitWorkspace
            state={
              splitState.panes.length > 0
                ? splitState
                : currentId
                  ? ensurePrimaryPane(splitState, project.id, currentId)
                  : splitState
            }
            activeProject={project}
            previewId={projectRestore?.projectId === project.id ? projectRestore.previewId : null}
            projects={projects}
            profiles={profiles}
            entriesByConversationId={entriesByConversationId}
            listToggle={listToggle}
            managementTick={managementTick}
            onChanged={reload}
            onNew={onNew}
            onEnsureProjectOpen={ensureProjectOpen}
            onFocusPane={(paneId) => applySplitState((prev) => focusPane(prev, paneId), true)}
            onClosePane={(paneId) => applySplitState((prev) => closePane(prev, paneId), true)}
            onToggleMaximizePane={(paneId) => applySplitState((prev) => toggleMaximizePane(prev, paneId), false)}
            onTogglePinDock={(paneId) => applySplitState((prev) => togglePinDock(prev, paneId), false)}
            onSetRatios={(patch: Partial<SplitRatios>) => applySplitState((prev) => setSplitRatios(prev, patch), false)}
            onDropConversation={handleDropConversation}
            onSwapPanes={(sourceId, targetId) => applySplitState((prev) => swapPanes(prev, sourceId, targetId), true)}
            onReplacePaneConversation={(paneId, projectId, conversationId) =>
              applySplitState((prev) => replacePaneConversation(prev, paneId, projectId, conversationId), true)
            }
            onMaxPanesChange={setMaxSplitPanes}
          />
        ) : (
          <section className="panel chat-pane chat-pane-empty">
            <div className="panel-head">{listToggle}</div>
            {list.data ? (
              <Empty
                title={tr('开始一段新对话', 'Start a new conversation')}
                seedId={project.id}
                action={
                  <Button variant="primary" icon="plus" onClick={onNew}>
                    {tr('新建会话', 'New conversation')}
                  </Button>
                }
              />
            ) : null}
            <div className="chat-empty-bg-bar">
              <BackgroundTasksIndicator projectId={project.id} />
            </div>
          </section>
        )}
      </div>
      {menu ? (
        <ContextMenu
          anchor={menu.anchor}
          label={tr('会话操作', 'Conversation actions')}
          header={{ title: tr('会话', 'Conversation'), preview: actionTarget(menu.entry).title || undefined }}
          groups={menuGroups}
          returnFocus={menu.origin}
          onClose={() => setMenu(null)}
        />
      ) : null}
      {listMenu.element}
      {management ? (
        <ConversationActionDialog
          target={management.target}
          choice={management.choice}
          onClose={() => setManagement(null)}
          onChanged={lifecycleChanged}
        />
      ) : null}
    </div>
  );
}
