import type { BridgeTransportProgress } from '../../mcp-bridge/src/client.ts';

export type ImageTransferActivity = {
  phase: 'transferring_images' | 'waiting_model';
  received_bytes?: number;
  total_bytes?: number;
  transfer_state?: 'receiving' | 'waiting_connection';
  tool?: 'documents_read';
};

/** One turn's concurrent image calls share a progress display. Completed calls
 * remain in the batch until the last call settles, so one completion cannot
 * hide another transfer or make the displayed byte count run backwards. */
export class ImageTransferActivities {
  private calls = new Map<string, BridgeTransportProgress>();
  private timer?: ReturnType<typeof setTimeout>;
  private lastAt = -Infinity;
  private lastState?: string;
  private closed = false;
  private readonly emit: (activity: ImageTransferActivity) => void;
  constructor(emit: (activity: ImageTransferActivity) => void) { this.emit = emit; }

  private deliver(activity: ImageTransferActivity): void {
    try { this.emit(activity); } catch { /* Progress reporting never owns tool execution. */ }
  }

  update = (value: BridgeTransportProgress): void => {
    if (this.closed || !['images_read', 'video_frames', 'documents_read', 'media_read'].includes(value.tool) ||
        !Number.isSafeInteger(value.received_bytes) || value.received_bytes < 0 ||
        value.total_bytes !== undefined && (!Number.isSafeInteger(value.total_bytes) || value.total_bytes < value.received_bytes)) return;
    const previous = this.calls.get(value.request_id);
    if (!previous && ['complete', 'failed'].includes(value.state)) return;
    this.calls.set(value.request_id, { ...value,
      received_bytes: Math.max(previous?.received_bytes ?? 0, value.received_bytes),
    });
    const active = [...this.calls.values()].filter(call => !['complete', 'failed'].includes(call.state));
    if (!active.length) {
      clearTimeout(this.timer); this.timer = undefined; this.calls.clear();
      this.lastState = undefined;
      this.deliver({ phase: 'waiting_model' });
      return;
    }
    const state = active.every(call => call.state === 'waiting_connection') ? 'waiting_connection' : 'receiving';
    if (state !== this.lastState || performance.now() - this.lastAt >= 400) this.publish();
    else if (!this.timer) {
      this.timer = setTimeout(() => { this.timer = undefined; this.publish(); }, 400 - (performance.now() - this.lastAt));
      this.timer.unref();
    }
  };

  private publish(): void {
    clearTimeout(this.timer); this.timer = undefined;
    if (this.closed || !this.calls.size) return;
    const calls = [...this.calls.values()], active = calls.filter(call => !['complete', 'failed'].includes(call.state));
    if (!active.length) return;
    const received = calls.reduce((sum, call) => sum + call.received_bytes, 0);
    const known = calls.every(call => call.total_bytes !== undefined);
    const total = calls.reduce((sum, call) => sum + (call.total_bytes ?? 0), 0);
    const state = active.every(call => call.state === 'waiting_connection') ? 'waiting_connection' : 'receiving';
    this.lastAt = performance.now(); this.lastState = state;
    this.deliver({ phase: 'transferring_images', received_bytes: received,
      ...(calls.every(call => call.tool === 'documents_read') ? { tool: 'documents_read' as const } : {}),
      ...(known ? { total_bytes: total } : {}), transfer_state: state });
  }

  close(): void {
    this.closed = true; clearTimeout(this.timer); this.timer = undefined; this.calls.clear();
  }
}
