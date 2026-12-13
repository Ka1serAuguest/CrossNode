import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from 'react';

export interface Store<T> {
  get(): T;
  set(value: T): void;
  update(updater: (current: T) => T): void;
  subscribe(listener: () => void): () => void;
}

export function shallowEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
    return true;
  }
  const keysA = Object.keys(a as Record<string, unknown>);
  const keysB = Object.keys(b as Record<string, unknown>);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (
      !Object.prototype.hasOwnProperty.call(b, key) ||
      !Object.is((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])
    ) {
      return false;
    }
  }
  return true;
}

export function createStore<T>(initial: T): Store<T> {
  let value = initial;
  const listeners = new Set<() => void>();
  const set = (next: T) => {
    if (Object.is(next, value)) return;
    value = next;
    for (const listener of listeners) listener();
  };
  return {
    get: () => value,
    set,
    update(updater) {
      set(updater(value));
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export function useStore<T>(store: Store<T>): T {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}

/** Fine-grained selector subscription preventing unrelated store updates from re-rendering a component. */
export function useStoreSelector<T, S>(
  store: Store<T>,
  selector: (state: T) => S,
  isEqual: (a: S, b: S) => boolean = Object.is,
): S {
  const selectorRef = useRef(selector);
  const isEqualRef = useRef(isEqual);
  selectorRef.current = selector;
  isEqualRef.current = isEqual;
  const cacheRef = useRef<{ initialized: boolean; value: S }>({
    initialized: false,
    value: undefined as S,
  });

  const getSnapshot = useCallback(() => {
    const next = selectorRef.current(store.get());
    if (cacheRef.current.initialized && isEqualRef.current(cacheRef.current.value, next)) {
      return cacheRef.current.value;
    }
    cacheRef.current = { initialized: true, value: next };
    return next;
  }, [store]);

  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}

/** Stable event callback ref: preserves latest closure without churning effect dependency arrays. */
export function useEventCallback<T extends (...args: any[]) => any>(fn: T): T {
  const ref = useRef(fn);
  useLayoutEffect(() => {
    ref.current = fn;
  });
  return useCallback(((...args: Parameters<T>) => ref.current(...args)) as T, []);
}

/** High-frequency SSE signal store decoupled from top-level AppContext to eliminate whole-tree re-renders. */
export interface WorkbenchLiveState {
  globalProjectTick: number;
  projectTicks: Readonly<Record<string, number>>;
  subagentScopeTicks: Readonly<Record<string, number>>;
  subagentItemTicks: Readonly<Record<string, number>>;
  /** Swarm control-plane events (`swarm.*`) per project. */
  swarmTicks: Readonly<Record<string, number>>;
  /** Memory store change ticks (`memory.*`) across scopes. */
  memoryTick: number;
  /** Coalesced activity tick across project, system, swarm, and subagent streams. */
  backgroundActivityTick: number;
  systemTick: number;
  lastProjectKind: string | null;
}

export const workbenchLiveStore = createStore<WorkbenchLiveState>({
  globalProjectTick: 0,
  projectTicks: {},
  subagentScopeTicks: {},
  subagentItemTicks: {},
  swarmTicks: {},
  memoryTick: 0,
  backgroundActivityTick: 0,
  systemTick: 0,
  lastProjectKind: null,
});

export function subagentScopeKey(projectId: string, conversationId?: string | null, teamId?: string | null): string {
  return projectId + ':' + (teamId ? 'team:' + teamId : conversationId ? 'chat:' + conversationId : 'all');
}

export function bumpSubagentSignal(payload: unknown): void {
  if (!payload || typeof payload !== 'object') return;
  const data = payload as {
    project_id?: unknown;
    conversation_id?: unknown;
    team_id?: unknown;
    subagent_id?: unknown;
  };
  const projectId = typeof data.project_id === 'string' && data.project_id ? data.project_id : null;
  if (!projectId) return;
  const conversationId = typeof data.conversation_id === 'string' && data.conversation_id ? data.conversation_id : null;
  const teamId = typeof data.team_id === 'string' && data.team_id ? data.team_id : null;
  const subagentId = typeof data.subagent_id === 'string' && data.subagent_id ? data.subagent_id : null;
  const scopeKey = subagentScopeKey(projectId, conversationId, teamId);
  const projectAllKey = subagentScopeKey(projectId);
  workbenchLiveStore.update((current) => ({
    ...current,
    subagentScopeTicks: {
      ...current.subagentScopeTicks,
      [scopeKey]: (current.subagentScopeTicks[scopeKey] ?? 0) + 1,
      ...(scopeKey !== projectAllKey
        ? { [projectAllKey]: (current.subagentScopeTicks[projectAllKey] ?? 0) + 1 }
        : {}),
    },
    subagentItemTicks: subagentId
      ? { ...current.subagentItemTicks, [subagentId]: (current.subagentItemTicks[subagentId] ?? 0) + 1 }
      : current.subagentItemTicks,
    backgroundActivityTick: current.backgroundActivityTick + 1,
  }));
}

export function useSubagentScopeTick(projectId: string, conversationId?: string, teamId?: string): number {
  const key = subagentScopeKey(projectId, conversationId, teamId);
  return useStoreSelector(workbenchLiveStore, (state) => state.subagentScopeTicks[key] ?? 0);
}

export function useSubagentItemTick(subagentId: string): number {
  return useStoreSelector(workbenchLiveStore, (state) => state.subagentItemTicks[subagentId] ?? 0);
}

/** A `swarm.*` event arrived on the project stream; Swarm views refetch their snapshot. */
export function bumpSwarmSignal(payload: unknown): void {
  const projectId =
    payload && typeof payload === 'object' && typeof (payload as { project_id?: unknown }).project_id === 'string'
      ? (payload as { project_id: string }).project_id
      : null;
  if (!projectId) return;
  workbenchLiveStore.update((current) => ({
    ...current,
    swarmTicks: { ...current.swarmTicks, [projectId]: (current.swarmTicks[projectId] ?? 0) + 1 },
    backgroundActivityTick: current.backgroundActivityTick + 1,
  }));
}

export function useSwarmTick(projectId: string | null | undefined): number {
  return useStoreSelector(workbenchLiveStore, (state) => (projectId ? (state.swarmTicks[projectId] ?? 0) : 0));
}

export function bumpMemorySignal(): void {
  workbenchLiveStore.update((current) => ({
    ...current,
    memoryTick: current.memoryTick + 1,
  }));
}

export function useMemoryTick(): number {
  return useStoreSelector(workbenchLiveStore, (state) => state.memoryTick);
}

export interface HistoryJumpRequest {
  projectId: string;
  conversationId: string;
  turnId?: string | null;
  swarmId?: string | null;
  boardSeq?: number | null;
  nonce: number;
}

export const historyJumpStore = createStore<HistoryJumpRequest | null>(null);

export function requestHistoryJump(target: Omit<HistoryJumpRequest, 'nonce'>): void {
  historyJumpStore.set({ ...target, nonce: Date.now() + Math.random() });
}

export function consumeHistoryJump(nonce: number): void {
  const current = historyJumpStore.get();
  if (current && current.nonce === nonce) historyJumpStore.set(null);
}

export interface DockToolOpenRequest {
  projectId: string;
  targetKind: 'conversation' | 'team_conversation';
  targetId: string;
  tool: 'swarm' | 'browser' | 'terminal' | 'overview';
  browserId?: string | null;
  terminalId?: string | null;
  memberName?: string | null;
  nonce: number;
}

export const dockToolOpenStore = createStore<DockToolOpenRequest | null>(null);

export function requestDockToolOpen(target: Omit<DockToolOpenRequest, 'nonce'>): void {
  dockToolOpenStore.set({ ...target, nonce: Date.now() + Math.random() });
}

export function consumeDockToolOpen(nonce: number): void {
  const current = dockToolOpenStore.get();
  if (current && current.nonce === nonce) dockToolOpenStore.set(null);
}

export function bumpProjectSignal(projectId: string | null, kind?: string | null): void {
  workbenchLiveStore.update((current) => {
    const nextProjectTicks = projectId
      ? { ...current.projectTicks, [projectId]: (current.projectTicks[projectId] ?? 0) + 1 }
      : current.projectTicks;
    return {
      ...current,
      globalProjectTick: current.globalProjectTick + 1,
      backgroundActivityTick: current.backgroundActivityTick + 1,
      projectTicks: nextProjectTicks,
      lastProjectKind: kind !== undefined ? kind : current.lastProjectKind,
    };
  });
}

export function setLastProjectKindSignal(kind: string | null): void {
  workbenchLiveStore.update((current) =>
    current.lastProjectKind === kind ? current : { ...current, lastProjectKind: kind },
  );
}

export function bumpSystemSignal(): void {
  workbenchLiveStore.update((current) => ({
    ...current,
    systemTick: current.systemTick + 1,
    backgroundActivityTick: current.backgroundActivityTick + 1,
  }));
}

export function useBackgroundActivityTick(): number {
  return useStoreSelector(workbenchLiveStore, (state) => state.backgroundActivityTick);
}

/** Subscribe only to SSE updates for a specific project (or global fallback when projectId is omitted). */
export function useProjectTick(projectId?: string | null, fallbackTick = 0): number {
  const liveTick = useStoreSelector(workbenchLiveStore, (state) =>
    projectId ? (state.projectTicks[projectId] ?? 0) : state.globalProjectTick,
  );
  return liveTick + (fallbackTick || 0);
}

export function useSystemTick(fallbackTick = 0): number {
  const liveTick = useStoreSelector(workbenchLiveStore, (state) => state.systemTick);
  return liveTick + (fallbackTick || 0);
}

export function useLastProjectKind(): string | null {
  return useStoreSelector(workbenchLiveStore, (state) => state.lastProjectKind);
}

export interface Toast {
  id: number;
  tone: 'ok' | 'bad' | 'info';
  text: string;
}
export const toasts = createStore<Toast[]>([]);
let toastSeq = 0;
export function toast(text: string, tone: Toast['tone'] = 'info') {
  const id = ++toastSeq;
  toasts.set([...toasts.get(), { id, tone, text }].slice(-4));
  setTimeout(
    () => toasts.set(toasts.get().filter((t) => t.id !== id)),
    tone === 'bad' ? 9000 : 4200,
  );
}
