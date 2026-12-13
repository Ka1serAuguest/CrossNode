import type { StartupEvent } from './lib-agent-activity.ts';

type Notice = { kind: 'retry' | 'https'; thread: string; turn?: string; sizeLimit?: boolean };
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? value as Record<string, unknown> : {};

/** Use only native notifications. A long gap, a tool error or quoted text is not a reconnect. */
export function codexTransportNotice(event: Pick<StartupEvent, 'kind' | 'payload'>): Notice | null {
  if (event.kind !== 'native.event') return null;
  const native = record(record(event.payload).native);
  if (native.method !== 'error' && native.method !== 'warning') return null;
  const params = record(native.params);
  const thread = params.threadId;
  if (typeof thread !== 'string' || !thread) return null;
  if (native.method === 'warning') {
    // The selected CLI has no structured fallback notification. Match only its explicit warning.
    return typeof params.message === 'string' && params.message.startsWith('Falling back from WebSockets to HTTPS transport.')
      ? { kind: 'https', thread, sizeLimit: params.message.endsWith("websocket request exceeds the peer's message size limit") }
      : null;
  }
  const info = record(record(params.error).codexErrorInfo);
  return params.willRetry === true && Object.hasOwn(info, 'responseStreamDisconnected') &&
    typeof params.turnId === 'string' && params.turnId
    ? { kind: 'retry', thread, turn: params.turnId } : null;
}
