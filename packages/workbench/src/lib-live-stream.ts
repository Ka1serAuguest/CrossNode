import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { SessionEvent } from '../../client/src/index.ts';
import { codexTransportNotice } from './lib-codex-transport.ts';
import type { StreamStatus } from './lib-hooks.ts';

/* ---------- A. Shared Session Event Bus ---------- */

type SharedSessionStreamEntry = {
  status: StreamStatus;
  lastSequence: number;
  listeners: Set<(event: SessionEvent) => void>;
  statusListeners: Set<(status: StreamStatus) => void>;
  resetListeners: Set<() => void>;
  ownerCount: number;
};

const sharedSessionStreams = new Map<string, SharedSessionStreamEntry>();
const sharedOwnerListeners = new Set<() => void>();

function notifySharedOwnerListeners() {
  for (const listener of [...sharedOwnerListeners]) {
    try {
      listener();
    } catch {
      /* isolate subscriber errors */
    }
  }
}

function getOrCreateSharedEntry(sessionId: string): SharedSessionStreamEntry {
  let entry = sharedSessionStreams.get(sessionId);
  if (!entry) {
    entry = {
      status: 'off',
      lastSequence: 0,
      listeners: new Set(),
      statusListeners: new Set(),
      resetListeners: new Set(),
      ownerCount: 0,
    };
    sharedSessionStreams.set(sessionId, entry);
  }
  return entry;
}

function pruneSharedEntry(sessionId: string, entry: SharedSessionStreamEntry) {
  if (
    entry.ownerCount === 0 &&
    entry.listeners.size === 0 &&
    entry.statusListeners.size === 0 &&
    entry.resetListeners.size === 0
  ) {
    sharedSessionStreams.delete(sessionId);
  }
}

export function registerSharedSessionStream(sessionId: string): () => void {
  const entry = getOrCreateSharedEntry(sessionId);
  const becameActive = entry.ownerCount === 0;
  entry.ownerCount += 1;
  if (becameActive) notifySharedOwnerListeners();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = sharedSessionStreams.get(sessionId);
    if (!current) return;
    current.ownerCount = Math.max(0, current.ownerCount - 1);
    if (current.ownerCount === 0) {
      current.status = 'off';
      current.lastSequence = 0;
      for (const listener of [...current.statusListeners]) {
        try {
          listener('off');
        } catch {
          /* isolate subscriber errors */
        }
      }
      pruneSharedEntry(sessionId, current);
      pruneInactiveLiveState();
      notifySharedOwnerListeners();
    }
  };
}

export function setSharedSessionStreamStatus(sessionId: string, status: StreamStatus): void {
  const entry = sharedSessionStreams.get(sessionId);
  if (!entry || entry.status === status) return;
  entry.status = status;
  for (const listener of [...entry.statusListeners]) {
    try {
      listener(status);
    } catch {
      /* isolate subscriber errors */
    }
  }
}

export function publishSharedSessionEvent(sessionId: string, event: SessionEvent): void {
  const entry = sharedSessionStreams.get(sessionId);
  if (!entry) return;
  if (event.sequence > entry.lastSequence) entry.lastSequence = event.sequence;
  for (const listener of [...entry.listeners]) {
    try {
      listener(event);
    } catch {
      /* isolate subscriber errors */
    }
  }
}

export function notifySharedSessionStreamReset(sessionId: string): void {
  const entry = sharedSessionStreams.get(sessionId);
  if (!entry) return;
  entry.lastSequence = 0;
  for (const listener of [...entry.resetListeners]) {
    try {
      listener();
    } catch {
      /* isolate subscriber errors */
    }
  }
}

export function hasSharedSessionStream(sessionId: string): boolean {
  return (sharedSessionStreams.get(sessionId)?.ownerCount ?? 0) > 0;
}

export function getSharedSessionStreamStatus(sessionId: string): StreamStatus {
  return sharedSessionStreams.get(sessionId)?.status ?? 'off';
}

export function getSharedSessionStreamLastSequence(sessionId: string): number {
  return sharedSessionStreams.get(sessionId)?.lastSequence ?? 0;
}

export function subscribeSharedSessionStream(
  sessionId: string,
  onEvent: (event: SessionEvent) => void,
  onStatus: (status: StreamStatus) => void,
  onReset?: () => void,
): () => void {
  const entry = getOrCreateSharedEntry(sessionId);
  entry.listeners.add(onEvent);
  entry.statusListeners.add(onStatus);
  if (onReset) entry.resetListeners.add(onReset);
  try {
    onStatus(entry.status);
  } catch {
    /* isolate subscriber errors */
  }
  return () => {
    const current = sharedSessionStreams.get(sessionId);
    if (!current) return;
    current.listeners.delete(onEvent);
    current.statusListeners.delete(onStatus);
    if (onReset) current.resetListeners.delete(onReset);
    pruneSharedEntry(sessionId, current);
    if (current.ownerCount === 0 && current.listeners.size === 0) {
      pruneInactiveLiveState();
    }
  };
}

const noopSubscribe = () => () => {};

function subscribeSharedOwner(listener: () => void): () => void {
  sharedOwnerListeners.add(listener);
  return () => sharedOwnerListeners.delete(listener);
}

export function useHasSharedSessionStream(sessionId: string | null): boolean {
  const subscribe = useCallback(
    (listener: () => void) => (sessionId ? subscribeSharedOwner(listener) : noopSubscribe()),
    [sessionId],
  );
  const getSnapshot = useCallback(
    () => (sessionId ? hasSharedSessionStream(sessionId) : false),
    [sessionId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}

/* ---------- B. Direct SSE Live-Text Delta Overlay Store ---------- */

export type LiveTextDeltaClassification =
  | { kind: 'delta'; text: string; messageId?: string }
  | { kind: 'structural' }
  | { kind: 'ignore' };

type Rec = Record<string, unknown>;

function asRecord(value: unknown): Rec | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Rec)
    : null;
}

type ClaudeStreamContext = {
  suppressed: boolean;
  excludedBlocks: Set<number>;
};

export const MAX_CLAUDE_STREAM_CONTEXTS = 64;
export const MAX_LIVE_OVERLAYS = 32;

const claudeStreamContexts = new Map<string, ClaudeStreamContext>();

function isLiveSessionActive(sessionId: string): boolean {
  if ((overlayListeners.get(sessionId)?.size ?? 0) > 0) return true;
  const shared = sharedSessionStreams.get(sessionId);
  return !!shared && (shared.ownerCount > 0 || shared.listeners.size > 0);
}

function pruneClaudeStreamContexts(protectedSessionId?: string): void {
  if (claudeStreamContexts.size <= MAX_CLAUDE_STREAM_CONTEXTS) return;
  for (const key of claudeStreamContexts.keys()) {
    if (claudeStreamContexts.size <= MAX_CLAUDE_STREAM_CONTEXTS) break;
    if (key === protectedSessionId || isLiveSessionActive(key)) continue;
    claudeStreamContexts.delete(key);
  }
}

function pruneOverlays(protectedSessionId?: string): void {
  if (overlays.size <= MAX_LIVE_OVERLAYS) return;
  for (const key of overlays.keys()) {
    if (overlays.size <= MAX_LIVE_OVERLAYS) break;
    if (key === protectedSessionId || isLiveSessionActive(key)) continue;
    overlays.delete(key);
  }
}

function pruneInactiveLiveState(): void {
  pruneOverlays();
  pruneClaudeStreamContexts();
}

function touchClaudeContext(sessionId: string, ctx: ClaudeStreamContext): ClaudeStreamContext {
  claudeStreamContexts.delete(sessionId);
  claudeStreamContexts.set(sessionId, ctx);
  return ctx;
}

function getClaudeContext(sessionId: string): ClaudeStreamContext {
  let ctx = claudeStreamContexts.get(sessionId);
  if (ctx) return touchClaudeContext(sessionId, ctx);
  ctx = { suppressed: false, excludedBlocks: new Set() };
  claudeStreamContexts.set(sessionId, ctx);
  pruneClaudeStreamContexts(sessionId);
  return ctx;
}

const startupPhases = new Set([
  'starting','queued','connecting_node','preparing_runtime','preparing_bridge','forking_session',
  'starting_cli','initializing_agent','restoring_session','submitting_message','validating_message',
  'configuring_permissions','reusing_runtime','waiting_model',
]);

export function isStartupProgress(event: SessionEvent) {
  if (event.kind === 'session.preparation') return true;
  if (event.kind !== 'session.activity') return false;
  const activity = asRecord(event.payload);
  return activity?.source === 'lifecycle' && startupPhases.has(String(activity.phase));
}

export function extractLiveTextDelta(
  sessionId: string,
  event: SessionEvent,
): LiveTextDeltaClassification {
  const payload = asRecord(event.payload);
  const native = payload ? asRecord(payload.native) : null;

  // The status strip handles startup progress. It cannot change the reply body,
  // and a late progress frame must not pause a live reply or reload its snapshot.
  if (isStartupProgress(event) || event.kind === 'runtime.reused' || codexTransportNotice(event) ||
      (event.kind === 'native.event' && (native?.method === 'crossnode/runtimeProgress' ||
        native?.method === 'crossnode/runtimeDecision'))) return { kind: 'ignore' };

  // Antigravity: session/update chunks, tool updates, and thoughts.
  if (native?.method === 'session/update') {
    if (asRecord(native.crossnode)?.replay === true) {
      return { kind: 'ignore' };
    }
    const params = asRecord(native.params);
    const update = params ? asRecord(params.update) : null;
    const sessionUpdate = update?.sessionUpdate;
    if (event.kind === 'message.delta' && sessionUpdate === 'agent_message_chunk') {
      const content = update ? asRecord(update.content) : null;
      if (
        content?.type === 'text' &&
        typeof payload?.text === 'string' &&
        content.text === payload.text
      ) {
        return payload.text ? { kind: 'delta', text: payload.text } : { kind: 'ignore' };
      }
    }
    if (sessionUpdate === 'tool_call' || sessionUpdate === 'tool_call_update') {
      return { kind: 'structural' };
    }
    if (sessionUpdate === 'agent_thought_chunk') {
      return { kind: 'ignore' };
    }
  }

  // Claude: Anthropic SSE stream_event frames.
  if (event.kind === 'stream.event' && native?.type === 'stream_event') {
    const ev = asRecord(native.event);
    if (ev) {
      const ctx = getClaudeContext(sessionId);
      if (ev.type === 'message_start') {
        const message = asRecord(ev.message);
        ctx.suppressed = message?.role != null && message.role !== 'assistant';
        ctx.excludedBlocks.clear();
        return { kind: 'structural' };
      }
      if (ctx.suppressed) {
        return { kind: 'ignore' };
      }
      if (ev.type === 'content_block_start') {
        const block = asRecord(ev.content_block);
        const index = typeof ev.index === 'number' ? ev.index : -1;
        if (block?.type !== 'text') {
          if (index >= 0) ctx.excludedBlocks.add(index);
          return block?.type === 'tool_use' ? { kind: 'structural' } : { kind: 'ignore' };
        }
        if (index >= 0) ctx.excludedBlocks.delete(index);
        if (typeof block.text === 'string' && block.text) {
          return { kind: 'delta', text: block.text };
        }
        return { kind: 'ignore' };
      }
      if (ev.type === 'content_block_delta') {
        const index = typeof ev.index === 'number' ? ev.index : -1;
        const delta = asRecord(ev.delta);
        if (
          (index >= 0 && ctx.excludedBlocks.has(index)) ||
          delta?.type !== 'text_delta' ||
          typeof delta.text !== 'string'
        ) {
          return { kind: 'ignore' };
        }
        return delta.text ? { kind: 'delta', text: delta.text } : { kind: 'ignore' };
      }
      if (ev.type === 'message_delta' || ev.type === 'message_stop') {
        return { kind: 'structural' };
      }
      return { kind: 'ignore' };
    }
  }

  // Codex: item/agentMessage/delta, item/plan/delta, and item lifecycle boundaries.
  if (native) {
    const params = asRecord(native.params);
    if (event.kind === 'message.delta' && native.method === 'item/agentMessage/delta') {
      if (typeof payload?.text === 'string' && params?.delta === payload.text) {
        const itemId =
          typeof params.itemId === 'string' && params.itemId
            ? 'codex:' + params.itemId
            : undefined;
        return payload.text
          ? { kind: 'delta', text: payload.text, messageId: itemId }
          : { kind: 'ignore' };
      }
    }
    if (native.method === 'item/plan/delta') {
      if (typeof params?.delta === 'string' && typeof params?.itemId === 'string' && params.itemId) {
        return params.delta
          ? { kind: 'delta', text: params.delta, messageId: 'codex:' + params.itemId }
          : { kind: 'ignore' };
      }
    }
    if (native.method === 'item/started' || native.method === 'item/completed') {
      return { kind: 'structural' };
    }
    // DeepSeek Harness: crossnode/assistantStream chunks and attempt lifecycle boundaries.
    if (native.method === 'crossnode/assistantStream') {
      const frame = params ? asRecord(params.frame) : null;
      if (frame?.type === 'chunk') {
        const chunk = asRecord(frame.chunk);
        if (
          event.kind === 'message.delta' &&
          chunk?.type === 'text-delta' &&
          typeof chunk.text === 'string' &&
          payload?.text === chunk.text
        ) {
          return chunk.text ? { kind: 'delta', text: chunk.text } : { kind: 'ignore' };
        }
        return { kind: 'ignore' };
      }
      return { kind: 'structural' };
    }
  }

  // Legacy / plain message.delta without native wrapper.
  // An empty payload (e.g. `{}`) falls back to structural so the caller reloads the tail snapshot.
  if (event.kind === 'message.delta' && !native) {
    if (typeof payload?.text === 'string' && payload.text.length > 0) {
      return { kind: 'delta', text: payload.text };
    }
    return { kind: 'structural' };
  }

  // Reasoning-only deltas never alter visible reply text (steps still receive them via shared bus).
  if (event.kind === 'reasoning.delta') {
    return { kind: 'ignore' };
  }

  return { kind: 'structural' };
}

type LiveOverlayEntry = {
  messageId: string;
  baseText: string;
  pending: string[];
  liveText: string;
  paused: boolean;
  /** A tool call, thought or other structural event landed since the last text delta. */
  boundary: boolean;
};

const MAX_PENDING_DELTAS = 2000;
const MAX_LIVE_TEXT_LENGTH = 200_000;

const overlays = new Map<string, LiveOverlayEntry>();
const overlayListeners = new Map<string, Set<() => void>>();

function touchOverlay(sessionId: string, entry: LiveOverlayEntry): LiveOverlayEntry {
  overlays.delete(sessionId);
  overlays.set(sessionId, entry);
  return entry;
}

function notifyOverlay(sessionId: string) {
  const listeners = overlayListeners.get(sessionId);
  if (!listeners || listeners.size === 0) return;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      /* isolate subscriber errors */
    }
  }
}

function subscribeOverlay(sessionId: string, listener: () => void): () => void {
  let listeners = overlayListeners.get(sessionId);
  if (!listeners) {
    listeners = new Set();
    overlayListeners.set(sessionId, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = overlayListeners.get(sessionId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      overlayListeners.delete(sessionId);
      pruneInactiveLiveState();
    }
  };
}

export function reconcileLiveStreamSnapshot(
  sessionId: string,
  messageId: string,
  snapshotText: string,
): void {
  const entry = overlays.get(sessionId);
  if (!entry || entry.messageId !== messageId) {
    overlays.delete(sessionId);
    overlays.set(sessionId, {
      messageId,
      baseText: snapshotText,
      pending: [],
      liveText: snapshotText,
      paused: false,
      boundary: false,
    });
    pruneOverlays(sessionId);
    notifyOverlay(sessionId);
    return;
  }

  touchOverlay(sessionId, entry);
  entry.paused = false;
  if (snapshotText === entry.baseText) {
    return;
  }

  if (snapshotText.startsWith(entry.baseText)) {
    let added = snapshotText.slice(entry.baseText.length);
    while (added.length > 0 && entry.pending.length > 0) {
      const head = entry.pending[0]!;
      if (added.startsWith(head)) {
        added = added.slice(head.length);
        entry.pending.shift();
      } else if (head.startsWith(added)) {
        entry.pending[0] = head.slice(added.length);
        added = '';
      } else {
        entry.pending.length = 0;
        added = '';
        break;
      }
    }
    entry.baseText = snapshotText;
    const nextLive = entry.pending.length > 0 ? snapshotText + entry.pending.join('') : snapshotText;
    if (nextLive !== entry.liveText) {
      entry.liveText = nextLive;
      notifyOverlay(sessionId);
    }
    return;
  }

  entry.baseText = snapshotText;
  entry.pending.length = 0;
  entry.liveText = snapshotText;
  notifyOverlay(sessionId);
}

/**
 * Record that visible text stopped for a tool call, a thought or another structural event.
 * The next delta then starts a new paragraph, so commentary emitted between operations reads as
 * separate beats instead of one glued wall of text.
 */
export function markLiveStreamBoundary(sessionId: string): void {
  const entry = overlays.get(sessionId);
  if (entry && !entry.paused) entry.boundary = true;
}

export function appendLiveStreamDelta(
  sessionId: string,
  text: string,
  messageId?: string,
): boolean {
  const entry = overlays.get(sessionId);
  if (!entry || entry.paused || !text) return false;
  if (messageId && entry.messageId !== messageId) return false;
  let chunk = text;
  if (entry.boundary) {
    entry.boundary = false;
    // Never double a break the provider already sent, and never split a chunk that opens one.
    if (entry.liveText.trim() && !/\n[ \t]*\n$/.test(entry.liveText) && !/^\s*\n/.test(chunk)) {
      chunk = '\n\n' + chunk;
    }
  }
  if (
    entry.pending.length > MAX_PENDING_DELTAS ||
    entry.liveText.length + chunk.length > MAX_LIVE_TEXT_LENGTH
  ) {
    return false;
  }
  entry.pending.push(chunk);
  entry.liveText += chunk;
  touchOverlay(sessionId, entry);
  notifyOverlay(sessionId);
  return true;
}

export function pauseLiveStreamOverlay(sessionId: string): void {
  const entry = overlays.get(sessionId);
  if (entry) entry.paused = true;
}

export function clearLiveStreamOverlay(sessionId: string): void {
  claudeStreamContexts.delete(sessionId);
  if (overlays.delete(sessionId)) {
    notifyOverlay(sessionId);
  }
}

export function useLiveStreamText(
  sessionId: string | undefined,
  messageId: string | undefined,
  snapshotText: string,
  streaming: boolean,
): string {
  const active = streaming && !!sessionId && !!messageId;
  const subscribe = useCallback(
    (listener: () => void) => (active ? subscribeOverlay(sessionId!, listener) : noopSubscribe()),
    [active, sessionId],
  );
  const getSnapshot = () => {
    if (!active) return snapshotText;
    const entry = overlays.get(sessionId!);
    if (
      entry &&
      entry.messageId === messageId &&
      entry.liveText.length >= snapshotText.length &&
      entry.liveText.startsWith(snapshotText)
    ) {
      return entry.liveText;
    }
    return snapshotText;
  };
  useEffect(() => {
    if (!active) return;
    const entry = overlays.get(sessionId!);
    if (!entry || entry.messageId !== messageId) {
      reconcileLiveStreamSnapshot(sessionId!, messageId!, snapshotText);
    }
  }, [active, sessionId, messageId, snapshotText]);
  return useSyncExternalStore(subscribe, getSnapshot, () => snapshotText);
}
