import { useEffect, useLayoutEffect, useRef, useState } from 'react';

export type BrowserDockTarget = { project_id: string; kind: 'conversation' | 'team_conversation'; id: string };
export type BrowserDockState = {
  mode: 'expanded' | 'detached' | 'closed'; main_width: number; panel_width: number; gap: number;
  target: BrowserDockTarget | null; sequence: number; user_adjusted: boolean;
};
type DesktopBrowserBridge = {
  setBrowserDock?: (input: { open: boolean; width: number; target: BrowserDockTarget }) => Promise<BrowserDockState>;
  getBrowserDock?: () => Promise<BrowserDockState>;
  closeBrowserViewer?: () => Promise<void>;
};
export const browserDockBridge = () => (window as Window & {
  crossnodeDesktop?: DesktopBrowserBridge;
}).crossnodeDesktop;

/** Logical right-half bounds the desktop shell hands back after snapping CrossNode left. */
export type EdgeDockBounds = { left: number; top: number; width: number; height: number };
type DesktopEdgeSnapBridge = { snapLeftForEdge?: () => Promise<EdgeDockBounds> };
/** The desktop shell's dock bridge, when this page runs inside it and exposes the Edge snap. */
export function edgeSnapBridge(): DesktopEdgeSnapBridge | null {
  const scope = window as Window & {
    __CROSSNODE_BROWSER_DOCK__?: DesktopEdgeSnapBridge;
    __crossnodeBrowserDock?: DesktopEdgeSnapBridge;
  };
  const bridge = scope.__CROSSNODE_BROWSER_DOCK__ ?? scope.__crossnodeBrowserDock;
  return typeof bridge?.snapLeftForEdge === 'function' ? bridge : null;
}

/** Logical CSS bounds passed to the Windows Tauri Win32 Edge host container. */
export type EdgeHostBounds = { x: number; y: number; width: number; height: number };

export interface DesktopEdgeHostBridge {
  edgeHostAttach: (request: {
    browserId: string;
    edgePid: number;
    bounds: EdgeHostBounds;
    visible: boolean;
  }) => Promise<{ attached: boolean; hwnd: number }>;
  edgeHostSetBounds: (request: {
    browserId: string;
    bounds: EdgeHostBounds;
    visible: boolean;
  }) => Promise<void>;
  edgeHostSetVisible: (request: {
    browserId: string;
    visible: boolean;
  }) => Promise<void>;
  edgeHostFocus: (request: { browserId: string }) => Promise<void>;
  edgeHostDetach: (request: { browserId: string }) => Promise<{ detached: boolean }>;
  edgeHostClose: (request: { browserId: string; edgePid?: number }) => Promise<{ closed: boolean }>;
}

/**
 * Returns the typed Win32 Edge host bridge when running inside the Windows Tauri desktop shell,
 * or `null` on Web / macOS / Linux.
 */
export function edgeHostBridge(): DesktopEdgeHostBridge | null {
  const scope = window as Window & {
    __CROSSNODE_BROWSER_DOCK__?: Partial<DesktopEdgeHostBridge>;
    __crossnodeBrowserDock?: Partial<DesktopEdgeHostBridge>;
  };
  const bridge = scope.__CROSSNODE_BROWSER_DOCK__ ?? scope.__crossnodeBrowserDock;
  if (
    typeof bridge?.edgeHostAttach === 'function' &&
    typeof bridge?.edgeHostSetBounds === 'function' &&
    typeof bridge?.edgeHostSetVisible === 'function' &&
    typeof bridge?.edgeHostFocus === 'function' &&
    typeof bridge?.edgeHostDetach === 'function' &&
    typeof bridge?.edgeHostClose === 'function'
  ) {
    return bridge as DesktopEdgeHostBridge;
  }
  return null;
}

export function browserDockTargetKey(target: BrowserDockTarget) {
  return [target.project_id, target.kind, target.id].map(encodeURIComponent).join('/');
}
export function parseBrowserDockRoute(hash: string): BrowserDockTarget | null {
  const parts = hash.replace(/^#\/?/, '').split('/');
  if (parts.length !== 4 || parts[0] !== 'browser-dock'
    || !['conversation', 'team_conversation'].includes(parts[2])) return null;
  try {
    const project_id = decodeURIComponent(parts[1]), id = decodeURIComponent(parts[3]);
    if (!project_id || !id) return null;
    return { project_id, kind: parts[2] as BrowserDockTarget['kind'], id };
  } catch { return null; }
}

/** A loading tab is deliberately not consumed: it must still reveal when its page is ready. */
export function newlyReadyBrowserTabs<T extends { browser_id: string; active: boolean; status: string }>(
  tabs: T[], consumed: ReadonlySet<string>,
) {
  return tabs.filter((tab) => tab.active && tab.status === 'running' && !consumed.has(tab.browser_id));
}

export function mergeBrowserRevealed(current: Iterable<string>, persisted: Iterable<string>): Set<string> {
  return new Set([...new Set([...current, ...persisted])].slice(-100));
}

let dockOwner: symbol | null = null;
let dockTarget: BrowserDockTarget | null = null;
let nativeInitialized = false;
let nativeQueue: Promise<unknown> = Promise.resolve();
let rootWidth: string | null = null;
function pinRoot(width: number) {
  const element = document.getElementById('root');
  if (!element || !Number.isFinite(width) || width <= 0) return;
  if (rootWidth === null) {
    rootWidth = element.style.width;
    element.style.width = width + 'px';
    const chat = element.querySelector('.chat-layout'), workspace = element.querySelector('.sessions-workspace');
    if (chat) {
      const style = getComputedStyle(chat);
      element.style.setProperty('--browser-base-chat-columns', style.gridTemplateColumns);
      element.style.setProperty('--browser-base-chat-gap', style.gap);
    }
    if (workspace) element.style.setProperty('--browser-base-session-padding', getComputedStyle(workspace).padding);
    element.dataset.browserDocked = 'true';
  }
  element.style.width = width + 'px';
}
function unpinRoot() {
  const element = document.getElementById('root');
  if (element && rootWidth !== null) element.style.width = rootWidth;
  if (element) {
    delete element.dataset.browserDocked;
    for (const name of ['--browser-base-chat-columns', '--browser-base-chat-gap', '--browser-base-session-padding'])
      element.style.removeProperty(name);
  }
  rootWidth = null;
}
function nativeRequest(work: () => Promise<BrowserDockState>) {
  const task = nativeQueue.then(work);
  nativeQueue = task.catch(() => {});
  return task;
}

/** The chat keeps its original width. Web/old-shell fallback overlays instead of reflowing it. */
export function useBrowserDock(target: BrowserDockTarget, open: boolean, width: number,
  viewer: boolean, onClosed: () => void) {
  const [dock, setDock] = useState<(Omit<BrowserDockState, 'mode'> & { mode: BrowserDockState['mode'] | 'overlay' | 'opening' }) | null>(null);
  const owner = useRef(Symbol('task-browser-dock'));
  const onClosedRef = useRef(onClosed);
  const targetRef = useRef(target);
  const nativeOpen = useRef(open);
  const sequence = useRef(-1);
  onClosedRef.current = onClosed; targetRef.current = target; nativeOpen.current = open;
  const key = browserDockTargetKey(target);
  // The embedded tools pane resizes independently of the retired native dock.
  // A closed dock has no width to synchronize with the desktop shell.
  const requestWidth = open ? width : 480;
  useLayoutEffect(() => {
    if (viewer) return;
    const currentTarget = targetRef.current;
    const previousTarget = dockTarget;
    dockTarget = currentTarget;
    dockOwner = owner.current;
    const bridge = browserDockBridge();
    let disposed = false;
    const accept = (next: BrowserDockState, closedReply = false) => {
      if (disposed || dockOwner !== owner.current || next.sequence < sequence.current) return;
      // The native closed snapshot retains its last target. A close reply for this
      // request may therefore name A while B is now mounted; broadcasts remain scoped.
      if (next.target && browserDockTargetKey(next.target) !== key && !(closedReply && !open && next.mode === 'closed')) return;
      sequence.current = next.sequence;
      if (next.mode === 'expanded') pinRoot(next.main_width); else unpinRoot();
      setDock(next);
    };
    const changed = (event: Event) => accept((event as CustomEvent<BrowserDockState>).detail);
    const closed = (event: Event) => {
      const next = (event as CustomEvent<BrowserDockState>).detail;
      if (disposed || dockOwner !== owner.current || !next?.target || next.sequence < sequence.current
        || browserDockTargetKey(next.target) !== key) return;
      onClosedRef.current();
    };
    window.addEventListener('crossnode:browser-dock-changed', changed);
    window.addEventListener('crossnode:browser-dock-closed', closed);
    if (!bridge?.setBrowserDock) {
      unpinRoot();
      setDock({ mode: open ? 'overlay' : 'closed', main_width: window.innerWidth,
        panel_width: requestWidth, gap: 12, target: currentTarget, sequence: 0, user_adjusted: false });
    } else {
      if (open && previousTarget && browserDockTargetKey(previousTarget) !== key)
        void nativeRequest(() => bridge.setBrowserDock!({ open: false, width: requestWidth, target: previousTarget })).catch(() => {});
      // Freeze before native resize so its first resize event cannot squeeze or stretch chat.
      if (open) pinRoot(document.getElementById('root')?.getBoundingClientRect().width ?? window.innerWidth);
      setDock((previous) => previous?.mode === 'expanded' && open ? previous : {
        mode: open ? 'opening' : 'closed', main_width: window.innerWidth,
        panel_width: requestWidth, gap: 12, target: currentTarget, sequence: -1, user_adjusted: false,
      });
      const restoreNative = !nativeInitialized;
      nativeInitialized = true;
      void nativeRequest(async () => {
        if (!open && bridge.getBrowserDock) {
          const previous = await bridge.getBrowserDock();
          // Old shells park native child pages even on a redundant close. Only
          // retire a real legacy dock, never the current embedded page.
          if (previous.mode === 'closed' || disposed || dockOwner !== owner.current) return previous;
          return bridge.setBrowserDock!({ open: false, width: requestWidth, target: previous.target ?? currentTarget });
        }
        if (restoreNative && bridge.getBrowserDock) {
          const previous = await bridge.getBrowserDock();
          if (previous.mode === 'expanded') {
            // A document reload starts inside the expanded native client area. Restore
            // its base viewport first, so responsive chat rules are measured there.
            if (!previous.user_adjusted && previous.target) {
              await bridge.setBrowserDock!({ open: false, width: requestWidth, target: previous.target });
              await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
            }
            if (!disposed && dockOwner === owner.current) {
              unpinRoot();
              if (open) pinRoot(previous.main_width);
            }
          } else if (previous.mode === 'detached' && previous.target
            && browserDockTargetKey(previous.target) !== key) {
            await bridge.setBrowserDock!({ open: false, width: requestWidth, target: previous.target });
          }
        }
        return bridge.setBrowserDock!({ open, width: requestWidth, target: currentTarget });
      }).then((next) => accept(next, !open)).catch(() => {
        if (disposed || dockOwner !== owner.current) return;
        unpinRoot();
        setDock({ mode: open ? 'overlay' : 'closed', main_width: window.innerWidth,
          panel_width: requestWidth, gap: 12, target: currentTarget, sequence: 0, user_adjusted: false });
      });
    }
    return () => {
      disposed = true;
      window.removeEventListener('crossnode:browser-dock-changed', changed);
      window.removeEventListener('crossnode:browser-dock-closed', closed);
    };
  }, [key, open, requestWidth, viewer]);
  useEffect(() => () => {
    if (viewer || dockOwner !== owner.current) return;
    dockOwner = null;
    dockTarget = null;
    const bridge = browserDockBridge();
    if (nativeOpen.current && bridge?.setBrowserDock) void nativeRequest(() => bridge.setBrowserDock!({
      open: false, width: 480, target: targetRef.current,
    })).finally(() => { if (dockOwner === null) unpinRoot(); }).catch(() => {});
    else unpinRoot();
  }, [viewer]);
  return dock;
}
