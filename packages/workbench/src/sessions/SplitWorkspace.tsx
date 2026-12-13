import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import type { StreamEvent } from '../../../client/src/index.ts';
import { client } from '../lib-api.ts';
import { useEventStream } from '../lib-hooks.ts';
import { useVisiblePoll } from '../lib-hooks2.ts';
import { t as tr, useLocale as useChatLocale } from '../lib-i18n.ts';
import {
  clampSplitRatio,
  getEffectiveDockPaneId,
  getMaxPanesForViewport,
  resolveSplitDropTarget,
  type SplitDropTarget,
  type SplitPane,
  type SplitPaneRect,
  type SplitRatios,
  type SplitWorkspaceState,
  type ThreePaneVariant,
} from '../lib-split-workspace.ts';
import { animatePaneCell, PANE_MOTION_ID, type PaneGeometry } from '../lib-split-motion.ts';
import type { Profile, Project } from '../lib-types.ts';
import { Icon } from '../ui-icons.tsx';
import { Loading } from '../ui-kit.tsx';
import { TaskBrowserWorkspace, type DockHostRect } from '../ui-task-browser.tsx';
import { useApp } from '../view-shell.tsx';
import { ConversationDetail } from './ConversationDetail.tsx';
import type { Conversation } from './session-helpers.tsx';

export const SPLIT_CONVERSATION_DRAG_MIME = 'application/x-crossnode-conversation';
export const SPLIT_PANE_DRAG_MIME = 'application/x-crossnode-split-pane';

export type ActiveSplitDrag =
  | { kind: 'conversation'; projectId: string; conversationId: string; title?: string }
  | { kind: 'pane'; paneId: string; projectId: string; conversationId: string };

let activeSplitDrag: ActiveSplitDrag | null = null;

export function setActiveSplitDrag(drag: ActiveSplitDrag | null): void {
  activeSplitDrag = drag;
}

export function getActiveSplitDrag(): ActiveSplitDrag | null {
  return activeSplitDrag;
}

export function clearActiveSplitDrag(): void {
  activeSplitDrag = null;
}

/** Keeps live project events flowing for open secondary projects pinned inside split panes. */
function ExtraProjectEventStream({ projectId }: { projectId: string }) {
  const { onProjectEvent, refreshProjectEvents } = useApp();
  const stream = useEventStream<StreamEvent>(
    'project:' + projectId,
    (after, signal, onOpen, options) => client.events(projectId, after, signal, onOpen, options),
    (event) => onProjectEvent(projectId, event),
    (reconnected) => { if (reconnected) refreshProjectEvents(projectId); },
    () => refreshProjectEvents(projectId, 'stream.reset'),
  );
  useVisiblePoll(() => {
    if (stream.status !== 'live') refreshProjectEvents(projectId);
  }, 5000);
  return null;
}

type SwapPreview = {
  kind: 'swap';
  sourcePaneId: string;
  targetPaneId: string;
  previewRect: { left: number; top: number; width: number; height: number };
};

type OverlayPreview =
  | { mode: 'drop'; key: string; target: SplitDropTarget; title?: string }
  | { mode: 'swap'; key: string; swap: SwapPreview };

function dropTargetLabel(target: SplitDropTarget, title?: string): string {
  const suffix = title ? ` · ${title}` : '';
  switch (target.kind) {
    case 'split-left':
      return tr('左侧分屏', 'Split left') + suffix;
    case 'split-right':
      return tr('右侧分屏', 'Split right') + suffix;
    case 'split-top':
      return tr('上方新增第 3 屏（上 1 下 2）', 'Add 3rd pane above (1 over 2)') + suffix;
    case 'split-bottom':
      return tr('下方新增第 3 屏（上 2 下 1）', 'Add 3rd pane below (2 over 1)') + suffix;
    case 'split-top-left':
      return tr('拆分顶部（左上）', 'Split top left') + suffix;
    case 'split-top-right':
      return tr('拆分顶部（右上）', 'Split top right') + suffix;
    case 'split-bottom-left':
      return tr('拆分底部（左下）', 'Split bottom left') + suffix;
    case 'split-bottom-right':
      return tr('拆分底部（右下）', 'Split bottom right') + suffix;
    case 'replace':
    default:
      return tr('替换此会话', 'Replace pane') + suffix;
  }
}

/** Trust only `dataTransfer.types` so a stale module drag ref can never hijack file drops. */
function splitDragKindFromTransfer(transfer: DataTransfer | null): 'conversation' | 'pane' | null {
  if (!transfer) return null;
  const types = Array.from(transfer.types ?? []);
  if (types.includes(SPLIT_PANE_DRAG_MIME)) return 'pane';
  if (types.includes(SPLIT_CONVERSATION_DRAG_MIME)) return 'conversation';
  return null;
}

/** Flat gap-aware card placement so panes never remount across 1/2/3(top-wide|bottom-wide)/4 layouts. */
function panePlacementStyle(
  index: number,
  count: number,
  threePaneVariant: ThreePaneVariant,
): CSSProperties {
  if (count <= 1) {
    return { left: '0%', top: '0%', width: '100%', height: '100%' };
  }
  const halfGap = 'calc(var(--split-gap) / 2)';
  if (count === 2) {
    return index === 0
      ? { left: '0%', top: '0%', width: `calc(var(--split-col) - ${halfGap})`, height: '100%' }
      : {
          left: `calc(var(--split-col) + ${halfGap})`,
          top: '0%',
          width: `calc(100% - var(--split-col) - ${halfGap})`,
          height: '100%',
        };
  }
  if (count === 3) {
    if (threePaneVariant === 'top-wide') {
      if (index === 0) {
        return { left: '0%', top: '0%', width: '100%', height: `calc(var(--split-row) - ${halfGap})` };
      }
      if (index === 1) {
        return {
          left: '0%',
          top: `calc(var(--split-row) + ${halfGap})`,
          width: `calc(var(--split-bottom-col) - ${halfGap})`,
          height: `calc(100% - var(--split-row) - ${halfGap})`,
        };
      }
      return {
        left: `calc(var(--split-bottom-col) + ${halfGap})`,
        top: `calc(var(--split-row) + ${halfGap})`,
        width: `calc(100% - var(--split-bottom-col) - ${halfGap})`,
        height: `calc(100% - var(--split-row) - ${halfGap})`,
      };
    }
    if (index === 0) {
      return {
        left: '0%',
        top: '0%',
        width: `calc(var(--split-col) - ${halfGap})`,
        height: `calc(var(--split-row) - ${halfGap})`,
      };
    }
    if (index === 1) {
      return {
        left: `calc(var(--split-col) + ${halfGap})`,
        top: '0%',
        width: `calc(100% - var(--split-col) - ${halfGap})`,
        height: `calc(var(--split-row) - ${halfGap})`,
      };
    }
    return {
      left: '0%',
      top: `calc(var(--split-row) + ${halfGap})`,
      width: '100%',
      height: `calc(100% - var(--split-row) - ${halfGap})`,
    };
  }
  if (index === 0) {
    return {
      left: '0%',
      top: '0%',
      width: `calc(var(--split-col) - ${halfGap})`,
      height: `calc(var(--split-row) - ${halfGap})`,
    };
  }
  if (index === 1) {
    return {
      left: `calc(var(--split-col) + ${halfGap})`,
      top: '0%',
      width: `calc(100% - var(--split-col) - ${halfGap})`,
      height: `calc(var(--split-row) - ${halfGap})`,
    };
  }
  if (index === 2) {
    return {
      left: '0%',
      top: `calc(var(--split-row) + ${halfGap})`,
      width: `calc(var(--split-bottom-col) - ${halfGap})`,
      height: `calc(100% - var(--split-row) - ${halfGap})`,
    };
  }
  return {
    left: `calc(var(--split-bottom-col) + ${halfGap})`,
    top: `calc(var(--split-row) + ${halfGap})`,
    width: `calc(100% - var(--split-bottom-col) - ${halfGap})`,
    height: `calc(100% - var(--split-row) - ${halfGap})`,
  };
}

export interface SplitWorkspaceProps {
  state: SplitWorkspaceState;
  activeProject: Project;
  previewId?: string | null;
  projects: readonly Project[];
  profiles: Profile[] | undefined;
  entriesByConversationId: ReadonlyMap<string, Conversation>;
  listToggle: ReactNode;
  managementTick: number;
  onChanged: () => void;
  onNew: () => void;
  onEnsureProjectOpen?: (project: Project) => Promise<boolean>;
  onFocusPane: (paneId: string) => void;
  onClosePane: (paneId: string) => void;
  onToggleMaximizePane: (paneId: string) => void;
  onTogglePinDock: (paneId: string) => void;
  onSetRatios: (patch: Partial<SplitRatios>) => void;
  onDropConversation: (
    target: SplitDropTarget,
    projectId: string,
    conversationId: string,
  ) => void;
  onSwapPanes: (sourcePaneId: string, targetPaneId: string) => void;
  onReplacePaneConversation: (
    paneId: string,
    projectId: string,
    conversationId: string,
  ) => void;
  onMaxPanesChange?: (maxPanes: 1 | 2 | 4) => void;
}

export function SplitWorkspace({
  state,
  activeProject,
  previewId,
  projects,
  profiles,
  entriesByConversationId,
  listToggle,
  managementTick,
  onChanged,
  onNew,
  onEnsureProjectOpen,
  onFocusPane,
  onClosePane,
  onToggleMaximizePane,
  onTogglePinDock,
  onSetRatios,
  onDropConversation,
  onSwapPanes,
  onReplacePaneConversation,
  onMaxPanesChange,
}: SplitWorkspaceProps) {
  useChatLocale();
  const shellRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const paneRefs = useRef(new Map<string, HTMLDivElement>());
  const [sharedCallHost, setSharedCallHost] = useState<HTMLDivElement | null>(null);
  const [sharedDockHost, setSharedDockHost] = useState<HTMLDivElement | null>(null);
  const [callHostWidth, setCallHostWidth] = useState(0);
  const [shellBounds, setShellBounds] = useState<{ top: number; bottom: number; width: number; right: number } | null>(null);
  const [maxPanes, setMaxPanes] = useState<1 | 2 | 4>(4);
  const lastReportedMaxRef = useRef<1 | 2 | 4>(4);
  const [dockWidthsByPane, setDockWidthsByPane] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [dockResizing, setDockResizing] = useState(false);
  const [overlay, setOverlay] = useState<OverlayPreview | null>(null);
  const [draggingAxis, setDraggingAxis] = useState<'col' | 'row' | 'bottomCol' | null>(null);
  const [kbdActive, setKbdActive] = useState(false);
  const openingProjectsRef = useRef(new Set<string>());
  const [knownCheckouts, setKnownCheckouts] = useState<ReadonlyMap<string, string | null>>(() => new Map());
  const [attentionByPane, setAttentionByPane] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const paneGeometryRef = useRef(new Map<string, PaneGeometry>());
  const skipPaneMotionRef = useRef(false);

  const { panes, focusedPaneId, pinnedDockPaneId, maximizedPaneId, threePaneVariant, ratios } = state;
  const isSplit = panes.length > 1;
  const dockTargetPaneId = getEffectiveDockPaneId(state);
  const dockTargetIndex = panes.findIndex((pane) => pane.id === dockTargetPaneId);
  const dockReservedWidth = isSplit && dockTargetPaneId ? (dockWidthsByPane.get(dockTargetPaneId) ?? 0) : 0;
  // The dock slides fully in/out when the reserved column opens or closes, and cross-fades
  // when it only changes owner. Derived in render so the attribute lands in the same commit
  // as the dock it styles (CSS @starting-style reads it on mount).
  const dockOpen = dockReservedWidth > 0;
  const lastDockRef = useRef<{ open: boolean; target: string | null; motion: 'slide' | 'swap' }>({
    open: dockOpen,
    target: dockTargetPaneId,
    motion: 'slide',
  });
  let dockMotion = lastDockRef.current.motion;
  if (lastDockRef.current.open !== dockOpen) dockMotion = 'slide';
  else if (dockOpen && lastDockRef.current.target !== dockTargetPaneId) dockMotion = 'swap';
  useLayoutEffect(() => {
    lastDockRef.current = { open: dockOpen, target: dockTargetPaneId, motion: dockMotion };
  });
  const effectiveMaximizedPaneId =
    maximizedPaneId ?? (isSplit && panes.length > maxPanes ? (focusedPaneId ?? panes[0]?.id ?? null) : null);

  const projectsById = useMemo(() => {
    const map = new Map<string, Project>();
    for (const item of projects) map.set(item.id, item);
    if (!map.has(activeProject.id)) map.set(activeProject.id, activeProject);
    return map;
  }, [projects, activeProject]);

  const distinctProjectCount = useMemo(() => {
    const ids = new Set<string>();
    for (const pane of panes) ids.add(pane.projectId);
    return ids.size;
  }, [panes]);

  const extraOpenProjectIds = useMemo(() => {
    const ids = new Set<string>();
    for (const pane of panes) {
      if (pane.projectId === activeProject.id) continue;
      const targetProject = projectsById.get(pane.projectId);
      if (targetProject?.open) ids.add(pane.projectId);
    }
    return [...ids];
  }, [panes, activeProject.id, projectsById]);

  const recordCheckout = useCallback((conversationId: string, checkoutId: string | null) => {
    setKnownCheckouts((prev) => {
      if (prev.get(conversationId) === checkoutId) return prev;
      const next = new Map(prev);
      next.set(conversationId, checkoutId);
      return next;
    });
  }, []);

  const recordAttention = useCallback((paneId: string, needsAttention: boolean) => {
    setAttentionByPane((prev) => {
      if (Boolean(prev.get(paneId)) === needsAttention) return prev;
      const next = new Map(prev);
      if (needsAttention) next.set(paneId, true);
      else next.delete(paneId);
      return next;
    });
  }, []);

  const recordDockWidth = useCallback((paneId: string, width: number) => {
    const normalized = width > 0 ? Math.round(width) : 0;
    setDockWidthsByPane((prev) => {
      if ((prev.get(paneId) ?? 0) === normalized) return prev;
      const next = new Map(prev);
      if (normalized > 0) next.set(paneId, normalized);
      else next.delete(paneId);
      return next;
    });
  }, []);

  useEffect(() => {
    if (!entriesByConversationId.size) return;
    setKnownCheckouts((prev) => {
      let next: Map<string, string | null> | null = null;
      for (const [id, conv] of entriesByConversationId) {
        const cid = conv.checkout_id && conv.checkout_id !== 'primary' ? conv.checkout_id : null;
        if (prev.get(id) !== cid) {
          if (!next) next = new Map(prev);
          next.set(id, cid);
        }
      }
      return next ?? prev;
    });
  }, [entriesByConversationId]);

  useEffect(() => {
    if (!onEnsureProjectOpen) return;
    for (const pane of panes) {
      const targetProject = projectsById.get(pane.projectId);
      if (!targetProject || targetProject.open) continue;
      if (previewId && targetProject.id === activeProject.id) continue;
      if (openingProjectsRef.current.has(targetProject.id)) continue;
      openingProjectsRef.current.add(targetProject.id);
      void onEnsureProjectOpen(targetProject).finally(() => {
        openingProjectsRef.current.delete(targetProject.id);
      });
    }
  }, [panes, projectsById, onEnsureProjectOpen, previewId, activeProject.id]);

  // Ctrl+1..4 focuses panes directly; holding Ctrl reveals crisp shortcut badges on pane headers.
  useEffect(() => {
    if (!isSplit) {
      setKbdActive(false);
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Control' && !event.altKey && !event.metaKey && !event.shiftKey) {
        setKbdActive(true);
        return;
      }
      if (event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && event.key >= '1' && event.key <= '4') {
        const idx = Number.parseInt(event.key, 10) - 1;
        const target = panes[idx];
        if (!target) return;
        event.preventDefault();
        onFocusPane(target.id);
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'Control') setKbdActive(false);
    };
    const onBlur = () => setKbdActive(false);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [isSplit, panes, onFocusPane]);

  useLayoutEffect(() => {
    const node = shellRef.current;
    if (!node) return;
    const measure = () => {
      const rect = node.getBoundingClientRect();
      const next = {
        top: Math.max(0, rect.top),
        bottom: Math.max(0, window.innerHeight - rect.bottom),
        width: rect.width,
        right: rect.right,
      };
      setShellBounds((prev) =>
        prev &&
        prev.top === next.top &&
        prev.bottom === next.bottom &&
        prev.width === next.width &&
        prev.right === next.right
          ? prev
          : next,
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, []);

  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const measureStage = () => {
      const rect = stage.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const nextMax = getMaxPanesForViewport(rect.width, rect.height, lastReportedMaxRef.current);
      setMaxPanes((prev) => (prev === nextMax ? prev : nextMax));
      if (lastReportedMaxRef.current !== nextMax) {
        lastReportedMaxRef.current = nextMax;
        onMaxPanesChange?.(nextMax);
      }
    };
    measureStage();
    const observer = new ResizeObserver(measureStage);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [onMaxPanesChange]);

  useLayoutEffect(() => {
    if (!sharedCallHost || !isSplit) {
      setCallHostWidth(0);
      return;
    }
    const measureHost = () => {
      const next = Math.round(sharedCallHost.getBoundingClientRect().width);
      setCallHostWidth((prev) => (prev === next ? prev : next));
    };
    measureHost();
    const observer = new ResizeObserver(measureHost);
    observer.observe(sharedCallHost);
    return () => observer.disconnect();
  }, [sharedCallHost, isSplit]);

  useEffect(() => {
    if (!isSplit) {
      setDockResizing(false);
    }
  }, [isSplit]);

  useEffect(() => {
    const clear = () => {
      setOverlay(null);
      clearActiveSplitDrag();
    };
    window.addEventListener('dragend', clear);
    window.addEventListener('blur', clear);
    return () => {
      window.removeEventListener('dragend', clear);
      window.removeEventListener('blur', clear);
    };
  }, []);

  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    stage.style.setProperty('--split-col', `${ratios.colRatio * 100}%`);
    stage.style.setProperty('--split-row', `${ratios.rowRatio * 100}%`);
    stage.style.setProperty('--split-bottom-col', `${ratios.bottomColRatio * 100}%`);
  }, [ratios.colRatio, ratios.rowRatio, ratios.bottomColRatio]);

  // Only an explicit maximize may relax the protected chat width. The automatic one depends on
  // the stage width, which depends on the dock width, which depends on this value: feeding it
  // back made the dock and the pane layout resize each other in turn.
  const dockHostRect = useMemo<DockHostRect | null>(() => {
    if (!isSplit || !shellBounds) return null;
    const minChatWidth = maximizedPaneId ? 372 : Math.min(Math.max(372, shellBounds.width - 360), 560);
    return {
      ...shellBounds,
      callReserve: callHostWidth,
      minChatWidth,
    };
  }, [isSplit, shellBounds, callHostWidth, maximizedPaneId]);

  // Pane cells jump to their new slots in one layout pass; the motion is replayed with
  // clip-path/transform so chat text never re-wraps frame by frame. Stage size changes (dock,
  // window) are not part of the signature: those settle in a single frame.
  const paneLayoutSignature = [
    panes.map((pane) => pane.id).join(','),
    threePaneVariant,
    effectiveMaximizedPaneId ?? '',
    ratios.colRatio,
    ratios.rowRatio,
    ratios.bottomColRatio,
  ].join('|');
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const stageRect = stage.getBoundingClientRect();
    if (stageRect.width <= 0 || stageRect.height <= 0) return;
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    const animate = isSplit && !reduceMotion && !skipPaneMotionRef.current;
    skipPaneMotionRef.current = false;
    const previous = paneGeometryRef.current;
    const next = new Map<string, PaneGeometry>();
    for (const pane of panes) {
      const el = paneRefs.current.get(pane.id);
      if (!el) continue;
      for (const running of el.getAnimations()) {
        if (running.id === PANE_MOTION_ID) running.cancel();
      }
      const rect = el.getBoundingClientRect();
      const geometry: PaneGeometry = {
        left: (rect.left - stageRect.left) / stageRect.width,
        top: (rect.top - stageRect.top) / stageRect.height,
        width: rect.width / stageRect.width,
        height: rect.height / stageRect.height,
        visible: el.dataset.hiddenByMaximize !== '1',
      };
      next.set(pane.id, geometry);
      const old = previous.get(pane.id);
      if (animate && old && geometry.visible && typeof el.animate === 'function') {
        animatePaneCell(el, old, geometry, stageRect);
      }
    }
    paneGeometryRef.current = next;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paneLayoutSignature, isSplit]);

  const computePaneRects = useCallback((): SplitPaneRect[] => {
    const list: SplitPaneRect[] = [];
    for (const pane of panes) {
      const el = paneRefs.current.get(pane.id);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      list.push({
        paneId: pane.id,
        rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      });
    }
    return list;
  }, [panes]);

  const resolvePreviewAtPoint = useCallback(
    (clientX: number, clientY: number, dragKind: 'conversation' | 'pane'): OverlayPreview | null => {
      const stage = stageRef.current;
      if (!stage) return null;
      const cRect = stage.getBoundingClientRect();
      if (cRect.width <= 0 || cRect.height <= 0) return null;
      const containerRect = {
        left: cRect.left,
        top: cRect.top,
        width: cRect.width,
        height: cRect.height,
      };
      const paneRects = computePaneRects();
      const drag = getActiveSplitDrag();

      if (dragKind === 'pane' && drag?.kind === 'pane') {
        const hit = paneRects.find(
          (entry) =>
            entry.paneId !== drag.paneId &&
            clientX >= entry.rect.left &&
            clientX <= entry.rect.left + entry.rect.width &&
            clientY >= entry.rect.top &&
            clientY <= entry.rect.top + entry.rect.height,
        );
        if (!hit) return null;
        return {
          mode: 'swap',
          key: `swap:${drag.paneId}:${hit.paneId}`,
          swap: {
            kind: 'swap',
            sourcePaneId: drag.paneId,
            targetPaneId: hit.paneId,
            previewRect: {
              left: (hit.rect.left - containerRect.left) / containerRect.width,
              top: (hit.rect.top - containerRect.top) / containerRect.height,
              width: hit.rect.width / containerRect.width,
              height: hit.rect.height / containerRect.height,
            },
          },
        };
      }

      if (effectiveMaximizedPaneId) {
        return {
          mode: 'drop',
          key: `replace:${effectiveMaximizedPaneId}`,
          target: {
            kind: 'replace',
            paneId: effectiveMaximizedPaneId,
            previewRect: { left: 0, top: 0, width: 1, height: 1 },
          },
          title: drag?.kind === 'conversation' ? drag.title : undefined,
        };
      }

      const target = resolveSplitDropTarget({
        panes,
        containerRect,
        paneRects,
        point: { x: clientX, y: clientY },
        maxPanes,
        threePaneVariant,
      });
      if (!target) return null;
      return {
        mode: 'drop',
        key: `drop:${target.kind}:${target.paneId ?? ''}`,
        target,
        title: drag?.kind === 'conversation' ? drag.title : undefined,
      };
    },
    [computePaneRects, effectiveMaximizedPaneId, panes, maxPanes, threePaneVariant],
  );

  const handleDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
    const dragKind = splitDragKindFromTransfer(event.dataTransfer);
    if (!dragKind) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = dragKind === 'pane' ? 'move' : 'copy';
    const next = resolvePreviewAtPoint(event.clientX, event.clientY, dragKind);
    setOverlay((prev) => {
      if (!next && !prev) return prev;
      if (next && prev && next.key === prev.key) return prev;
      return next;
    });
  };

  const handleDragLeave = (event: ReactDragEvent<HTMLDivElement>) => {
    const related = event.relatedTarget;
    if (related instanceof Node && event.currentTarget.contains(related)) return;
    setOverlay(null);
  };

  const handleDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    const dragKind = splitDragKindFromTransfer(event.dataTransfer);
    if (!dragKind) return;
    event.preventDefault();
    event.stopPropagation();

    const drag = getActiveSplitDrag();
    const resolved = resolvePreviewAtPoint(event.clientX, event.clientY, dragKind);
    setOverlay(null);
    clearActiveSplitDrag();

    if (dragKind === 'pane') {
      if (resolved?.mode === 'swap') {
        onSwapPanes(resolved.swap.sourcePaneId, resolved.swap.targetPaneId);
      }
      return;
    }

    let projectId = drag?.kind === 'conversation' ? drag.projectId : '';
    let conversationId = drag?.kind === 'conversation' ? drag.conversationId : '';
    if (!projectId || !conversationId) {
      try {
        const raw = event.dataTransfer.getData(SPLIT_CONVERSATION_DRAG_MIME);
        if (raw) {
          const parsed = JSON.parse(raw) as { projectId?: string; conversationId?: string };
          if (parsed.projectId && parsed.conversationId) {
            projectId = parsed.projectId;
            conversationId = parsed.conversationId;
          }
        }
      } catch {
        // Ignore malformed drag payload.
      }
    }
    if (!projectId || !conversationId) return;
    if (resolved?.mode === 'drop') {
      onDropConversation(resolved.target, projectId, conversationId);
    }
  };

  const startResize =
    (axis: 'col' | 'row' | 'bottomCol') => (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      const stage = stageRef.current;
      if (!stage) return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.setPointerCapture(event.pointerId);
      setDraggingAxis(axis);

      const cssVar =
        axis === 'row' ? '--split-row' : axis === 'col' ? '--split-col' : '--split-bottom-col';
      const fallback =
        axis === 'row'
          ? ratios.rowRatio
          : axis === 'col'
            ? ratios.colRatio
            : ratios.bottomColRatio;
      let latest = fallback;
      let rafId: number | null = null;

      const applyCss = () => {
        rafId = null;
        stage.style.setProperty(cssVar, `${latest * 100}%`);
      };

      const move = (moveEvent: PointerEvent) => {
        const rect = stage.getBoundingClientRect();
        if (axis === 'row') {
          if (rect.height <= 0) return;
          latest = clampSplitRatio((moveEvent.clientY - rect.top) / rect.height, fallback);
        } else {
          if (rect.width <= 0) return;
          latest = clampSplitRatio((moveEvent.clientX - rect.left) / rect.width, fallback);
        }
        if (rafId === null) rafId = requestAnimationFrame(applyCss);
      };

      const finish = () => {
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        stage.style.setProperty(cssVar, `${latest * 100}%`);
        // The cards already sit where the pointer left them; committing the ratio must not replay a move.
        skipPaneMotionRef.current = true;
        requestAnimationFrame(() => {
          skipPaneMotionRef.current = false;
        });
        setDraggingAxis(null);
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', finish);
        if (axis === 'row') onSetRatios({ rowRatio: latest });
        else if (axis === 'col') onSetRatios({ colRatio: latest });
        else onSetRatios({ bottomColRatio: latest });
      };

      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
    };

  const handleResizerKeyDown =
    (axis: 'col' | 'row' | 'bottomCol') => (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const current =
        axis === 'row'
          ? ratios.rowRatio
          : axis === 'col'
            ? ratios.colRatio
            : ratios.bottomColRatio;
      const decKey = axis === 'row' ? 'ArrowUp' : 'ArrowLeft';
      const incKey = axis === 'row' ? 'ArrowDown' : 'ArrowRight';
      let next: number | null = null;
      if (event.key === decKey) next = clampSplitRatio(current - 0.02, current);
      else if (event.key === incKey) next = clampSplitRatio(current + 0.02, current);
      else if (event.key === 'Home') next = clampSplitRatio(0.25, current);
      else if (event.key === 'End') next = clampSplitRatio(0.75, current);
      else if (event.key === 'Enter' || event.key === ' ') next = 0.5;
      if (next === null) return;
      event.preventDefault();
      if (axis === 'row') onSetRatios({ rowRatio: next });
      else if (axis === 'col') onSetRatios({ colRatio: next });
      else onSetRatios({ bottomColRatio: next });
    };

  const renderPaneCell = (pane: SplitPane, index: number) => {
    const isFocused = pane.id === focusedPaneId || (!focusedPaneId && index === 0);
    const isDockTarget = pane.id === dockTargetPaneId;
    const isMaximized = effectiveMaximizedPaneId === pane.id;
    const hiddenByMaximize = Boolean(effectiveMaximizedPaneId && effectiveMaximizedPaneId !== pane.id);
    const paneProject = projectsById.get(pane.projectId);
    const preview = pane.projectId === activeProject.id && pane.conversationId === previewId;
    const initialConv = entriesByConversationId.get(pane.conversationId);
    const checkoutId = knownCheckouts.has(pane.conversationId)
      ? (knownCheckouts.get(pane.conversationId) ?? null)
      : initialConv?.checkout_id && initialConv.checkout_id !== 'primary'
        ? initialConv.checkout_id
        : null;
    const paneTitle = initialConv?.title || paneProject?.name || tr('会话', 'Conversation');
    const needsAttention = Boolean(attentionByPane.get(pane.id));

    const paneActions = isSplit ? (
      <>
        <span
          className="split-pane-kbd"
          aria-hidden="true"
          title={tr('按 Ctrl+{0} 聚焦此窗格', 'Press Ctrl+{0} to focus pane', { 0: index + 1 })}
        >
          ⌃{index + 1}
        </span>
        <button
          type="button"
          className="split-pane-action-btn split-pane-hover-action"
          title={
            isMaximized
              ? tr('还原分屏布局', 'Restore split layout')
              : tr('临时放大此分屏', 'Maximize pane')
          }
          aria-label={
            isMaximized
              ? tr('还原分屏布局', 'Restore split layout')
              : tr('临时放大此分屏', 'Maximize pane')
          }
          onClick={(event) => {
            event.stopPropagation();
            onToggleMaximizePane(pane.id);
          }}
        >
          <Icon name={isMaximized ? 'shrink' : 'expand'} size={13} />
        </button>
        <button
          type="button"
          className="split-pane-action-btn split-pane-hover-action"
          title={tr('关闭此分屏', 'Close split pane')}
          aria-label={tr('关闭此分屏', 'Close split pane')}
          onClick={(event) => {
            event.stopPropagation();
            onClosePane(pane.id);
          }}
        >
          <Icon name="close" size={13} />
        </button>
      </>
    ) : null;

    const placement = isMaximized
      ? { left: '0%', top: '0%', width: '100%', height: '100%' }
      : panePlacementStyle(index, panes.length, threePaneVariant);

    return (
      <div
        key={pane.projectId + ':' + pane.conversationId}
        ref={(node) => {
          if (node) paneRefs.current.set(pane.id, node);
          else paneRefs.current.delete(pane.id);
        }}
        role={isSplit ? 'region' : undefined}
        aria-label={isSplit ? tr('分屏 {0}：{1}', 'Pane {0}: {1}', { 0: index + 1, 1: paneTitle }) : undefined}
        className="split-pane-cell"
        data-pane-id={pane.id}
        data-pane-index={index + 1}
        data-split={isSplit ? '1' : '0'}
        data-focused={isFocused ? '1' : '0'}
        data-attention={needsAttention ? '1' : undefined}
        data-maximized={isMaximized ? '1' : undefined}
        data-hidden-by-maximize={hiddenByMaximize ? '1' : undefined}
        style={placement}
        onClickCapture={(event) => {
          if (!isSplit || isFocused) return;
          const target = event.target instanceof Element ? event.target : null;
          if (target?.closest('.solo-agent-pane-actions')) return;
          onFocusPane(pane.id);
        }}
        onFocusCapture={(event) => {
          if (!isSplit || isFocused) return;
          const target = event.target instanceof Element ? event.target : null;
          if (!target || !target.matches(':focus-visible') || target.closest('.solo-agent-pane-actions')) return;
          onFocusPane(pane.id);
        }}
      >
        {!paneProject || (!paneProject.open && !preview) ? (
          <section className="panel chat-pane chat-pane-empty">
            <div className="split-pane-placeholder-head">
              <span className="split-pane-placeholder-title">
                {paneProject?.name ?? tr('打开项目…', 'Opening project…')}
              </span>
              <span className="solo-agent-pane-actions">{paneActions}</span>
            </div>
            <div className="panel-body">
              <Loading label={tr('正在打开项目', 'Opening project')} />
            </div>
          </section>
        ) : (
          <TaskBrowserWorkspace
            key={pane.projectId + ':' + pane.conversationId}
            projectId={paneProject.id}
            target={{ kind: 'conversation', id: pane.conversationId }}
            workspaceId={checkoutId}
            active={!isSplit || isDockTarget}
            dockHostRect={dockHostRect}
            dockHostElement={isSplit ? sharedDockHost : null}
            onDockReservedWidth={isSplit ? (width) => recordDockWidth(pane.id, width) : undefined}
            onDockResizingChange={isSplit ? setDockResizing : undefined}
            canPinDock={isSplit}
            dockPinned={pinnedDockPaneId === pane.id}
            dockTargetLabel={dockTargetIndex >= 0 ? `#${dockTargetIndex + 1}` : undefined}
            onToggleDockPin={() => onTogglePinDock(pane.id)}
          >
            <ConversationDetail
              key={pane.projectId + ':' + pane.conversationId}
              profiles={profiles}
              project={paneProject}
              conversationId={pane.conversationId}
              initialConversation={initialConv}
              listToggle={listToggle}
              onChanged={onChanged}
              managementTick={managementTick}
              onNew={onNew}
              paneMode={isSplit ? 'split' : 'single'}
              isFocused={!isSplit || isFocused}
              hiddenByMaximize={hiddenByMaximize}
              showProjectBadge={isSplit && distinctProjectCount > 1}
              paneActions={paneActions}
              sharedCallHost={isSplit ? sharedCallHost : null}
              onNavigateConversation={(nextConversationId) => {
                onReplacePaneConversation(pane.id, paneProject.id, nextConversationId);
              }}
              onWorkspaceResolved={(resolvedId) => recordCheckout(pane.conversationId, resolvedId)}
              onAttentionChange={(flag) => recordAttention(pane.id, flag)}
              onHeaderDoubleClick={() => onToggleMaximizePane(pane.id)}
              onHeaderDragStart={(event) => {
                setActiveSplitDrag({
                  kind: 'pane',
                  paneId: pane.id,
                  projectId: pane.projectId,
                  conversationId: pane.conversationId,
                });
                event.dataTransfer.clearData();
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData(
                  SPLIT_PANE_DRAG_MIME,
                  JSON.stringify({ paneId: pane.id }),
                );
              }}
              onHeaderDragEnd={() => {
                setOverlay(null);
                clearActiveSplitDrag();
              }}
            />
          </TaskBrowserWorkspace>
        )}
      </div>
    );
  };

  const hasTwoRows = panes.length >= 3;
  const showTopColResizer =
    !effectiveMaximizedPaneId &&
    (panes.length === 2 || (panes.length === 3 && threePaneVariant === 'bottom-wide') || panes.length === 4);
  const showRowResizer = !effectiveMaximizedPaneId && hasTwoRows;
  const showBottomColResizer =
    !effectiveMaximizedPaneId &&
    ((panes.length === 3 && threePaneVariant === 'top-wide') || panes.length === 4);

  return (
    <div
      ref={shellRef}
      className="split-workspace-shell"
      data-split={isSplit ? '1' : '0'}
      data-pane-count={panes.length}
      data-three-variant={panes.length === 3 ? threePaneVariant : undefined}
      data-kbd={kbdActive ? '1' : undefined}
      data-dock-resizing={dockResizing ? '1' : undefined}
      data-dock-motion={isSplit ? dockMotion : undefined}
    >
      {extraOpenProjectIds.map((pid) => (
        <ExtraProjectEventStream key={pid} projectId={pid} />
      ))}
      <div
        ref={stageRef}
        className="split-workspace-stage"
        data-resizing={draggingAxis ? '1' : undefined}
        style={
          {
            '--split-col': `${ratios.colRatio * 100}%`,
            '--split-row': `${ratios.rowRatio * 100}%`,
            '--split-bottom-col': `${ratios.bottomColRatio * 100}%`,
          } as CSSProperties
        }
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {panes.map((pane, index) => renderPaneCell(pane, index))}

        {showTopColResizer ? (
          <div
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-valuemin={25}
            aria-valuemax={75}
            aria-valuenow={Math.round(ratios.colRatio * 100)}
            aria-label={tr('调整左右分屏宽度', 'Resize split columns')}
            className="split-resizer split-resizer-col"
            data-dragging={draggingAxis === 'col' ? '1' : undefined}
            style={{
              left: 'var(--split-col)',
              top: '0%',
              height: hasTwoRows ? 'calc(var(--split-row) - var(--split-gap) / 2)' : '100%',
            }}
            onPointerDown={startResize('col')}
            onKeyDown={handleResizerKeyDown('col')}
            onDoubleClick={() => onSetRatios({ colRatio: 0.5 })}
          />
        ) : null}

        {showRowResizer ? (
          <div
            role="separator"
            tabIndex={0}
            aria-orientation="horizontal"
            aria-valuemin={25}
            aria-valuemax={75}
            aria-valuenow={Math.round(ratios.rowRatio * 100)}
            aria-label={tr('调整上下分屏高度', 'Resize split rows')}
            className="split-resizer split-resizer-row"
            data-dragging={draggingAxis === 'row' ? '1' : undefined}
            style={{
              left: '0%',
              top: 'var(--split-row)',
              width: '100%',
            }}
            onPointerDown={startResize('row')}
            onKeyDown={handleResizerKeyDown('row')}
            onDoubleClick={() => onSetRatios({ rowRatio: 0.5 })}
          />
        ) : null}

        {showBottomColResizer ? (
          <div
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-valuemin={25}
            aria-valuemax={75}
            aria-valuenow={Math.round(ratios.bottomColRatio * 100)}
            aria-label={tr('调整下排分屏宽度', 'Resize bottom split columns')}
            className="split-resizer split-resizer-col"
            data-dragging={draggingAxis === 'bottomCol' ? '1' : undefined}
            style={{
              left: 'var(--split-bottom-col)',
              top: 'calc(var(--split-row) + var(--split-gap) / 2)',
              height: 'calc(100% - var(--split-row) - var(--split-gap) / 2)',
            }}
            onPointerDown={startResize('bottomCol')}
            onKeyDown={handleResizerKeyDown('bottomCol')}
            onDoubleClick={() => onSetRatios({ bottomColRatio: 0.5 })}
          />
        ) : null}

        {overlay ? (
          <div className="split-drop-overlay" aria-hidden="true">
            {(() => {
              const rect =
                overlay.mode === 'swap' ? overlay.swap.previewRect : overlay.target.previewRect;
              const label =
                overlay.mode === 'swap'
                  ? tr('交换位置', 'Swap panes')
                  : dropTargetLabel(overlay.target, overlay.title);
              return (
                <div
                  className="split-drop-preview"
                  style={{
                    left: `${rect.left * 100}%`,
                    top: `${rect.top * 100}%`,
                    width: `${rect.width * 100}%`,
                    height: `${rect.height * 100}%`,
                  }}
                >
                  <div className="split-drop-preview-surface">
                    <span className="split-drop-preview-label">
                      <Icon name="split" size={14} />
                      <span>{label}</span>
                    </span>
                  </div>
                </div>
              );
            })()}
          </div>
        ) : null}
      </div>

      {isSplit ? (
        <div
          ref={setSharedCallHost}
          className="split-shared-call-host"
          aria-label={tr('当前聚焦会话协作者栏', 'Focused conversation collaborators')}
        />
      ) : null}

      {isSplit ? (
        <div
          ref={setSharedDockHost}
          className="split-dock-host"
          data-open={dockReservedWidth > 0 ? '1' : '0'}
          style={{
            width: dockReservedWidth > 0 ? dockReservedWidth : 0,
            flexBasis: dockReservedWidth > 0 ? dockReservedWidth : 0,
          }}
        />
      ) : null}
    </div>
  );
}
