import { useLayoutEffect, useState } from 'react';
import { bootstrapElementId, conversationPageSize } from '../bootstrap-contract.ts';
import type { Data } from './lib-api.ts';

export interface WorkbenchBootstrapConversation {
  conversation_id: string;
  conversation?: Data<'conversations.get'>;
  messages?: Data<'conversations.messages'>;
  /** An incomplete tail. Only preview_before identifies a reusable page boundary. */
  preview_messages?: Data<'conversations.messages'>;
  preview_before?: string;
  preview_excerpt?: string;
  interjections?: Data<'conversations.interjections'>;
  calls?: Data<'conversations.calls.list'>;
  feedback?: Data<'conversations.feedback.list'>;
}

export interface WorkbenchBootstrapSessions {
  project_id: string;
  conversations?: Data<'conversations.list'>;
  active?: WorkbenchBootstrapConversation;
}

export interface WorkbenchBootstrapBeta {
  protected: boolean;
  channel: string;
  build_id: string;
  expires_at?: string;
  watermark?: string;
  tester_id?: string;
  tester_label?: string;
  licensed: boolean;
  license_required: boolean;
}

export interface WorkbenchBootstrap {
  projects?: Data<'projects.list'>;
  preferences?: Data<'system.preferences.get'>;
  unread_counts?: Data<'conversations.unread_counts'>;
  agent_profiles_all?: Data<'agent_profiles.list'>;
  pending?: Data<'pending.summary'>;
  character_animations?: Data<'character_animations.catalogue'>;
  sessions?: WorkbenchBootstrapSessions;
  stream_cursors?: Record<string, { epoch: string; last_sequence: number }>;
  beta?: WorkbenchBootstrapBeta;
}

function readInitialBootstrap(): WorkbenchBootstrap | null {
  if (typeof document === 'undefined') return null;
  const element = document.getElementById(bootstrapElementId);
  if (!element) return null;
  const raw = element.textContent || '';
  element.remove();
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as WorkbenchBootstrap) : null;
  } catch {
    return null;
  }
}

const seed = readInitialBootstrap();
const consumed = new Set<string>();

// Only the selected, settled branch of the saved open project can reuse this
// request. We key by the actual bootstrap object, never by a later matching ID.
type History = Data<'conversations.messages'>;
let prefix: { active: WorkbenchBootstrapConversation; result: Promise<History | undefined> } | undefined;

export function preloadHistoryPrefix(
  projectId: string, item: string | null,
  load: (conversationId: string, before: string, limit: number) => Promise<History>,
) {
  const sessions = seed?.sessions;
  const active = sessions?.active;
  const chat = active?.conversation;
  const tail = active?.preview_messages;
  if (prefix || !item || sessions?.project_id !== projectId || !chat || chat.project_id !== projectId ||
      active?.conversation_id !== item || chat.id !== item || chat.active_session_id || chat.deleted || chat.archived ||
      !tail?.length || tail.length >= conversationPageSize || !active.preview_before ||
      tail[0].id !== active.preview_before) return;
  prefix = { active, result: load(item, active.preview_before, conversationPageSize - tail.length).catch(() => undefined) };
  // Do not retain an unused response after navigating away during startup.
  window.addEventListener('hashchange', () => { if (prefix?.active === active) prefix = undefined; }, { once: true });
}

export function takeHistoryPrefix(active: WorkbenchBootstrapConversation | undefined) {
  if (!prefix || active !== prefix.active) return;
  const request = prefix.result;
  prefix = undefined;
  return request;
}

export function getBootstrapBeta(): WorkbenchBootstrapBeta | undefined {
  return seed?.beta;
}

/** One-shot read of a server-inlined initial snapshot per consumer.
 * Any later reload or remount fetches fresh data from /api/v1/rpc. */
export function takeBootstrap<K extends keyof WorkbenchBootstrap>(
  key: K,
  consumer: string,
): WorkbenchBootstrap[K] | undefined {
  if (!seed || seed[key] === undefined) return undefined;
  const token = `${String(key)}:${consumer}`;
  if (consumed.has(token)) return undefined;
  consumed.add(token);
  return seed[key];
}

// React may discard an initial render while resolving the lazy session route.
// Only a committed mount owns this snapshot. A later mount must refresh it.
function useStartupSnapshot<T>(key: string, data: T | undefined): T | undefined {
  const [first] = useState(() => data !== undefined && !consumed.has(key) ? { key, data } : undefined);
  useLayoutEffect(() => {
    if (first) consumed.add(first.key);
  }, [first]);
  return first?.key === key ? first.data : undefined;
}

export function useBootstrapSessionList(projectId: string) {
  const sessions = seed?.sessions;
  return useStartupSnapshot('sessions:' + projectId, sessions?.project_id === projectId ? sessions.conversations : undefined);
}

/** Only a bare launch restoring this exact chat may render ahead of projects.open. */
export function startupChatPreview(projectId: string, item: string | null): string | null {
  const sessions = seed?.sessions;
  const active = sessions?.active;
  const chat = active?.conversation;
  if (!active?.preview_messages || !chat || !chat.id.startsWith('chat-') || chat.archived || chat.deleted ||
    sessions?.project_id !== projectId || chat.project_id !== projectId ||
    active.conversation_id !== chat.id || (item ?? sessions.conversations?.[0]?.id) !== chat.id) return null;
  return chat.id;
}

export function useBootstrapConversation(projectId: string, conversationId: string) {
  const sessions = seed?.sessions;
  const active = sessions?.active;
  return useStartupSnapshot(
    'conversation:' + projectId + ':' + conversationId,
    sessions?.project_id === projectId && active?.conversation_id === conversationId ? active : undefined,
  );
}

export function takeBootstrapStreamCursor(
  name: string,
): { epoch: string; last_sequence: number } | undefined {
  const entry = seed?.stream_cursors?.[name];
  if (!entry) return undefined;
  const token = `stream_cursor:${name}`;
  if (consumed.has(token)) return undefined;
  consumed.add(token);
  return entry;
}
