import { CrossnodeClient, CrossnodeApiError, isIdempotentReadMethod } from '../../client/src/index.ts';
import type { RpcParams } from '../../client/src/index.ts';
import type { RpcData } from '../../client/src/types.ts';
import type { Procedure } from '../../coordinator/src/contracts.ts';
import { beginSendTiming } from './lib-send-timing.ts';
import { createStore } from './lib-store.ts';
import { chatSendPrefix, durableChatSendMethods } from '../chat-storage-contract.ts';
import {
  hasChatStorage,
  restoredChatSends,
  setChatStorageTransport,
  writeChatSend,
} from './lib-chat-storage.ts';
import { setWebSocketTransportCheck } from './lib-event-transport.ts';
import { t } from './lib-i18n.ts';

export type { Procedure };
export type Data<M extends Procedure> = RpcData<M>;
export type Params<M extends Procedure> = RpcParams<M>;

/** Same-origin owner API. No Agent capability or token ever enters this bundle. */
export const client = new CrossnodeClient();
setChatStorageTransport((key, value, signal) => client.writeChatStorage(key, value, signal));
setWebSocketTransportCheck(() => client.wsActive);

export class ApiError extends Error {
  code: string;
  requestId: string | null;
  uncertain: boolean;
  httpStatus: number | null;
  tracked: boolean;
  constructor(
    code: string,
    message: string,
    requestId: string | null,
    uncertain: boolean,
    httpStatus: number | null = null,
    tracked = false,
  ) {
    super(message);
    this.code = code;
    this.requestId = requestId;
    this.uncertain = uncertain;
    this.httpStatus = httpStatus;
    this.tracked = tracked;
  }
}

/**
 * The SDK classifies every RPC error with execution evidence: `rejected` only when the
 * backend proved no effect (or 401/403), otherwise `unknown` — including old servers that
 * send no outcome, proxies and truncated bodies. The same code can occur before or after a
 * side effect, so the outcome, not a code whitelist, decides whether a mutation is uncertain.
 */
export function toApiError(error: unknown, requestId: string | null = null, mutation = false) {
  if (error instanceof ApiError) return error;
  if (error instanceof CrossnodeApiError)
    return new ApiError(
      error.code,
      error.message,
      error.requestId,
      mutation && error.outcome !== 'rejected',
      error.httpStatus,
    );
  if (error instanceof DOMException && error.name === 'AbortError')
    return new ApiError('ABORTED', 'Request aborted.', requestId, mutation);
  // Tauri commands reject with a serialized NativeError, not an Error instance.
  if (error && typeof error === 'object' && 'code' in error && 'message' in error
    && typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{0,99}$/.test(error.code)
    && typeof error.message === 'string' && error.message.length > 0)
    return new ApiError(error.code, error.message.slice(0, 2000), requestId, mutation);
  return new ApiError(
    'RESPONSE_UNREADABLE',
    error instanceof Error ? error.message : 'Unreadable response.',
    requestId,
    mutation,
  );
}

// The startup route, project gate and split panes may all reach the same project
// before the catalogue refresh arrives. Only the first caller starts an open.
type ProjectOpening = { task: Promise<Data<'projects.open'>>; previewId: string | null };
const projectOpenings = new Map<string, ProjectOpening>();

export function openProjectOnce(projectId: string, options: { label: string } | { previewId: string | null }) {
  const pending = projectOpenings.get(projectId);
  if (pending) return pending.task;
  const params = { project_id: projectId };
  const task = ('label' in options
    ? mutate('projects.open', params, options.label)
    : client.call('projects.open', params)
  ).finally(() => projectOpenings.delete(projectId));
  projectOpenings.set(projectId, { task, previewId: 'previewId' in options ? options.previewId : null });
  return task;
}

// Some callers also use read() for one-off actions (e.g. opening an external
// editor). Only defer refreshes behind the saved project's open receipt.
const startupReads = new Set<Procedure>([
  'conversations.messages', 'projects.inspect', 'files.external_capabilities',
  'git.summary', 'workspaces.changes', 'extensions.preview',
]);

/** Read-only call. Errors are normalized; nothing is persisted. */
export async function read<M extends Procedure>(
  method: M,
  params: Params<M>,
  signal?: AbortSignal,
): Promise<Data<M>> {
  try {
    // A restored pane renders its inlined tail and editable draft immediately.
    // Its normal refresh must see the open Host. Other projects and global reads
    // are independent. Never queue a send or a mutation for later execution.
    const idempotent = isIdempotentReadMethod(method);
    if (projectOpenings.size && (idempotent || startupReads.has(method)) && params && typeof params === 'object') {
      const scope = params as { project_id?: string; conversation_id?: string };
      for (const [id, opening] of projectOpenings) {
        if (opening.previewId && (id === scope.project_id || opening.previewId === scope.conversation_id)) {
          await opening.task;
          signal?.throwIfAborted();
          break;
        }
      }
    }
    return await client.call(method, params, {
      signal,
      ...(idempotent ? { idempotentRead: true } : {}),
    });
  } catch (error) {
    throw toApiError(error, null, false);
  }
}

export interface Intent {
  requestId: string;
  method: Procedure;
  params: unknown;
  label: string;
  created_at: string;
  /** Methods carrying ephemeral secrets are kept in memory only. */
  persisted: boolean;
  scope?: { project_id?: string; team_id?: string; job_id?: string };
  error?: { code: string; message: string; at: string };
}

const INTENTS_KEY = 'crossnode.intents.v1';
/** Credentials and large binary payloads never go to localStorage. */
const SECRET_METHODS = new Set<Procedure>([
  'system.minimax_plan_quota.set',
  'nodes.connect',
  'nodes.onboarding.start',
  // Node share bundles may carry an encrypted SSH password, passphrase, or private credentials.
  'nodes.share.export',
  'nodes.share.preview',
  'nodes.share.import',
  'connections.start',
  'connections.retry',
  // A website URL can carry a short-lived login code or signed query parameter.
  'task_browsers.open',
  'task_browsers.open_file',
  // Native questions may explicitly request a secret answer.
  'questions.answer',
  'questions.respond',
  // Skill sources may contain signed download parameters. Keep installation intents in memory.
  'skills.install',
  'skills.open_login',
  // Pasted MCP JSON may contain inline tokens before stripping. Keep in memory only.
  'extensions.parse_mcp_json',
  // Antigravity OAuth authorization code is ephemeral and must never touch localStorage.
  'agent_profiles.antigravity_login.submit',
]);
const BULKY_METHODS = new Set<Procedure>([
  'artifacts.import_image',
  'characters.import',
  'character_media.import',
  'extensions.create',
  'extensions.update',
  'extensions.import_local',
]);

const LIFECYCLE_METHODS = new Set<Procedure>([
  'conversations.purge',
  'conversations.delete',
  'conversations.archive',
  'conversations.restore',
]);
const STALE_LIFECYCLE_REJECTION_CODES = new Set([
  'CONVERSATION_BUSY',
  'VERSION_CONFLICT',
  'CONVERSATION_NOT_DELETED',
  'CONVERSATION_DELETED',
  'NOT_FOUND',
]);

function isStaleRejectedLifecycleIntent(intent: Intent): boolean {
  return Boolean(
    intent.error &&
      LIFECYCLE_METHODS.has(intent.method) &&
      STALE_LIFECYCLE_REJECTION_CODES.has(intent.error.code),
  );
}

const STALE_INTENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Only message-submission RPCs warrant durable uncertain-outcome tracking so a
 * disconnected send is neither silently dropped nor duplicated. Routine UI actions
 * (closing a task browser, toggling modes, updating settings, etc.) must never
 * trap the user in a persistent audit tray.
 */
function shouldTrackUncertainIntent(method: Procedure): boolean {
  return durableChatSendMethods.has(method);
}

function isExpiredIntent(intent: Intent): boolean {
  const ts = Date.parse(intent.error?.at ?? intent.created_at);
  return Number.isFinite(ts) && Date.now() - ts > STALE_INTENT_MAX_AGE_MS;
}

function loadIntents(): Intent[] {
  const saved = new Map<string, Intent>();
  let pruned = false;
  try {
    const raw = localStorage.getItem(INTENTS_KEY);
    const parsed = raw ? (JSON.parse(raw) as Intent[]) : [];
    if (Array.isArray(parsed)) for (const intent of parsed) {
      if (
        intent?.error &&
        shouldTrackUncertainIntent(intent.method) &&
        !isStaleRejectedLifecycleIntent(intent) &&
        !isExpiredIntent(intent)
      ) {
        saved.set(intent.requestId, intent);
      } else {
        pruned = true;
      }
    }
    if (pruned) {
      const kept = [...saved.values()].filter((intent) => intent.persisted && intent.error);
      if (kept.length) localStorage.setItem(INTENTS_KEY, JSON.stringify(kept));
      else localStorage.removeItem(INTENTS_KEY);
    }
  } catch { /* Local storage may be disabled. */ }
  for (const [key, value] of restoredChatSends()) {
    if (!value) continue;
    try {
      const intent = JSON.parse(value) as Intent;
      if (key !== chatSendPrefix + intent.requestId || !intent.persisted || !durableChatSendMethods.has(intent.method)) continue;
      if (isExpiredIntent(intent)) continue;
      saved.set(intent.requestId, {
        ...intent,
        error: saved.get(intent.requestId)?.error ?? intent.error ?? {
          code: 'TRANSPORT_UNKNOWN',
          message: t('上次发送结果未确认。请核对原请求。', 'The previous send is unconfirmed. Check the original request.'),
          at: intent.created_at,
        },
      });
    } catch { /* Ignore an unreadable saved entry. */ }
  }
  return [...saved.values()];
}

export const intents = createStore<Intent[]>(loadIntents());
intents.subscribe(() => {
  try {
    localStorage.setItem(
      INTENTS_KEY,
      JSON.stringify(intents.get().filter((intent) => intent.persisted && intent.error)),
    );
  } catch {
    /* storage full or disabled: intents remain in memory for this tab */
  }
});

function upsert(intent: Intent) {
  intents.set([...intents.get().filter((i) => i.requestId !== intent.requestId), intent]);
}
export function forgetIntent(requestId: string) {
  const current = intents.get();
  const intent = current.find(i => i.requestId === requestId);
  intents.set(current.filter(i => i.requestId !== requestId));
  if (intent?.persisted && durableChatSendMethods.has(intent.method))
    void writeChatSend(requestId, null).catch(() => { /* Retain the receipt for reconciliation after restart. */ });
}

async function send(intent: Intent) {
  const timing = intent.method === 'conversations.send'
    ? beginSendTiming((intent.params as Params<'conversations.send'>).id) : undefined;
  const durable = hasChatStorage && intent.persisted && durableChatSendMethods.has(intent.method);
  if (durable) {
    try {
      await writeChatSend(intent.requestId, JSON.stringify(intent));
      if (timing) timing.storage = Math.round(performance.now() - timing.started);
    } catch {
      throw new ApiError('CHAT_STORAGE_UNAVAILABLE',
        t('无法保存原请求编号，消息尚未发送。请稍后重试。', 'The original request ID could not be saved. The message was not sent. Try again shortly.'),
        intent.requestId, false);
    }
  }
  upsert(intent);
  const signal = intent.method === 'conversations.send' ? AbortSignal.timeout(20_000) : undefined;
  try {
    const data = await client.call(intent.method, intent.params as never, {
      requestId: intent.requestId,
      signal,
    });
    if (timing) timing.receipt = Math.round(performance.now() - timing.started);
    forgetIntent(intent.requestId);
    return data;
  } catch (error) {
    const original = toApiError(error, intent.requestId, true);
    const failure = signal?.aborted && original.uncertain
      ? new ApiError('SEND_CONFIRMATION_TIMEOUT',
        t('等待发送确认超时，消息可能已被接收。', 'Waiting for send confirmation timed out. The message may have been received.'),
        intent.requestId, true)
      : original;
    const tracked = failure.uncertain && shouldTrackUncertainIntent(intent.method);
    if (tracked) {
      failure.tracked = true;
      upsert({
        ...intent,
        error: { code: failure.code, message: failure.message, at: new Date().toISOString() },
      });
    } else forgetIntent(intent.requestId);
    throw failure;
  }
}

/**
 * One user decision = one request ID. If the outcome is uncertain the intent stays in the
 * tray with its original ID and params; replaying it never mints a new ID or idempotency key.
 */
export function mutate<M extends Procedure>(
  method: M,
  params: Params<M>,
  label: string,
  scope?: Intent['scope'],
): Promise<Data<M>> {
  const inMemory = SECRET_METHODS.has(method) || BULKY_METHODS.has(method);
  return send({
    requestId: crypto.randomUUID(),
    method,
    params: inMemory ? params : JSON.parse(JSON.stringify(params)),
    label,
    created_at: new Date().toISOString(),
    persisted: !inMemory,
    scope,
  }) as Promise<Data<M>>;
}

export function replayIntent(intent: Intent) {
  return send({ ...intent, error: undefined });
}

/** IDs accepted by the backend grammar ^[a-zA-Z0-9_-]{1,100}$ */
export function newId(prefix: string) {
  return prefix + '-' + crypto.randomUUID().replaceAll('-', '').slice(0, 16);
}
export const ID_PATTERN = /^[a-zA-Z0-9_-]{1,100}$/;

type ToolEnvelope = { execution_node_id: string; workspace_id: string; data: unknown };

/** Owner-plane tool read on the project's execution node (never an Agent capability). */
export async function ownerTool(
  projectId: string,
  tool: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ToolEnvelope> {
  return read(
    'tools.invoke',
    {
      project_id: projectId,
      request: { protocol_version: '0.1', tool: tool as never, arguments: args },
    },
    signal,
  ) as Promise<ToolEnvelope>;
}

/** Owner-plane tool mutation: tracked as an intent with its own idempotency key inside args. */
export function ownerToolMutation(
  projectId: string,
  tool: string,
  args: Record<string, unknown>,
  label: string,
) {
  return mutate(
    'tools.invoke',
    {
      project_id: projectId,
      request: { protocol_version: '0.1', tool: tool as never, arguments: args },
    },
    label,
    { project_id: projectId },
  ) as Promise<ToolEnvelope>;
}
