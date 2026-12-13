import { t as tr } from '../lib-i18n.ts';
import { liveLabels } from '../lib-chat-i18n.ts';
import type { Data } from '../lib-api.ts';
import { providerLabel } from '../lib-labels.ts';
import type { Profile, Session } from '../lib-types.ts';
import type { ConversationActionTarget } from '../ui-conversation-actions.tsx';

export const ACTIVE = new Set(['accepted', 'preparing', 'running', 'cancelling']);
export const RESUMABLE = new Set(['succeeded', 'failed', 'cancelled']);
export type Mode = 'read' | 'edit' | 'execute';
export const MODE_TEXT: Record<Mode, string> = liveLabels(() => ({
  read: tr('读取', 'Read'),
  edit: tr('修改文件', 'Edit files'),
  execute: tr('运行命令', 'Run commands'),
}));
/** Backend default and maximum-friendly page size; a shorter page means the end was reached. */
export { conversationPageSize as PAGE } from '../../bootstrap-contract.ts';

export function profileName(session: Session, profiles: Profile[] | undefined) {
  const id = session.agent_profile?.profile_id;
  return (
    (id && profiles?.find((p) => p.id === id)?.name) ??
    providerLabel[session.provider] ??
    session.provider
  );
}

/** created_at DESC, id DESC — the backend's page order. Fresh first-page rows win over older copies. */
export function mergeSessions(first: Session[], older: Session[]) {
  const map = new Map<string, Session>();
  for (const s of older) map.set(s.id, s);
  for (const s of first) map.set(s.id, s);
  return [...map.values()].sort(
    (a, b) => b.created_at.localeCompare(a.created_at) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
  );
}

export type Conversation = Data<'conversations.get'>;
export type ConversationTurn = Data<'conversations.messages'>[number];
export type ConversationEntry = { kind: 'agent'; id: string; created_at: string; value: Conversation };
type ConversationActionSource = {
  kind: 'agent';
  id: string;
  value: {
    project_id?: string;
    checkout_id?: string | null;
    title?: string | null;
    archived?: boolean;
  };
};
export function actionTarget(entry: ConversationActionSource): ConversationActionTarget {
  return {
    kind: 'agent',
    routeId: entry.id,
    conversationId: entry.id,
    projectId: entry.value.project_id,
    checkoutId: entry.value.checkout_id ?? null,
    title: entry.value.title || tr('新会话', 'New conversation'),
    archived: entry.value.archived,
  };
}
/** A folder's "+" in another project switches project first, then opens the new-conversation dialog there. */
export { PENDING_NEW } from '../lib-scratch.ts';
export const chatFocus = (id: string | null) => !!id && id.startsWith('chat-');


export function mergeConversations<T extends { id: string; created_at: string; revision: number }>(
  first: T[],
  older: T[],
) {
  const byId = new Map(older.map((item) => [item.id, item]));
  first.forEach((item) => {
    if ((byId.get(item.id)?.revision ?? 0) <= item.revision) byId.set(item.id, item);
  });
  return [...byId.values()].sort(
    (a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id),
  );
}
