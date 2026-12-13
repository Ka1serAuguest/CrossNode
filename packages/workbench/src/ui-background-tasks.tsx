import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { createPortal } from 'react-dom';
import type {
  BackgroundTaskAction,
  BackgroundTaskCategory,
  BackgroundTaskItem,
} from '../../client/src/index.ts';
import { client, read, toApiError } from './lib-api.ts';
import { t as tr, useLocale } from './lib-i18n.ts';
import {
  createStore,
  requestDockToolOpen,
  toast,
  useBackgroundActivityTick,
  useStore,
} from './lib-store.ts';
import { useOptionalApp } from './view-shell.tsx';
import {
  categoryGlyphKind,
  formatBackgroundTasksCategorySummary,
  formatBackgroundTasksPillLabel,
  formatTaskStatusBadge,
  formatTaskTimingLabel,
  summarizeBackgroundTasks,
  type BackgroundTasksSummary,
  type CategoryGlyphType,
} from './lib-background-tasks.ts';
import './styles-background-tasks.css';

export {
  categoryGlyphKind,
  formatBackgroundTasksCategorySummary,
  formatBackgroundTasksPillLabel,
  formatTaskStatusBadge,
  formatTaskTimingLabel,
  summarizeBackgroundTasks,
  type BackgroundTasksSummary,
  type CategoryGlyphType,
};

function CategoryGlyph({ kind }: { kind: BackgroundTaskCategory }) {
  const glyph = categoryGlyphKind(kind);
  return (
    <span className="bg-tasks-glyph" data-category={kind} aria-hidden="true">
      {glyph === 'terminal' ? (
        '>_'
      ) : glyph === 'spark' ? (
        '✦'
      ) : glyph === 'diamond' ? (
        '◈'
      ) : glyph === 'transfer' ? (
        '⇄'
      ) : glyph === 'clock' ? (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="8" cy="8.5" r="5.75" />
          <path d="M8 5.5v3.2l2.1 1.3" />
          <path d="M6.2 1.5h3.6" />
        </svg>
      ) : (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="8" cy="8" r="6" />
          <path d="M2.2 8h11.6" />
          <path d="M8 2c1.7 1.7 2.6 3.7 2.6 6S9.7 12.3 8 14c-1.7-1.7-2.6-3.7-2.6-6S6.3 3.7 8 2Z" />
        </svg>
      )}
    </span>
  );
}

interface SharedTasksState {
  tasks: BackgroundTaskItem[];
  loaded: boolean;
}

const backgroundTasksStore = createStore<SharedTasksState>({
  tasks: [],
  loaded: false,
});

let inFlightFetch: Promise<void> | null = null;
let lastFetchCompletedAt = 0;

/** Test / visual-verification helper to seed tasks deterministically without waiting for a round-trip. */
export function seedBackgroundTasksSnapshot(tasks: BackgroundTaskItem[]): void {
  backgroundTasksStore.set({ tasks: [...tasks], loaded: true });
}

async function fetchBackgroundTasksNow(): Promise<void> {
  if (inFlightFetch) return inFlightFetch;
  const run = (async () => {
    try {
      const result = await read('background_tasks.list', {});
      backgroundTasksStore.set({
        tasks: result.tasks,
        loaded: true,
      });
    } catch {
      /* Transient read failure preserves the last known snapshot quietly. */
    } finally {
      lastFetchCompletedAt = Date.now();
      inFlightFetch = null;
    }
  })();
  inFlightFetch = run;
  return run;
}

export interface BackgroundTasksIndicatorProps {
  /** Optional project context fallback when navigating to project-relative views. */
  projectId?: string | null;
  /** Optional custom navigation handler (used by standalone visual harnesses & unit tests). */
  onNavigateTask?: (task: BackgroundTaskItem) => void;
  /** Open the popover immediately on mount (used by visual capture harnesses). */
  defaultOpen?: boolean;
}

export function BackgroundTasksIndicator({
  projectId,
  onNavigateTask,
  defaultOpen = false,
}: BackgroundTasksIndicatorProps = {}) {
  useLocale();
  const app = useOptionalApp();
  const state = useStore(backgroundTasksStore);
  const activityTick = useBackgroundActivityTick();
  const [open, setOpen] = useState(defaultOpen);
  const [busyActions, setBusyActions] = useState<Readonly<Record<string, BackgroundTaskAction>>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [coords, setCoords] = useState<CSSProperties | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const popoverId = useId();

  // Initial snapshot fetch on mount (coalesced across multiple mounts).
  useEffect(() => {
    if (!state.loaded || Date.now() - lastFetchCompletedAt > 1500) {
      void fetchBackgroundTasksNow();
    }
  }, [state.loaded]);

  // Debounced (~400ms) refresh whenever SSE backend events arrive.
  useEffect(() => {
    if (activityTick === 0) return;
    const timer = window.setTimeout(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void fetchBackgroundTasksNow();
    }, 400);
    return () => window.clearTimeout(timer);
  }, [activityTick]);

  // Gentle 10s background sync ONLY while tasks are non-empty and the window is visible.
  const hasTasks = state.tasks.length > 0;
  useEffect(() => {
    if (!hasTasks) return;
    const interval = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void fetchBackgroundTasksNow();
    }, 10_000);
    return () => window.clearInterval(interval);
  }, [hasTasks]);

  // Lightweight 1s client-side clock tick ONLY while the popover is open.
  useEffect(() => {
    if (!open) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [open]);

  // Close automatically if all tasks finish while open.
  useEffect(() => {
    if (open && state.loaded && state.tasks.length === 0) {
      setOpen(false);
    }
  }, [open, state.loaded, state.tasks.length]);

  const updatePopoverPosition = useCallback(() => {
    const btn = triggerRef.current;
    if (!btn || typeof window === 'undefined') return;
    const rect = btn.getBoundingClientRect();
    const width = Math.min(368, window.innerWidth - 16);
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const bottom = Math.max(8, window.innerHeight - rect.top + 8);
    setCoords({
      left,
      bottom,
      width,
    });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePopoverPosition();
    const onResizeOrScroll = () => updatePopoverPosition();
    window.addEventListener('resize', onResizeOrScroll);
    window.addEventListener('scroll', onResizeOrScroll, true);
    return () => {
      window.removeEventListener('resize', onResizeOrScroll);
      window.removeEventListener('scroll', onResizeOrScroll, true);
    };
  }, [open, updatePopoverPosition, state.tasks.length]);

  // Click-outside & Escape dismissal.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  const navigateToTask = useCallback(
    (task: BackgroundTaskItem) => {
      if (onNavigateTask) {
        onNavigateTask(task);
        setOpen(false);
        return;
      }
      const nav = task.navigation;
      if (!nav || !app) {
        setOpen(false);
        return;
      }
      const targetProjectId = nav.project_id ?? projectId ?? app.project?.id ?? null;
      const runNavigation = () => {
        switch (nav.kind) {
          case 'services':
            app.go({ project: targetProjectId, view: 'lab', item: null });
            break;
          case 'agents':
            app.go({ view: 'agents', item: null });
            break;
          case 'nodes':
            app.go({ view: 'nodes', item: null });
            break;
          case 'extensions':
            app.go({ project: targetProjectId, view: 'extensions', item: null });
            break;
          case 'team_conversation':
            if (targetProjectId && nav.team_conversation_id) {
              app.go({
                project: targetProjectId,
                view: 'sessions',
                item: 'teamchat-' + nav.team_conversation_id,
              });
              if (nav.subagent_id) {
                requestDockToolOpen({
                  projectId: targetProjectId,
                  targetKind: 'team_conversation',
                  targetId: nav.team_conversation_id,
                  tool: 'overview',
                });
              }
            }
            break;
          case 'swarm':
            if (targetProjectId && nav.conversation_id) {
              app.go({ project: targetProjectId, view: 'sessions', item: nav.conversation_id });
              requestDockToolOpen({
                projectId: targetProjectId,
                targetKind: 'conversation',
                targetId: nav.conversation_id,
                tool: 'swarm',
                memberName: nav.member_name ?? null,
              });
            }
            break;
          case 'browser':
            if (targetProjectId && (nav.conversation_id || nav.team_conversation_id)) {
              const isTeam = Boolean(!nav.conversation_id && nav.team_conversation_id);
              const tId = nav.conversation_id ?? nav.team_conversation_id!;
              app.go({
                project: targetProjectId,
                view: 'sessions',
                item: isTeam ? 'teamchat-' + tId : tId,
              });
              requestDockToolOpen({
                projectId: targetProjectId,
                targetKind: isTeam ? 'team_conversation' : 'conversation',
                targetId: tId,
                tool: 'browser',
                browserId: nav.browser_id ?? null,
              });
            } else {
              app.go({ project: targetProjectId, view: 'lab', item: null });
            }
            break;
          case 'terminal':
            if (targetProjectId && (nav.conversation_id || nav.team_conversation_id)) {
              const isTeam = Boolean(!nav.conversation_id && nav.team_conversation_id);
              const tId = nav.conversation_id ?? nav.team_conversation_id!;
              app.go({
                project: targetProjectId,
                view: 'sessions',
                item: isTeam ? 'teamchat-' + tId : tId,
              });
              requestDockToolOpen({
                projectId: targetProjectId,
                targetKind: isTeam ? 'team_conversation' : 'conversation',
                targetId: tId,
                tool: 'terminal',
                terminalId: nav.terminal_id ?? null,
              });
            }
            break;
          case 'conversation':
          default:
            if (targetProjectId && nav.conversation_id) {
              app.go({ project: targetProjectId, view: 'sessions', item: nav.conversation_id });
              if (nav.subagent_id) {
                requestDockToolOpen({
                  projectId: targetProjectId,
                  targetKind: 'conversation',
                  targetId: nav.conversation_id,
                  tool: 'overview',
                });
              }
            }
            break;
        }
      };

      const targetProject = targetProjectId
        ? app.projects.find((p) => p.id === targetProjectId)
        : null;
      if (targetProject && !targetProject.open && app.ensureProjectOpen) {
        void app.ensureProjectOpen(targetProject).then((opened) => {
          if (opened) runNavigation();
        });
      } else {
        runNavigation();
      }
      setOpen(false);
    },
    [app, onNavigateTask, projectId],
  );

  const performAction = useCallback(
    async (task: BackgroundTaskItem, action: BackgroundTaskAction) => {
      setBusyActions((prev) => ({ ...prev, [task.id]: action }));
      try {
        await client.call('background_tasks.stop', {
          task_id: task.id,
          action,
          ...(task.project_id ? { project_id: task.project_id } : {}),
        });
        // Optimistic immediate UI update followed by authoritative snapshot refresh.
        backgroundTasksStore.update((current) => {
          if (action === 'pause') {
            return {
              ...current,
              tasks: current.tasks.map((item) =>
                item.id === task.id ? { ...item, status: 'paused' } : item,
              ),
            };
          }
          if (action === 'resume') {
            return {
              ...current,
              tasks: current.tasks.map((item) =>
                item.id === task.id ? { ...item, status: 'scheduled' } : item,
              ),
            };
          }
          return {
            ...current,
            tasks: current.tasks.filter((item) => item.id !== task.id),
          };
        });
        void fetchBackgroundTasksNow();
      } catch (error) {
        const failure = toApiError(error);
        toast(failure.message || tr('操作后台任务失败', 'Could not update background task'), 'bad');
        void fetchBackgroundTasksNow();
      } finally {
        setBusyActions((prev) => {
          if (!prev[task.id]) return prev;
          const next = { ...prev };
          delete next[task.id];
          return next;
        });
      }
    },
    [],
  );

  const tasks = state.tasks;
  const summary = useMemo(() => summarizeBackgroundTasks(tasks), [tasks]);

  // ZERO tasks -> 100% hidden (renders null, 0px footprint).
  if (tasks.length === 0) return null;

  const pillLabel = formatBackgroundTasksPillLabel(tasks);
  const shortCount = summary.liveCount > 0 ? summary.liveCount : summary.total;
  const dotTone =
    summary.activelyRunningCount > 0
      ? 'running'
      : summary.waitingCount > 0
        ? 'waiting'
        : 'scheduled';
  const categorySummary = formatBackgroundTasksCategorySummary(tasks);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="bg-tasks-pill"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        title={pillLabel}
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) {
            setNowMs(Date.now());
            void fetchBackgroundTasksNow();
          }
        }}
      >
        <span
          className="bg-tasks-dot"
          data-tone={dotTone}
          data-pulsing={summary.activelyRunningCount > 0 ? 'true' : undefined}
          aria-hidden="true"
        />
        <span className="bg-tasks-pill-full">{pillLabel}</span>
        <span className="bg-tasks-pill-short">{shortCount}</span>
      </button>

      {open && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={popoverRef}
              id={popoverId}
              role="dialog"
              aria-label={tr('后台任务', 'Background tasks')}
              className="bg-tasks-popover"
              style={
                coords ?? {
                  left: 12,
                  bottom: 44,
                  visibility: 'hidden',
                }
              }
            >
              <div className="bg-tasks-head">
                <span className="bg-tasks-heading">{tr('后台任务', 'Background tasks')}</span>
                <div className="bg-tasks-head-end">
                  {categorySummary ? (
                    <span className="bg-tasks-summary">{categorySummary}</span>
                  ) : null}
                  <button
                    type="button"
                    className="bg-tasks-close"
                    aria-label={tr('关闭后台任务面板', 'Close background tasks')}
                    title={tr('关闭（Esc）', 'Close (Esc)')}
                    onClick={() => setOpen(false)}
                  >
                    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                      <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" />
                    </svg>
                  </button>
                </div>
              </div>

              <div className="bg-tasks-list" role="list">
                {tasks.map((task) => {
                  const busyAction = busyActions[task.id];
                  const statusBadge = formatTaskStatusBadge(task.status);
                  const timingLabel = formatTaskTimingLabel(task, nowMs);
                  const navigable = Boolean(onNavigateTask || task.navigation);
                  const isPaused = task.status === 'paused';

                  return (
                    <div
                      key={task.id}
                      role="listitem"
                      className="bg-tasks-row"
                      data-kind={task.kind}
                      data-status={task.status}
                    >
                      <button
                        type="button"
                        className="bg-tasks-row-jump"
                        data-navigable={navigable ? 'true' : 'false'}
                        title={
                          task.subtitle
                            ? `${task.title}\n${task.subtitle}`
                            : task.title
                        }
                        onClick={() => {
                          if (navigable) navigateToTask(task);
                        }}
                      >
                        <CategoryGlyph kind={task.kind} />
                        <span className="bg-tasks-main">
                          <span className="bg-tasks-title">{task.title}</span>
                          {task.subtitle ? (
                            <span className="bg-tasks-sub">{task.subtitle}</span>
                          ) : null}
                        </span>
                      </button>

                      <div className="bg-tasks-end">
                        {statusBadge ? (
                          <span className="bg-tasks-status" data-status={task.status}>
                            {statusBadge}
                          </span>
                        ) : null}
                        {timingLabel ? (
                          <span className="bg-tasks-time">{timingLabel}</span>
                        ) : null}
                        {(task.can_pause || task.can_stop) ? (
                          <span
                            className="bg-tasks-actions"
                            data-busy={busyAction ? 'true' : undefined}
                          >
                            {task.can_pause ? (
                              <button
                                type="button"
                                className="bg-tasks-action-btn"
                                disabled={Boolean(busyAction)}
                                aria-label={
                                  isPaused
                                    ? tr('继续定时任务', 'Resume schedule')
                                    : tr('暂停定时任务', 'Pause schedule')
                                }
                                title={
                                  isPaused
                                    ? tr('继续', 'Resume')
                                    : tr('暂停', 'Pause')
                                }
                                onClick={(event) => {
                                  event.stopPropagation();
                                  void performAction(task, isPaused ? 'resume' : 'pause');
                                }}
                              >
                                {busyAction === 'pause' || busyAction === 'resume' ? (
                                  <span className="bg-tasks-spinner" aria-hidden="true" />
                                ) : isPaused ? (
                                  <svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor">
                                    <path d="M3.2 2.1l6.4 3.9-6.4 3.9V2.1z" />
                                  </svg>
                                ) : (
                                  <svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor">
                                    <rect x="2.6" y="2.2" width="2.3" height="7.6" rx="0.6" />
                                    <rect x="7.1" y="2.2" width="2.3" height="7.6" rx="0.6" />
                                  </svg>
                                )}
                              </button>
                            ) : null}

                            {task.can_stop ? (
                              <button
                                type="button"
                                className="bg-tasks-action-btn"
                                data-danger="true"
                                disabled={Boolean(busyAction)}
                                aria-label={
                                  task.kind === 'schedule'
                                    ? tr('取消定时任务', 'Cancel schedule')
                                    : task.kind === 'browser'
                                      ? tr('关闭浏览器页面', 'Close browser tab')
                                      : tr('停止后台任务', 'Stop background task')
                                }
                                title={
                                  task.kind === 'schedule'
                                    ? tr('取消', 'Cancel')
                                    : task.kind === 'browser'
                                      ? tr('关闭', 'Close')
                                      : tr('停止', 'Stop')
                                }
                                onClick={(event) => {
                                  event.stopPropagation();
                                  void performAction(task, 'stop');
                                }}
                              >
                                {busyAction === 'stop' ? (
                                  <span className="bg-tasks-spinner" aria-hidden="true" />
                                ) : task.kind === 'schedule' || task.kind === 'browser' ? (
                                  <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                                    <path d="M2.8 2.8l6.4 6.4M9.2 2.8l-6.4 6.4" />
                                  </svg>
                                ) : (
                                  <svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor">
                                    <rect x="1.8" y="1.8" width="6.4" height="6.4" rx="1.3" />
                                  </svg>
                                )}
                              </button>
                            ) : null}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
