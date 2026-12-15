import type { z } from 'zod';
import type { procedures, Procedure } from '../../coordinator/src/contracts.ts';
import type { RpcData } from './types.ts';
import type { StreamEvent, SessionEvent } from './types.ts';
import { EventMuxClient } from './mux.ts';
import type { MuxChannelSpec } from './mux.ts';
import { WorkbenchWsClient, WsFallbackError } from './ws.ts';
import type { WorkbenchWsClientOptions, WsTransportStats } from './ws.ts';
export { EventMuxClient } from './mux.ts';
export type { MuxChannelSource, MuxChannelSpec } from './mux.ts';
export { WorkbenchWsClient, WsFallbackError } from './ws.ts';
export type { WorkbenchWsClientOptions, WsTransportStats } from './ws.ts';
export type {
  RpcData,
  ProjectSummary,
  Session,
  Task,
  Artifact,
  Node,
  WorkspaceSnapshot,
  Event,
  StreamEvent,
  SessionEvent,
  Conversation,
  ConversationAgentEndpointSummary,
  ConversationAgentHandoffMeta,
  ConversationHandoffSummary,
  ConversationPreparedHandoff,
  ConversationTurn,
  CcCompactSection,
  PostCompactRecoveryInfo,
  SwarmProfileBadgeSummary,
  BackgroundTaskAction,
  BackgroundTaskCategory,
  BackgroundTaskItem,
  BackgroundTaskNavigation,
  BackgroundTaskStatus,
  BackgroundTaskStopResult,
  BackgroundTasksListResult,
  HistoryDocumentResult,
  HistorySearchHit,
  HistorySearchResult,
  HistorySourceKind,
  MemoryDeleteResult,
  MemoryEntryRecord,
  MemoryPromoteSwarmDecisionsResult,
  MemoryRevertResult,
  MemoryRevisionAction,
  MemoryRevisionRecord,
  MemoryScopeKind,
  MemorySourceKind,
  MemoryStatus,
  MemoryStatusChangeResult,
  MemoryUpsertResult,
} from './types.ts';
export type RpcParams<M extends Procedure> = z.input<(typeof procedures)[M]>;
export type { DashboardSnapshot, DashboardContext, DashboardQuota, DashboardSpeed } from '../../contracts/src/dashboard.ts';
export type RpcResult<T> = { api_version: '1'; request_id: string; ok: true; data: T };
export class CrossnodeApiError extends Error {
  code: string;
  requestId: string;
  httpStatus: number | null;
  outcome: 'unknown' | 'rejected';
  constructor(
    code: string,
    message: string,
    requestId: string,
    httpStatus: number | null = null,
    outcome: 'unknown' | 'rejected' = 'unknown',
  ) {
    super(message);
    this.code = code;
    this.requestId = requestId;
    this.httpStatus = httpStatus;
    this.outcome = outcome;
  }
}
export type StreamMetadata = { epoch: string | null; last_sequence: number | null };
export type StreamReset = {
  sequence: number;
  kind: 'stream.reset';
  epoch: string;
  payload: { reason: string; previous_cursor: number };
  created_at: string;
};
export type StreamOptions = {
  epoch?: string;
  onReset?: (event: StreamReset) => void;
  /** Scheduled lease rotation: reconnect immediately instead of treating it as a failure. */
  onRotate?: () => void;
};
type ErrorOutcome = CrossnodeApiError['outcome'];
function confirmedOutcome(value: unknown, requestId: string): ErrorOutcome | undefined {
  if (!value || typeof value !== 'object') return;
  const envelope = value as Record<string, unknown>;
  if (envelope.api_version !== '1' || envelope.request_id !== requestId || envelope.ok !== false)
    return;
  const error = errorFields(value);
  return error?.code ? error.outcome : undefined;
}
async function responseError(response: Response, requestId: string): Promise<never> {
  let error: { code?: string; message?: string } | undefined;
  let outcome: ErrorOutcome | undefined;
  try {
    const value: unknown = await response.json();
    error = errorFields(value);
    outcome = confirmedOutcome(value, requestId);
  } catch {}
  throw new CrossnodeApiError(
    error?.code ??
      (response.status === 401
        ? 'AUTH_REQUIRED'
        : response.status === 403
          ? 'SCOPE_DENIED'
          : 'HTTP_ERROR'),
    error?.message ?? 'The server did not return a successful API response.',
    requestId,
    response.status,
    outcome ?? ([401, 403].includes(response.status) ? 'rejected' : 'unknown'),
  );
}
function errorFields(
  value: unknown,
): { code?: string; message?: string; outcome?: ErrorOutcome } | undefined {
  if (!value || typeof value !== 'object') return;
  const raw = (value as Record<string, unknown>).error;
  if (!raw || typeof raw !== 'object') return;
  const error = raw as Record<string, unknown>;
  return {
    code:
      typeof error.code === 'string' && error.code.length > 0 && error.code.length <= 100
        ? error.code
        : undefined,
    message: typeof error.message === 'string' ? error.message.slice(0, 2000) : undefined,
    outcome:
      error.outcome === 'unknown' || error.outcome === 'rejected' ? error.outcome : undefined,
  };
}
function parseRpcEnvelope<T>(value: unknown, requestId: string, httpStatus: number): T {
  if (
    !value ||
    typeof value !== 'object' ||
    typeof (value as Record<string, unknown>).ok !== 'boolean' ||
    ((value as Record<string, unknown>).ok === true &&
      ((value as Record<string, unknown>).api_version !== '1' ||
        (value as Record<string, unknown>).request_id !== requestId ||
        !Object.hasOwn(value, 'data')))
  ) {
    throw new CrossnodeApiError(
      'INVALID_RESPONSE',
      'The response does not match this API request.',
      requestId,
      httpStatus,
    );
  }
  const envelope = value as Record<string, unknown>;
  if (httpStatus < 200 || httpStatus >= 300 || envelope.ok === false) {
    const error = errorFields(value);
    throw new CrossnodeApiError(
      error?.code ??
        (httpStatus === 401
          ? 'AUTH_REQUIRED'
          : httpStatus === 403
            ? 'SCOPE_DENIED'
            : httpStatus >= 400
              ? 'HTTP_ERROR'
              : 'INVALID_RESPONSE'),
      error?.message ?? 'Request failed without valid API error details',
      requestId,
      httpStatus,
      confirmedOutcome(value, requestId) ?? ([401, 403].includes(httpStatus) ? 'rejected' : 'unknown'),
    );
  }
  return (value as RpcResult<T>).data;
}

const WS_LARGE_PAYLOAD_METHODS = new Set<string>([
  'artifacts.import_file',
  'character_media.import',
]);
const WS_MAX_RPC_PARAMS_CHARS = 512 * 1024;

const IDEMPOTENT_READ_EXACT = new Set<Procedure>([
  'system.capabilities',
  'system.diagnostics',
  'system.events',
  'projections.thread_shells',
  'projections.unread_summary',
  'events.state',
  'trash.count',
  'conversations.metadata',
  'conversations.interjections',
  'teams.presence',
  'teams.jobs',
  'teams.get_job',
  'teams.messages',
  'teams.chat',
  'teams.interjections',
  'teams.reports',
  'teams.reviews',
  'teams.events',
  'skills.installs',
  'skills.install_status',
  'character_animations.catalogue',
  'character_media.import_status',
  'character_bindings.resolve',
  'agent_profiles.models',
  'agent_profiles.controls',
  'agent_profiles.account',
]);

/**
 * Strictly side-effect-free read RPCs that are safe to replay over HTTP `/rpc`
 * if an in-flight WebSocket connection drops mid-request.
 */
export function isIdempotentReadMethod(method: Procedure): boolean {
  if (IDEMPOTENT_READ_EXACT.has(method)) return true;
  if (
    (method.startsWith('dashboard.') && method !== 'dashboard.quota.consume_reset_credit') ||
    method.startsWith('usage.') ||
    method.startsWith('history.')
  ) {
    return true;
  }
  return /\.(list|list_deleted|list_archived|get|history|revisions|snapshot|status|changes_summary|changes_detail|board_read)$/.test(
    method,
  );
}

export type CrossnodeClientOptions = {
  /** Force-enable or disable SSE stream multiplexing over `/api/v1/events/mux`. */
  multiplex?: boolean;
  /** Transport mode: 'auto' (WS when advertised by page meta), 'ws' (force WS), or 'http' (force HTTP). */
  transport?: 'auto' | 'ws' | 'http';
  /** Optional WebSocket transport tuning. */
  wsOptions?: WorkbenchWsClientOptions;
};

/** Same-origin owner API. Authentication is an HttpOnly cookie; no Agent token enters JS. */
export class CrossnodeClient {
  base: string;
  private readonly explicitMultiplex?: boolean;
  private readonly transportMode: 'auto' | 'ws' | 'http';
  private readonly wsOptions?: WorkbenchWsClientOptions;
  private muxClient?: EventMuxClient;
  private wsClient?: WorkbenchWsClient;
  constructor(base = '/api/v1', options: CrossnodeClientOptions = {}) {
    this.base = base.replace(/\/$/, '');
    this.explicitMultiplex = options.multiplex;
    this.transportMode = options.transport ?? 'auto';
    this.wsOptions = options.wsOptions;
  }
  get multiplexed(): boolean {
    if (this.explicitMultiplex !== undefined) return this.explicitMultiplex;
    return (
      typeof document !== 'undefined' &&
      document.querySelector('meta[name="crossnode-events-mux"]')?.getAttribute('content') === '1'
    );
  }
  get muxStats() {
    return this.muxClient?.stats ?? { connectionsOpened: 0, subscribePosts: 0, unsubscribePosts: 0 };
  }
  private get wsEnabled(): boolean {
    if (this.transportMode === 'http') return false;
    if (this.transportMode === 'ws') return true;
    return (
      typeof WebSocket === 'function' &&
      typeof document !== 'undefined' &&
      document.querySelector('meta[name="crossnode-ws-transport"]')?.getAttribute('content') === '1'
    );
  }
  get wsActive(): boolean {
    return this.wsEnabled && (this.wsClient?.isAvailable() ?? true);
  }
  get wsStats(): WsTransportStats {
    return (
      this.wsClient?.stats ?? {
        connectionsOpened: 0,
        rpcCount: 0,
        chatStorageCount: 0,
        eventSubscribes: 0,
        eventUnsubscribes: 0,
        fallbackCount: 0,
        connected: false,
      }
    );
  }
  close(): void {
    this.wsClient?.close();
  }
  private mux() {
    this.muxClient ??= new EventMuxClient(this.base);
    return this.muxClient;
  }
  private ws() {
    this.wsClient ??= new WorkbenchWsClient(this.base, this.wsOptions);
    return this.wsClient;
  }
  async call<M extends Procedure, T = RpcData<M>>(
    method: M,
    params: RpcParams<M>,
    options: { requestId?: string; signal?: AbortSignal; idempotentRead?: boolean } = {},
  ): Promise<T> {
    const requestId = options.requestId ?? crypto.randomUUID();
    if (this.wsEnabled) {
      const bypassWs =
        WS_LARGE_PAYLOAD_METHODS.has(method) ||
        (params !== undefined && JSON.stringify(params).length > WS_MAX_RPC_PARAMS_CHARS);
      if (!bypassWs) {
        if (this.wsClient && !this.wsClient.isAvailable()) {
          this.wsClient.recordFallback();
        } else {
          try {
            const { status, payload } = await this.ws().call(
              method,
              params,
              requestId,
              options.signal,
            );
            return parseRpcEnvelope<T>(payload, requestId, status);
          } catch (error) {
            const retryableReadDrop =
              options.idempotentRead === true &&
              !options.signal?.aborted &&
              error instanceof CrossnodeApiError &&
              error.code === 'TRANSPORT_UNKNOWN';
            if (!(error instanceof WsFallbackError) && !retryableReadDrop) throw error;
            this.wsClient?.recordFallback();
          }
        }
      }
    }
    let response: Response;
    try {
      response = await fetch(this.base + '/rpc', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Crossnode-Control': '1' },
        body: JSON.stringify({ api_version: '1', request_id: requestId, method, params }),
        signal: options.signal,
        redirect: 'error',
      });
    } catch {
      throw new CrossnodeApiError(
        'TRANSPORT_UNKNOWN',
        'No confirmed response. Query current state or reuse the same request ID; do not blindly retry a mutation.',
        requestId,
      );
    }
    if (!response.ok) return responseError(response, requestId);
    let value: unknown;
    try {
      value = await response.json();
    } catch {
      throw new CrossnodeApiError(
        'INVALID_RESPONSE',
        'The response is not valid API JSON. Query the original request before repeating an action.',
        requestId,
        response.status,
      );
    }
    return parseRpcEnvelope<T>(value, requestId, response.status);
  }
  async writeChatStorage(
    key: string,
    value: string | null,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.wsEnabled) {
      if (this.wsClient && !this.wsClient.isAvailable()) {
        this.wsClient.recordFallback();
      } else {
        try {
          await this.ws().writeChatStorage(key, value, signal);
          return;
        } catch (error) {
          if (!(error instanceof WsFallbackError)) throw error;
          this.wsClient?.recordFallback();
        }
      }
    }
    const response = await fetch(this.base + '/chat-storage', {
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'X-Crossnode-Control': '1' },
      body: JSON.stringify({ key, value }),
      signal,
    });
    if (!response.ok) throw new Error('Chat storage write failed');
  }
  private async *subscribeEvents<T>(
    spec: Omit<MuxChannelSpec, 'id'>,
    httpUrl: string,
    signal?: AbortSignal,
    onOpen?: (metadata: StreamMetadata) => void,
    options: StreamOptions = {},
  ): AsyncGenerator<T> {
    if (this.wsEnabled) {
      if (this.wsClient && !this.wsClient.isAvailable()) {
        this.wsClient.recordFallback();
      } else {
        try {
          yield* this.ws().subscribe<T>(spec, signal, onOpen, options);
          return;
        } catch (error) {
          if (!(error instanceof WsFallbackError)) throw error;
          this.wsClient?.recordFallback();
        }
      }
    }
    if (this.multiplexed) {
      yield* this.mux().subscribe<T>(spec, signal, onOpen, options);
      return;
    }
    yield* this.stream<T>(httpUrl, signal, onOpen, options);
  }
  events(
    projectId: string,
    after = 0,
    signal?: AbortSignal,
    onOpen?: (metadata: StreamMetadata) => void,
    options: StreamOptions = {},
  ): AsyncGenerator<StreamEvent> {
    return this.subscribeEvents<StreamEvent>(
      { source: 'project', target: projectId, after, ...(options.epoch ? { epoch: options.epoch } : {}) },
      '/events?project_id=' + encodeURIComponent(projectId) + '&after=' + after,
      signal,
      onOpen,
      options,
    );
  }
  managementEvents(
    after = 0,
    signal?: AbortSignal,
    onOpen?: (metadata: StreamMetadata) => void,
    options: StreamOptions = {},
  ) {
    return this.subscribeEvents<import('./types.ts').Event>(
      { source: 'system', after, ...(options.epoch ? { epoch: options.epoch } : {}) },
      '/system-events?after=' + after,
      signal,
      onOpen,
      options,
    );
  }
  teamEvents(
    teamId: string,
    after = 0,
    signal?: AbortSignal,
    onOpen?: (metadata: StreamMetadata) => void,
    options: StreamOptions = {},
  ) {
    return this.subscribeEvents<import('../../teams/src/contracts.ts').TeamEvent>(
      { source: 'team', target: teamId, after, ...(options.epoch ? { epoch: options.epoch } : {}) },
      '/team-events?team_id=' + encodeURIComponent(teamId) + '&after=' + after,
      signal,
      onOpen,
      options,
    );
  }
  connectionEvents(
    after = 0,
    signal?: AbortSignal,
    onOpen?: (metadata: StreamMetadata) => void,
    connectionId?: string,
    options: StreamOptions = {},
  ) {
    return this.subscribeEvents<
      import('../../connection-service/src/protocol.ts').ConnectionServiceResults['connections.events']['events'][number]
    >(
      {
        source: 'connection',
        ...(connectionId ? { target: connectionId } : {}),
        after,
        ...(options.epoch ? { epoch: options.epoch } : {}),
      },
      '/connection-events?after=' +
        after +
        (connectionId ? '&connection_id=' + encodeURIComponent(connectionId) : ''),
      signal,
      onOpen,
      options,
    );
  }
  sessionEvents(
    sessionId: string,
    after = 0,
    signal?: AbortSignal,
    onOpen?: (metadata: StreamMetadata) => void,
    options: StreamOptions = {},
  ): AsyncGenerator<SessionEvent> {
    return this.subscribeEvents<SessionEvent>(
      { source: 'session', target: sessionId, after, ...(options.epoch ? { epoch: options.epoch } : {}) },
      '/session-events?session_id=' + encodeURIComponent(sessionId) + '&after=' + after,
      signal,
      onOpen,
      options,
    );
  }
  private async *stream<T>(
    url: string,
    signal?: AbortSignal,
    onOpen?: (metadata: StreamMetadata) => void,
    options: StreamOptions = {},
  ): AsyncGenerator<T> {
    const requestId = crypto.randomUUID();
    let response: Response;
    try {
      response = await fetch(
        this.base + url + (options.epoch ? '&epoch=' + encodeURIComponent(options.epoch) : ''),
        {
          headers: { 'X-Crossnode-Control': '1' },
          credentials: 'same-origin',
          signal,
          redirect: 'error',
        },
      );
    } catch {
      throw new CrossnodeApiError(
        'TRANSPORT_UNKNOWN',
        'Event stream connection failed.',
        requestId,
      );
    }
    if (!response.ok) return responseError(response, requestId);
    if (!response.body || !response.headers.get('content-type')?.startsWith('text/event-stream'))
      throw new CrossnodeApiError(
        'INVALID_EVENT_STREAM',
        'Expected an event stream response.',
        requestId,
        response.status,
      );
    onOpen?.({
      epoch: response.headers.get('X-Crossnode-Event-Epoch'),
      last_sequence: response.headers.has('X-Crossnode-Event-Last')
        ? Number(response.headers.get('X-Crossnode-Event-Last'))
        : null,
    });
    const reader = response.body.getReader(),
      decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > 2 * 1024 * 1024)
          throw new CrossnodeApiError(
            'INVALID_EVENT_STREAM',
            'Event frame exceeds the supported bound.',
            requestId,
            response.status,
          );
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = frame.split('\n').find((line) => line.startsWith('data: '));
          if (data) {
            let event: any;
            try {
              event = JSON.parse(data.slice(6));
            } catch {
              throw new CrossnodeApiError(
                'INVALID_EVENT_STREAM',
                'Invalid event JSON.',
                requestId,
                response.status,
              );
            }
            if (event.kind === 'stream.reset') {
              if (options.onReset) options.onReset(event);
              else
                throw new CrossnodeApiError(
                  'EVENT_STREAM_RESET',
                  'Event history changed. Clear the saved cursor and reload this view.',
                  requestId,
                  response.status,
                );
            } else yield event;
          }
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}
