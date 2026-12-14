import { fileBase64 } from './lib-chat-attachments.ts';
import { t as tr, useLocale } from './lib-i18n.ts';
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { client, newId, read, toApiError, type Data } from './lib-api.ts';
import { Button } from './ui-kit.tsx';
import { providerLabel } from './lib-labels.ts';
import {
  appendBrowserInput, browserAddress, browserButton, browserKey, browserPoint, browserRectToCanvas, browserWheel,
  type BrowserInput, type BrowserImageGeometry, type CapturedBrowserInput,
} from './lib-browser-input.ts';
import type { BrowserPopupNotice, BrowserPreviewProvenance } from './lib-browser-diagnostics.ts';
import {
  attachBrowserElementToDraft,
  formatPickedElementDraft,
  type PickedElement,
} from './lib-browser-element-draft.ts';
import type { ChatAttachment } from './lib-chat-attachments.ts';
import {
  BrowserElementPickBar,
  BrowserFailureBanner,
  BrowserModeBadge,
  BrowserPopupBanner,
  BrowserUploadGrantPills, BrowserToolbar,
  BrowserViewportPresets,
  handleBrowserPaneShortcut,
  type BrowserControlMode,
} from './ui-browser-toolbar.tsx';
import {
  BrowserStreamRequests,
  browserDeviceScale,
  browserViewportTarget,
  decodeBrowserBinaryFrame,
  formatBrowserStreamSize,
  matchBrowserViewportPreset,
  MAX_BROWSER_FRAME_BYTES,
  viaBrowserStream,
  type BrowserViewportPresetId,
} from './lib-browser-stream.ts';

export type TaskBrowserTarget = { kind: 'conversation' | 'team_conversation'; id: string };
export type TaskBrowserBase = { project_id: string; target: TaskBrowserTarget };
type LiveState = Data<'task_browsers.state'>;
type Frame = BrowserImageGeometry & {
  type: 'frame'; sequence: number; viewport_epoch: number; page_revision: number;
  /** Legacy text frames carry base64; binary stream frames carry the raw image bytes. */
  data?: string;
  bytes?: Uint8Array<ArrayBuffer>;
  mime_type?: 'image/jpeg' | 'image/png';
  state?: LiveState;
};
type BrowserStreamMessage = {
  type?: unknown;
  error?: { message?: unknown };
  state?: LiveState;
  data?: unknown;
  width?: unknown;
  height?: unknown;
  mime_type?: unknown;
  viewport_width?: unknown;
  viewport_height?: unknown;
};

function sameLiveState(a: LiveState, b: LiveState): boolean {
  if (
    a.browser_id !== b.browser_id ||
    a.mode !== b.mode ||
    a.control_epoch !== b.control_epoch ||
    a.owner_id !== b.owner_id ||
    a.owner_control_mode !== b.owner_control_mode ||
    a.controller_session_id !== b.controller_session_id ||
    a.page_revision !== b.page_revision ||
    a.viewport_epoch !== b.viewport_epoch ||
    a.width !== b.width ||
    a.height !== b.height ||
    a.device_scale_factor !== b.device_scale_factor ||
    a.title !== b.title ||
    a.url !== b.url ||
    a.display_url !== b.display_url ||
    a.forward_disconnected !== b.forward_disconnected ||
    a.streaming !== b.streaming ||
    a.watchers !== b.watchers ||
    a.closed !== b.closed ||
    a.can_go_back !== b.can_go_back ||
    a.can_go_forward !== b.can_go_forward ||
    a.loading !== b.loading ||
    a.load_phase !== b.load_phase ||
    a.navigation_id !== b.navigation_id
  ) return false;
  if (
    a.last_error?.at !== b.last_error?.at ||
    a.last_error?.category !== b.last_error?.category ||
    a.last_error?.message !== b.last_error?.message
  ) return false;
  if (a.popup_notice?.id !== b.popup_notice?.id) return false;
  if (
    a.capabilities?.stop !== b.capabilities?.stop ||
    a.capabilities?.navigation_state !== b.capabilities?.navigation_state ||
    a.capabilities?.element_picker !== b.capabilities?.element_picker
  ) return false;
  if (
    a.picker?.active !== b.picker?.active ||
    a.picker?.picked?.pick_id !== b.picker?.picked?.pick_id
  ) return false;
  return true;
}

function message(error: unknown) {
  const value = toApiError(error);
  const friendly: Record<string, string> = {
    AUTH_REQUIRED: tr("请重新打开工作台", "Reopen the workbench"),
    BROWSER_CONTROL_DENIED: tr("页面状态已变化，请重新操作", "Page state changed. Try again."),
    BROWSER_CONTROL_CHANGED: tr("页面状态已变化，请重新操作", "Page state changed. Try again."),
    BROWSER_VIEWPORT_CHANGED: tr("页面尺寸已变化，请重新操作", "Page size changed. Try again."),
    BROWSER_FRAME_STALE: tr("页面已变化，请重新操作", "Page changed. Try again."),
    SCOPE_DENIED: tr("当前页面不可访问该地址", "This page cannot access that address"),
    NOT_FOUND: tr("浏览器已关闭", "Browser closed"),
    BROWSER_STREAM_LOST: tr("连接中断，输入结果未确认，请查看页面后再操作", "Connection lost before the input was confirmed. Check the page before continuing."),
    BROWSER_STREAM_UNAVAILABLE: tr("浏览器画面连接已断开", "Browser display disconnected"),
  };
  return friendly[value.code] ?? value.message;
}

/** A live view of the exact Page used by Agent tools. No target page executes in the owner document. */
export function LiveBrowser({
  base,
  browserId,
  initialState,
  stageAppMode,
  appWindow = false,
  appUrlOpen = false,
  agentEnabled = true,
  opening = false,
  active = true,
  source = 'web',
  preview,
  dismissedPopupIds,
  onDismissPopupNotice,
  onPopupNotice,
  onOpenTerminal,
  onOpenPublicTab,
}: {
  base: TaskBrowserBase;
  browserId: string;
  initialState: LiveState | null;
  stageAppMode?: boolean;
  /** App-window presentation: the stage draws a 28px desktop titlebar, so the browser chrome collapses. */
  appWindow?: boolean;
  /** The titlebar's `URL` pill is open, so the full address/navigation chrome returns for inspection. */
  appUrlOpen?: boolean;
  agentEnabled?: boolean;
  active?: boolean;
  opening?: boolean;
  source?: 'web' | 'service' | 'local';
  preview?: BrowserPreviewProvenance;
  dismissedPopupIds?: Set<string>;
  onDismissPopupNotice?: (id: string) => void;
  onPopupNotice?: (notice: BrowserPopupNotice) => void;
  onOpenTerminal?: () => void;
  onOpenPublicTab?: (url: string) => void;
}) {
  useLocale();
  const [ownerId] = useState(() => newId('browser-viewer'));
  const [state, setState] = useState<LiveState | null>(initialState);
  const stateRef = useRef(state);
  const [phase, setPhase] = useState<'connecting' | 'live' | 'disconnected'>('connecting');
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [pageVisible, setPageVisible] = useState(document.visibilityState === 'visible');
  const [address, setAddress] = useState(initialState?.display_url ?? initialState?.url ?? '');
  const [addressEditing, setAddressEditing] = useState(false);
  const [controllerName, setControllerName] = useState('Agent');
  const [localLoading, setLocalLoading] = useState(false);
  const [dismissedFailureAt, setDismissedFailureAt] = useState('');
  const [localDismissedPopups, setLocalDismissedPopups] = useState<Set<string>>(() => new Set());
  const [picking, setPicking] = useState(false);
  const [hoverHit, setHoverHit] = useState<PickedElement | null>(null);
  const [picked, setPicked] = useState<PickedElement | null>(null);
  const [includeScreenshot, setIncludeScreenshot] = useState(base.target.kind === 'conversation');
  const [pickScreenshot, setPickScreenshot] = useState<ChatAttachment | null>(null);
  const [screenshotBusy, setScreenshotBusy] = useState(false);
  const [screenshotError, setScreenshotError] = useState('');
  const [pickNotice, setPickNotice] = useState('');
  const [insertingPick, setInsertingPick] = useState(false);
  const lastHoverAtRef = useRef(0);
  const lastMoveSentAtRef = useRef(0);
  const hoverSeqRef = useRef(0);
  const activePickIdRef = useRef('');
  const pickScopeRef = useRef(`${base.project_id}:${base.target.kind}:${base.target.id}:${browserId}`);
  const pickingRef = useRef(picking);
  pickingRef.current = picking;
  const pickGestureDownRef = useRef(false);
  const localNavStartedAtIdRef = useRef<number | null>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const keyboard = useRef<HTMLTextAreaElement>(null);
  const addressInput = useRef<HTMLInputElement>(null);
  const lastFrame = useRef<Frame | null>(null);
  const alive = useRef(true);
  const frameSession = useRef(0);
  const sequence = useRef(0);
  const queue = useRef<CapturedBrowserInput[]>([]);
  const pumping = useRef(false);
  const blocked = useRef(false);
  const pressedKeys = useRef(new Set<string>());
  const pointerDown = useRef(false);
  const composing = useRef(false);
  const compositionEnd = useRef<{ text: string; at: number } | null>(null);
  const params = { ...base, browser_id: browserId };
  const paramsRef = useRef(params);
  paramsRef.current = params;
  const onPopupNoticeRef = useRef(onPopupNotice);
  onPopupNoticeRef.current = onPopupNotice;
  /** Open full-duplex stream socket (null while connecting, on HTTP fallback, or closed). */
  const wsRef = useRef<WebSocket | null>(null);
  const wsRequests = useRef<BrowserStreamRequests | null>(null);
  if (!wsRequests.current) wsRequests.current = new BrowserStreamRequests();
  const [viewportMode, setViewportMode] = useState<BrowserViewportPresetId>(
    () => stageAppMode !== undefined ? 'fit' : matchBrowserViewportPreset(initialState?.width, initialState?.height) ?? 'fit',
  );
  const viewportModeRef = useRef(viewportMode);
  viewportModeRef.current = viewportMode;
  const renderedBrowserIdRef = useRef<string | null>(null);
  const inFlightViewportRef = useRef<string | null>(null);

  /** Control requests are idempotent per owner/epoch, so a lost stream ack may be retried over HTTP. */
  const callControl = useCallback(
    (action: 'take' | 'return' | 'disconnect', extra: { automatic?: boolean; control_epoch?: number } = {}) =>
      viaBrowserStream<LiveState>(
        () => wsRequests.current!.request<LiveState>(wsRef.current, { type: 'control', action, owner_id: ownerId, ...extra }),
        () => client.call('task_browsers.control', { ...paramsRef.current, owner_id: ownerId, action, ...extra }),
        true,
      ),
    [ownerId],
  );

  const acceptState = useCallback((next: LiveState) => {
    if (!alive.current || (stateRef.current && (next.control_epoch < stateRef.current.control_epoch
      || next.viewport_epoch < stateRef.current.viewport_epoch
      || next.page_revision < stateRef.current.page_revision))) return;
    stateRef.current = next;
    setState((previous) => (previous && sameLiveState(previous, next) ? previous : next));
  }, []);
  const disconnect = useCallback(async () => {
    queue.current = [];
    pressedKeys.current.clear();
    pointerDown.current = false;
    blocked.current = true;
    const current = stateRef.current;
    if (!current || current.owner_id !== ownerId) return;
    try {
      const next = await callControl('disconnect', { control_epoch: current.control_epoch });
      if (next) acceptState(next);
    } catch { /* Input is never replayed after a lost response. */ }
  }, [ownerId, acceptState, callControl]);

  const invalidateFrameSession = useCallback(() => {
    frameSession.current += 1;
  }, []);

  useEffect(() => {
    alive.current = true;
    const onBlur = () => { void disconnect(); };
    const onFocus = () => { if (lastFrame.current) blocked.current = false; };
    const onVisibility = () => {
      const visible = document.visibilityState === 'visible';
      setPageVisible(visible);
      if (!visible) void disconnect();
    };
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      alive.current = false;
      invalidateFrameSession();
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      void disconnect();
    };
  }, [disconnect, invalidateFrameSession]);

  const shownUrl = state?.display_url || state?.url || '';
  useEffect(() => {
    if (!addressEditing && shownUrl) setAddress(shownUrl);
  }, [shownUrl, addressEditing]);
  const popupNoticeId = state?.popup_notice?.id;
  useEffect(() => {
    const notice = stateRef.current?.popup_notice;
    if (notice && popupNoticeId === notice.id) onPopupNoticeRef.current?.(notice);
  }, [popupNoticeId]);
  useEffect(() => {
    const sessionId = state?.controller_session_id;
    if (!sessionId) { setControllerName('Agent'); return; }
    const controller = new AbortController();
    void (async () => {
      const session = await read('sessions.get', { session_id: sessionId }, controller.signal);
      let name = providerLabel[session.provider] ?? 'Agent';
      const profileId = session.agent_profile?.profile_id;
      if (profileId) name = (await read('agent_profiles.get', { id: profileId }, controller.signal)).name;
      if (!controller.signal.aborted) setControllerName(name);
    })().catch(() => { if (!controller.signal.aborted) setControllerName('Agent'); });
    return () => controller.abort();
  }, [state?.controller_session_id]);

  useEffect(() => {
    if (!pageVisible || !active) return;
    const currentSession = ++frameSession.current;
    const controller = new AbortController();
    let disposed = false;
    let latest: Frame | null = null;
    let drawing = false;
    let received = false;
    let canvasViewportEpoch = -1;
    let canvasViewportWidth = 0;
    let canvasViewportHeight = 0;
    let pendingPaint: { bitmap: ImageBitmap; frame: Frame } | null = null;
    let rafId: number | null = null;
    let staleEpochSince = 0;
    let lastSyncEpoch = 0;
    setPhase('connecting');
    lastFrame.current = null;
    // Clear canvas only when switching to a different browser tab; reconnecting to the same tab
    // keeps the last painted image underneath instead of flashing blank white.
    if (renderedBrowserIdRef.current !== browserId) {
      renderedBrowserIdRef.current = browserId;
      const context = canvas.current?.getContext('2d');
      if (canvas.current && context) context.clearRect(0, 0, canvas.current.width, canvas.current.height);
    }
    const flushPaint = () => {
      rafId = null;
      const item = pendingPaint;
      pendingPaint = null;
      if (!item) return;
      const { bitmap, frame } = item;
      try {
        if (disposed || currentSession !== frameSession.current || !canvas.current) return;
        if (frame.viewport_epoch < (stateRef.current?.viewport_epoch ?? 0)) return;
        const previousRevision = lastFrame.current?.page_revision;
        const viewportSizeChanged =
          frame.viewport_width !== canvasViewportWidth ||
          frame.viewport_height !== canvasViewportHeight;
        // Reallocate backing store only on empty canvas, actual CSS viewport dimension changes,
        // or higher-resolution frames (e.g. JPEG -> HiDPI PNG). Same-size navigations keep the
        // existing backing store so they never trigger an intermediate canvas clear.
        const needsResize =
          canvas.current.width === 0 ||
          canvas.current.height === 0 ||
          viewportSizeChanged ||
          bitmap.width > canvas.current.width ||
          bitmap.height > canvas.current.height;
        if (needsResize) {
          if (canvas.current.width !== bitmap.width) canvas.current.width = bitmap.width;
          if (canvas.current.height !== bitmap.height) canvas.current.height = bitmap.height;
          canvasViewportWidth = frame.viewport_width;
          canvasViewportHeight = frame.viewport_height;
        }
        canvasViewportEpoch = frame.viewport_epoch;
        const ctx = canvas.current.getContext('2d');
        if (ctx) {
          if (bitmap.width !== canvas.current.width || bitmap.height !== canvas.current.height) {
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'low';
            ctx.drawImage(bitmap, 0, 0, canvas.current.width, canvas.current.height);
          } else {
            ctx.drawImage(bitmap, 0, 0);
          }
        }
        canvas.current.dataset.frameType = frame.mime_type ?? 'image/jpeg';
        canvas.current.dataset.frameRevision = String(frame.page_revision);
        canvas.current.dataset.frameSequence = String(frame.sequence);
        lastFrame.current = {
          ...frame,
          width: canvas.current.width,
          height: canvas.current.height,
        };
        received = true;
        blocked.current = false;
        setPhase('live');
        if (
          pickingRef.current &&
          stateRef.current &&
          frame.page_revision >= stateRef.current.page_revision &&
          previousRevision !== frame.page_revision
        ) {
          setPickNotice('');
        }
      } finally {
        bitmap.close();
      }
    };
    const draw = async () => {
      if (drawing || disposed) return;
      drawing = true;
      try {
        while (latest && !disposed) {
          const frame = latest;
          latest = null;
          let bytes: Uint8Array<ArrayBuffer>;
          if (frame.bytes) bytes = frame.bytes;
          else {
            const encoded = frame.data ?? '';
            const decode = (Uint8Array as typeof Uint8Array & { fromBase64?: (value: string) => Uint8Array<ArrayBuffer> }).fromBase64;
            if (decode) bytes = decode(encoded);
            else {
              const binary = atob(encoded);
              bytes = new Uint8Array(binary.length);
              for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
            }
          }
          const bitmap = await createImageBitmap(new Blob([bytes], { type: frame.mime_type ?? 'image/jpeg' }));
          if (disposed || currentSession !== frameSession.current || !canvas.current
            || frame.viewport_epoch < (stateRef.current?.viewport_epoch ?? 0)) {
            bitmap.close();
            continue;
          }
          if (pendingPaint) {
            pendingPaint.bitmap.close();
          }
          pendingPaint = { bitmap, frame };
          if (rafId === null) {
            rafId = requestAnimationFrame(flushPaint);
          }
        }
      } finally { drawing = false; }
    };
    const handleEvent = (raw: unknown) => {
      if (!raw || typeof raw !== 'object') throw new Error(tr("浏览器画面无效", "Invalid browser frame"));
      const event = raw as BrowserStreamMessage;
      if (event.type === 'error') {
        throw new Error(
          typeof event.error?.message === 'string' && event.error.message
            ? event.error.message
            : tr("浏览器已关闭", "Browser closed"),
        );
      }
      if (event.state) acceptState(event.state);
      if (event.type !== 'frame') return;
      if (typeof event.data !== 'string' || event.data.length > 3 * 1024 * 1024
        || !Number.isFinite(event.width) || !Number.isFinite(event.height)
        || (event.mime_type && !['image/jpeg', 'image/png'].includes(String(event.mime_type))))
        throw new Error(tr("浏览器画面无效", "Invalid browser frame"));
      queueFrame({
        ...event,
        viewport_width: event.viewport_width ?? event.state?.width ?? event.width,
        viewport_height: event.viewport_height ?? event.state?.height ?? event.height,
      } as Frame);
    };
    const queueFrame = (frame: Frame) => {
      // Only the newest pending frame is decoded; older undecoded frames are dropped.
      latest = frame;
      void draw().catch(() => {
        if (!disposed) { setError(tr("无法显示浏览器画面", "Could not display browser frame")); setPhase('disconnected'); controller.abort(); void disconnect(); }
      });
    };
    /** Zero-base64 path: `[uint32 BE headerLen][JSON header][raw image bytes]`. */
    const handleBinary = (data: ArrayBuffer) => {
      let decoded: ReturnType<typeof decodeBrowserBinaryFrame>;
      try { decoded = decodeBrowserBinaryFrame(data); }
      catch { throw new Error(tr("浏览器画面无效", "Invalid browser frame")); }
      const { header, bytes } = decoded;
      const frameState = header.state && typeof header.state === 'object' ? header.state as LiveState : undefined;
      if (frameState) acceptState(frameState);
      queueFrame({
        type: 'frame',
        sequence: header.sequence,
        viewport_epoch: header.viewport_epoch,
        page_revision: header.page_revision,
        mime_type: header.mime_type,
        width: header.width,
        height: header.height,
        viewport_width: header.viewport_width ?? frameState?.width ?? header.width,
        viewport_height: header.viewport_height ?? frameState?.height ?? header.height,
        bytes,
        ...(frameState ? { state: frameState } : {}),
      } as Frame);
    };
    const streamViaWebSocket = (httpUrl: URL): Promise<'fallback' | 'closed'> => {
      if (controller.signal.aborted || disposed) return Promise.resolve('closed');
      const wsUrl = new URL(httpUrl.toString());
      wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';
      wsUrl.searchParams.set('binary', '1');
      let ws: WebSocket;
      try {
        ws = new WebSocket(wsUrl.toString());
        ws.binaryType = 'arraybuffer';
      } catch {
        return Promise.resolve('fallback');
      }
      return new Promise<'fallback' | 'closed'>((resolve, reject) => {
        let opened = false;
        let settled = false;
        const cleanup = () => {
          clearTimeout(handshakeTimer);
          controller.signal.removeEventListener('abort', onAbort);
          ws.onopen = null;
          ws.onmessage = null;
          ws.onerror = null;
          ws.onclose = null;
          if (wsRef.current === ws) wsRef.current = null;
          // Requests written to this socket can no longer be confirmed.
          wsRequests.current?.failAll();
        };
        const fail = (err: unknown) => {
          settled = true;
          cleanup();
          try { ws.close(); } catch {}
          reject(err);
        };
        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          try { ws.close(1000, 'aborted'); } catch {}
          resolve('closed');
        };
        const handshakeTimer = setTimeout(() => {
          if (settled || opened) return;
          settled = true;
          cleanup();
          try { ws.close(); } catch {}
          resolve('fallback');
        }, 5000);
        controller.signal.addEventListener('abort', onAbort, { once: true });
        ws.onopen = () => {
          opened = true;
          clearTimeout(handshakeTimer);
          if (controller.signal.aborted || disposed) { onAbort(); return; }
          // Requests switch to this socket only after the first binary frame: binary framing and
          // full-duplex acks ship together, so an older server keeps using the HTTP RPCs.
        };
        ws.onmessage = (ev) => {
          if (settled || disposed || controller.signal.aborted) return;
          if (ev.data instanceof ArrayBuffer) {
            if (ev.data.byteLength > MAX_BROWSER_FRAME_BYTES) {
              fail(new Error(tr("浏览器画面超过接收限制", "Browser frame exceeds the receive limit")));
              return;
            }
            try {
              handleBinary(ev.data);
              if (wsRef.current !== ws) wsRef.current = ws;
            } catch (err) { fail(err); }
            return;
          }
          if (typeof ev.data !== 'string') return;
          if (ev.data.length > MAX_BROWSER_FRAME_BYTES) {
            fail(new Error(tr("浏览器画面超过接收限制", "Browser frame exceeds the receive limit")));
            return;
          }
          try {
            const parsed: unknown = JSON.parse(ev.data);
            // Request acks resolve their caller, which applies the returned state.
            if (wsRequests.current?.settle(parsed)) return;
            handleEvent(parsed);
          } catch (err) {
            fail(err);
          }
        };
        ws.onerror = () => {
          if (settled || ws.readyState !== 3) return;
          settled = true;
          cleanup();
          if (disposed || controller.signal.aborted) resolve('closed');
          else if (!opened) resolve('fallback');
          else reject(new Error(tr("浏览器画面连接已断开", "Browser display disconnected")));
        };
        ws.onclose = () => {
          if (settled) return;
          settled = true;
          cleanup();
          if (disposed || controller.signal.aborted) resolve('closed');
          else if (!opened) resolve('fallback');
          else reject(new Error(tr("浏览器画面连接已断开", "Browser display disconnected")));
        };
      });
    };
    const stream = async () => {
      const url = new URL('/api/v1/browser-stream', window.location.origin);
      url.searchParams.set('project_id', base.project_id);
      url.searchParams.set('target_kind', base.target.kind);
      url.searchParams.set('target_id', base.target.id);
      url.searchParams.set('browser_id', browserId);
      url.searchParams.set('viewer_id', ownerId);
      if (typeof WebSocket === 'function') {
        const wsOutcome = await streamViaWebSocket(url);
        if (wsOutcome !== 'fallback' || disposed || controller.signal.aborted) return;
      }
      const response = await fetch(url, {
        credentials: 'same-origin', headers: { 'X-Crossnode-Control': '1' },
        signal: controller.signal, redirect: 'error',
      });
      if (!response.ok || !response.body) {
        if (response.status === 401) throw new Error(tr("请重新打开工作台", "Reopen the workbench"));
        throw new Error(tr("浏览器画面连接失败", "Could not connect to the browser display"));
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        while (!disposed) {
          const { done, value } = await reader.read();
          if (done) throw new Error(tr("浏览器画面连接已断开", "Browser display disconnected"));
          buffer += decoder.decode(value, { stream: true });
          if (buffer.length > 4 * 1024 * 1024) throw new Error(tr("浏览器画面超过接收限制", "Browser frame exceeds the receive limit"));
          let index;
          while ((index = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, index).trim();
            buffer = buffer.slice(index + 1);
            if (!line) continue;
            handleEvent(JSON.parse(line));
          }
        }
      } finally { await reader.cancel().catch(() => {}); }
    };
    const firstFrameTimer = setTimeout(() => {
      if (!received && !disposed) {
        setError(tr("尚未收到页面画面，可重新连接", "No page frame received yet. Try reconnecting."));
        setPhase('disconnected');
        controller.abort();
        void disconnect();
      }
    }, 15000);
    // If a navigation/resize advances viewport_epoch without a matching frame arriving (e.g. a dropped
    // capture or transient CDP hiccup), gently request a fresh sync frame over the open WebSocket.
    const syncWatchdog = setInterval(() => {
      if (disposed || !received) return;
      const stateEpoch = stateRef.current?.viewport_epoch ?? 0;
      const frameEpoch = lastFrame.current?.viewport_epoch ?? 0;
      if (stateEpoch <= frameEpoch || canvasViewportEpoch >= stateEpoch) {
        staleEpochSince = 0;
        return;
      }
      const now = Date.now();
      if (!staleEpochSince) {
        staleEpochSince = now;
        return;
      }
      if (now - staleEpochSince >= 1500 && lastSyncEpoch !== stateEpoch) {
        const sock = wsRef.current;
        if (sock && sock.readyState === WebSocket.OPEN && wsRequests.current) {
          lastSyncEpoch = stateEpoch;
          void wsRequests.current.request<LiveState>(sock, { type: 'sync' })
            .then((next) => { if (next) acceptState(next); })
            .catch(() => {});
        }
      }
    }, 800);
    void stream().catch((failure) => {
      if (disposed || controller.signal.aborted) return;
      setError(message(failure));
      setPhase('disconnected');
      void disconnect();
    });
    return () => {
      disposed = true;
      latest = null;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (pendingPaint) {
        pendingPaint.bitmap.close();
        pendingPaint = null;
      }
      clearTimeout(firstFrameTimer);
      clearInterval(syncWatchdog);
      controller.abort();
      void disconnect();
    };
  }, [base.project_id, base.target.kind, base.target.id, browserId, ownerId, retry, pageVisible, active, acceptState, disconnect]);

  const refreshState = useCallback(async () => {
    try {
      const next = await read('task_browsers.state', paramsRef.current);
      if (alive.current) acceptState(next);
    } catch { /* ignore transient status read errors */ }
  }, [acceptState]);

  /** Out-of-band stop: bypasses the frontend input queue and backend serial queue. */
  const stopNavigation = useCallback(async (explicitNavId?: number) => {
    const currentNavId = explicitNavId ?? stateRef.current?.navigation_id;
    const optimisticPrePoll =
      explicitNavId === undefined &&
      localLoading &&
      localNavStartedAtIdRef.current !== null &&
      currentNavId === localNavStartedAtIdRef.current;
    queue.current = queue.current.filter((item) => item.input.type !== 'navigate' && item.input.type !== 'history');
    localNavStartedAtIdRef.current = null;
    setLocalLoading(false);
    setError('');
    try {
      const next = await client.call('task_browsers.stop', {
        ...paramsRef.current,
        owner_id: ownerId,
        ...(!optimisticPrePoll && currentNavId ? { navigation_id: currentNavId } : {}),
      });
      acceptState(next);
    } catch (failure) {
      if (alive.current) setError(message(failure));
    }
  }, [ownerId, acceptState, localLoading]);

  const inputFault = useCallback(async (failure: unknown, wasNavigation = false) => {
    const apiError = toApiError(failure);
    if (wasNavigation && apiError.code === 'BROWSER_EFFECT_UNKNOWN') {
      setLocalLoading(false);
      try {
        const fresh = await read('task_browsers.state', paramsRef.current);
        acceptState(fresh);
        if (!fresh.last_error && alive.current) setError(message(failure));
        return;
      } catch {
        // Fall through to full recovery if page state itself cannot be read.
      }
    }
    blocked.current = true;
    queue.current = [];
    setLocalLoading(false);
    setError(message(failure));
    await disconnect();
    try { acceptState(await read('task_browsers.state', paramsRef.current)); } catch {}
    if (alive.current && lastFrame.current) blocked.current = false;
  }, [disconnect, acceptState]);
  const pump = useCallback(async () => {
    if (pumping.current) return;
    pumping.current = true;
    let acquired = false;
    let currentInputType: BrowserInput['type'] | undefined;
    try {
      while (alive.current && queue.current.length && !blocked.current) {
        let current = stateRef.current;
        if (!current) { queue.current = []; break; }
        const captured = queue.current.shift()!;
        currentInputType = captured.input.type;
        const isNav = currentInputType === 'navigate' || currentInputType === 'history';
        if (isNav && alive.current) {
          localNavStartedAtIdRef.current = current.navigation_id ?? null;
          setLocalLoading(true);
          setDismissedFailureAt('');
        }
        const needsTake = !acquired || current.mode !== 'owner' || current.owner_id !== ownerId
          || current.owner_control_mode !== 'automatic';
        if (needsTake) {
          const previous = current;
          const control = await callControl('take', { automatic: true });
          if (!control) throw new Error(tr("浏览器已关闭", "Browser closed"));
          current = control;
          acceptState(current);
          acquired = true;
          if (!alive.current || blocked.current) { await disconnect(); break; }
          // A gesture observed before an Agent changed the page must never click its new target.
          if (!['navigate', 'history', 'release', 'resize'].includes(captured.input.type)
            && (previous.mode !== 'owner' || previous.owner_id !== ownerId || previous.control_epoch !== current.control_epoch)
            && captured.page_revision !== undefined && captured.page_revision !== current.page_revision)
            throw new Error(tr("页面已变化，请重新操作", "Page changed. Try again."));
        }
        const controlEpoch = current.control_epoch;
        const viewportEpoch = ['navigate', 'history', 'resize', 'release'].includes(captured.input.type)
          ? current.viewport_epoch : captured.viewport_epoch;
        const pageRevision = captured.page_revision ?? current.page_revision;
        const inputSequence = ++sequence.current;
        // Input is never replayed: a stream request that may have been delivered fails into
        // `inputFault` instead of being retried over HTTP.
        const next = await viaBrowserStream<LiveState>(
          () => wsRequests.current!.request<LiveState>(wsRef.current, {
            type: 'input',
            request: {
              owner_id: ownerId, control_epoch: controlEpoch, viewport_epoch: viewportEpoch,
              page_revision: pageRevision, input_sequence: inputSequence, input: captured.input,
            },
          }, isNav ? 50_000 : undefined),
          () => client.call('task_browsers.input', {
            ...paramsRef.current, owner_id: ownerId, control_epoch: controlEpoch,
            viewport_epoch: viewportEpoch, sequence: inputSequence, input: captured.input,
          }),
          false,
        );
        if (next) acceptState(next);
        if (isNav && alive.current) {
          localNavStartedAtIdRef.current = null;
          setLocalLoading(false);
        }
      }
    } catch (failure) {
      await inputFault(failure, currentInputType === 'navigate' || currentInputType === 'history');
    } finally {
      pumping.current = false;
      localNavStartedAtIdRef.current = null;
      if (alive.current) setLocalLoading(false);
    }
  }, [ownerId, acceptState, inputFault, disconnect, callControl]);
  const send = useCallback((input: BrowserInput) => {
    const current = stateRef.current;
    if (blocked.current || !current || !lastFrame.current) return;
    if (queue.current.length >= 96) { void inputFault(new Error(tr("输入尚未完成，请稍后重试", "Input is not complete. Try again shortly."))); return; }
    setError('');
    appendBrowserInput(queue.current, {
      input, control_epoch: current.control_epoch, viewport_epoch: current.viewport_epoch,
      page_revision: lastFrame.current.page_revision,
    });
    void pump();
  }, [pump, inputFault]);
  const sendRef = useRef(send);
  sendRef.current = send;

  // Fitting is view configuration, not a user-control lease. Merely opening a pane never pauses an Agent.
  // `fit` follows the panel's CSS size; presets pin a device size. Both stream at the screen's
  // physical pixel ratio so HiDPI panels stay sharp.
  const fitViewport = useCallback(async () => {
    if (!alive.current || document.visibilityState !== 'visible') return;
    const rect = viewport.current?.getBoundingClientRect();
    const target = browserViewportTarget(
      viewportModeRef.current,
      rect ? { width: rect.width, height: rect.height } : null,
      browserDeviceScale(window.devicePixelRatio),
    );
    if (!target) return;
    if (stageAppMode !== undefined) {
      const theme = document.documentElement.dataset.theme;
      const dark = theme === 'dark' || (theme !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
      const size = viewportModeRef.current === 'fit' && rect
        ? { width: rect.width, height: rect.height } : target;
      const next = await client.call('task_browsers.sync_viewport', {
        ...paramsRef.current, viewer_id: ownerId, ...target, ...size, color_scheme: dark ? 'dark' : 'light',
      });
      if (alive.current && next) acceptState(next);
      return;
    }
    const current = stateRef.current;
    const currentScale = typeof current?.device_scale_factor === 'number' && Number.isFinite(current.device_scale_factor)
      ? current.device_scale_factor
      : 1;
    if (current?.width === target.width && current.height === target.height
      && currentScale === target.device_scale_factor) return;
    if (
      viewportModeRef.current === 'fit' &&
      current &&
      typeof current.width === 'number' &&
      typeof current.height === 'number' &&
      currentScale === target.device_scale_factor &&
      Math.abs(current.width - target.width) <= 2 &&
      Math.abs(current.height - target.height) <= 2
    ) return;
    const targetKey = `${target.width}x${target.height}@${target.device_scale_factor}`;
    if (inFlightViewportRef.current === targetKey) return;
    inFlightViewportRef.current = targetKey;
    try {
      const next = await viaBrowserStream<LiveState>(
        () => wsRequests.current!.request<LiveState>(wsRef.current, { type: 'viewport', ...target }),
        () => client.call('task_browsers.viewport', { ...paramsRef.current, viewer_id: ownerId, ...target }),
        true,
      );
      if (next) acceptState(next);
    } finally {
      if (inFlightViewportRef.current === targetKey) inFlightViewportRef.current = null;
    }
  }, [acceptState, ownerId, stageAppMode]);
  const selectViewportMode = (id: BrowserViewportPresetId) => {
    viewportModeRef.current = id;
    setViewportMode(id);
    setError('');
    void fitViewport().catch((failure) => setError(message(failure)));
  };
  useEffect(() => {
    const element = viewport.current;
    if (!element || !pageVisible || !active) return;
    let disposed = false, working = false, pending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Moving the window between screens changes devicePixelRatio without resizing the panel.
    let ratioQuery: MediaQueryList | null = null;
    const watchRatio = () => {
      ratioQuery?.removeEventListener('change', onRatio);
      ratioQuery = typeof window.matchMedia === 'function'
        ? window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`) : null;
      ratioQuery?.addEventListener('change', onRatio);
    };
    const onRatio = () => { if (disposed) return; watchRatio(); fit(); };
    const fit = () => {
      pending = true;
      clearTimeout(timer);
      timer = setTimeout(async () => {
        if (disposed || working) return;
        pending = false;
        working = true;
        try { await fitViewport(); }
        catch (failure) {
          if (!disposed && toApiError(failure).code === 'BROWSER_BUSY') pending = true;
        } finally {
          working = false;
          if (!disposed && pending) timer = setTimeout(fit, 200);
        }
      }, 150);
    };
    const theme = new MutationObserver(fit);
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    if (stageAppMode !== undefined) {
      theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
      media.addEventListener('change', fit);
    }
    const observer = new ResizeObserver(fit);
    observer.observe(element);
    window.addEventListener('resize', fit);
    watchRatio();
    fit();
    return () => {
      theme.disconnect(); media.removeEventListener('change', fit);
      disposed = true; clearTimeout(timer); observer.disconnect(); window.removeEventListener('resize', fit);
      ratioQuery?.removeEventListener('change', onRatio);
    };
  }, [fitViewport, pageVisible, active, retry, viewportMode, stageAppMode]);

  const point = (event: { clientX: number; clientY: number }, clamp = false) => {
    const frame = lastFrame.current, element = canvas.current;
    if (!frame || !element || frame.viewport_epoch !== stateRef.current?.viewport_epoch) return null;
    return browserPoint(event.clientX, event.clientY, element.getBoundingClientRect(), frame, clamp);
  };
  const owned = state?.mode === 'owner' && state.owner_id === ownerId && !blocked.current && phase === 'live';
  const interactive = phase === 'live' && !opening;
  const attach = async (files: File[], mode: 'paste' | 'drop') => {
    const frame = lastFrame.current;
    if (!interactive || !frame || stageAppMode === undefined || !files.length) return;
    try {
      if (files.length > 8 || files.reduce((n, file) => n + file.size, 0) > 8 * 1024 * 1024)
        throw new Error(tr('最多 8 个文件，共 8 MiB', 'Up to 8 files, 8 MiB total'));
      const payload = await Promise.all(files.map(async file => ({ name: file.name, data: await fileBase64(file) })));
      if (!alive.current) return;
      const control = await callControl('take', { automatic: true });
      if (!control || !alive.current) return;
      acceptState(control);
      const next = await client.call('task_browsers.attach_files', {
        ...paramsRef.current, owner_id: ownerId, control_epoch: control.control_epoch,
        viewport_epoch: frame.viewport_epoch, page_revision: frame.page_revision, mode, files: payload,
      });
      if (alive.current && next) acceptState(next);
    } catch (failure) { setError(message(failure)); }
  };
  const controlMode: BrowserControlMode = state?.mode === 'taking_over'
    ? 'taking_over'
    : owned
      ? 'owner'
      : agentEnabled && state?.mode === 'agent' && state.controller_session_id
        ? 'agent'
        : 'idle';

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      const current = stateRef.current;
      if (!current || blocked.current || opening) return;
      event.preventDefault(); event.stopPropagation();
      const frame = lastFrame.current, image = canvas.current;
      if (!frame || !image || frame.viewport_epoch !== current.viewport_epoch) return;
      const position = browserPoint(event.clientX, event.clientY, image.getBoundingClientRect(), frame);
      if (!position) return;
      sendRef.current({ type: 'wheel', ...position,
        delta_x: browserWheel(event.deltaX, event.deltaMode, frame.viewport_width),
        delta_y: browserWheel(event.deltaY, event.deltaMode, frame.viewport_height) });
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, [ownerId, opening]);

  const release = () => {
    const current = stateRef.current;
    pressedKeys.current.clear(); pointerDown.current = false;
    composing.current = false;
    if (current?.mode === 'owner' && current.owner_id === ownerId) send({ type: 'release' });
  };
  const sendText = (text: string) => {
    if (text.length > 16000) { setError(tr("一次最多输入 16000 个字符，请分段粘贴", "Paste in sections of up to 16,000 characters")); return; }
    if (text) send({ type: 'text', text });
  };
  const currentPickScope = `${base.project_id}:${base.target.kind}:${base.target.id}:${browserId}`;
  pickScopeRef.current = currentPickScope;

  const capturePickedScreenshot = useCallback(async (element: PickedElement, scopeAtStart: string) => {
    if (base.target.kind !== 'conversation') return;
    setScreenshotBusy(true);
    setScreenshotError('');
    try {
      const reply = await client.call('task_browsers.pick', {
        ...paramsRef.current,
        action: 'screenshot',
        page_revision: element.page_revision,
        viewport_epoch: element.viewport_epoch,
        rect: element.rect,
        label: element.tag,
      });
      if (!alive.current || pickScopeRef.current !== scopeAtStart || activePickIdRef.current !== element.pick_id) return;
      if (reply.state) acceptState(reply.state);
      if (reply.screenshot) setPickScreenshot(reply.screenshot);
    } catch (failure) {
      if (!alive.current || pickScopeRef.current !== scopeAtStart || activePickIdRef.current !== element.pick_id) return;
      const err = toApiError(failure);
      setPickScreenshot(null);
      setScreenshotError(
        err.code === 'BROWSER_PICK_STALE'
          ? tr('页面或视口已变化，截图已跳过；可重新选取，或保留文字引用直接加入。', 'Page or viewport changed before capture. Pick again or keep the text reference.')
          : tr('局部截图失败，但文字引用已保留，可直接加入对话。', 'Element screenshot failed, but the text reference is preserved.'),
      );
    } finally {
      if (alive.current && activePickIdRef.current === element.pick_id) setScreenshotBusy(false);
    }
  }, [acceptState, base.target.kind]);

  const cancelPicker = useCallback(async () => {
    activePickIdRef.current = '';
    setPicking(false);
    setHoverHit(null);
    setPicked(null);
    setPickScreenshot(null);
    setScreenshotBusy(false);
    setScreenshotError('');
    setPickNotice('');
    try {
      const reply = await client.call('task_browsers.pick', { ...paramsRef.current, action: 'cancel' });
      if (reply.state) acceptState(reply.state);
    } catch { /* best-effort cleanup */ }
  }, [acceptState]);

  const startPicker = useCallback(async () => {
    if (stateRef.current?.closed) return;
    activePickIdRef.current = '';
    setHoverHit(null);
    setPicked(null);
    setPickScreenshot(null);
    setScreenshotBusy(false);
    setScreenshotError('');
    setPickNotice('');
    try {
      const reply = await client.call('task_browsers.pick', { ...paramsRef.current, action: 'start' });
      if (reply.state) acceptState(reply.state);
      setPicking(true);
    } catch (failure) {
      setPicking(false);
      setPickNotice(message(failure));
    }
  }, [acceptState]);

  useEffect(() => {
    return () => {
      if (pickingRef.current) {
        void client.call('task_browsers.pick', { ...paramsRef.current, action: 'cancel' }).catch(() => {});
      }
    };
  }, [currentPickScope]);

  const effectivePreview: BrowserPreviewProvenance | undefined = preview
    ? state?.forward_disconnected && preview.forwarded
      ? { ...preview, forward_status: 'disconnected' }
      : preview
    : undefined;
  const effectivePreviewRef = useRef(effectivePreview);
  effectivePreviewRef.current = effectivePreview;

  const insertPickedElement = useCallback(async () => {
    if (!picked || insertingPick) return;
    const scopeAtStart = pickScopeRef.current;
    const targetPick = picked;
    const shotToAttach =
      base.target.kind === 'conversation' && includeScreenshot ? pickScreenshot : null;
    setInsertingPick(true);
    try {
      const result = await attachBrowserElementToDraft({
        project_id: base.project_id,
        target: base.target,
        pick_id: targetPick.pick_id,
        text: formatPickedElementDraft(targetPick, effectivePreviewRef.current),
        screenshot: shotToAttach,
      });
      if (!alive.current || pickScopeRef.current !== scopeAtStart) return;
      if (result.ok) {
        activePickIdRef.current = '';
        setPicked(null);
        setPickScreenshot(null);
        setScreenshotError('');
        setPickNotice(
          result.attachment_skipped ??
            tr('已加入当前对话草稿，请补充说明后发送。', 'Added to current chat draft. Add your note and send.'),
        );
      } else if (result.reason === 'too_large') {
        setPickNotice(tr('当前草稿过长，无法追加元素引用；可先精简草稿或复制文字。', 'Draft is too long to append; shorten draft or copy text.'));
      } else {
        setPickNotice(tr('未找到当前会话的可见输入框，已保留可复制文字。', 'No active composer found for this conversation. You can copy the text reference.'));
      }
    } finally {
      if (alive.current) setInsertingPick(false);
    }
  }, [picked, insertingPick, base.project_id, base.target, includeScreenshot, pickScreenshot]);

  const pointer = (event: ReactPointerEvent<HTMLDivElement>, type: 'down' | 'move' | 'up') => {
    if (!interactive || (event.pointerType !== 'mouse' && event.pointerType !== 'pen')) return;
    if (!picking && type === 'up' && pickGestureDownRef.current) {
      pickGestureDownRef.current = false;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (picking) {
      event.preventDefault();
      event.stopPropagation();
      if (type === 'up') {
        pickGestureDownRef.current = false;
        return;
      }
      const position = point(event, false);
      const current = stateRef.current;
      const frame = lastFrame.current;
      if (!position || !current || !frame) return;
      if (type === 'move') {
        const now = performance.now();
        if (now - lastHoverAtRef.current < 55) return;
        lastHoverAtRef.current = now;
        const seq = ++hoverSeqRef.current;
        void client
          .call('task_browsers.pick', {
            ...paramsRef.current,
            action: 'hover',
            x: position.x,
            y: position.y,
            page_revision: frame.page_revision,
            viewport_epoch: frame.viewport_epoch,
          })
          .then((reply) => {
            if (!alive.current || !pickingRef.current || seq !== hoverSeqRef.current) return;
            if (reply.state) acceptState(reply.state);
            if (reply.page_changed) {
              setHoverHit(null);
              setPickNotice(tr('页面已变化，请等待最新画面后重新选取。', 'Page changed; wait for the latest view before picking.'));
            } else {
              setPickNotice('');
              setHoverHit(reply.hit ?? null);
            }
          })
          .catch((failure) => {
            if (alive.current && pickingRef.current && seq === hoverSeqRef.current) {
              setHoverHit(null);
              setPickNotice(message(failure));
            }
          });
        return;
      }
      if (type === 'down' && event.button === 0) {
        pickGestureDownRef.current = true;
        const scopeAtStart = pickScopeRef.current;
        void client
          .call('task_browsers.pick', {
            ...paramsRef.current,
            action: 'select',
            x: position.x,
            y: position.y,
            page_revision: frame.page_revision,
            viewport_epoch: frame.viewport_epoch,
          })
          .then((reply) => {
            if (!alive.current || pickScopeRef.current !== scopeAtStart) return;
            if (reply.state) acceptState(reply.state);
            setHoverHit(null);
            if (!reply.picked) {
              setPickNotice(tr('此处未命中可选元素，请重试。', 'No selectable element at that location.'));
              return;
            }
            activePickIdRef.current = reply.picked.pick_id;
            setPicking(false);
            setPicked(reply.picked);
            setPickScreenshot(null);
            setScreenshotError('');
            setPickNotice('');
            if (includeScreenshot && base.target.kind === 'conversation') {
              void capturePickedScreenshot(reply.picked, scopeAtStart);
            }
          })
          .catch((failure) => {
            if (!alive.current || pickScopeRef.current !== scopeAtStart) return;
            const err = toApiError(failure);
            setHoverHit(null);
            setPickNotice(
              err.code === 'BROWSER_PICK_STALE'
                ? tr('页面内容或视口已变化，未采用旧坐标，请重新选取。', 'Page or viewport changed; please pick again.')
                : message(failure),
            );
          });
      }
      return;
    }
    // Hovering an idle page never interrupts an Agent. An active drag still gets every move.
    if (type === 'move' && !pointerDown.current && !owned) return;
    const position = point(event, pointerDown.current);
    if (!position) return;
    event.preventDefault(); event.stopPropagation();
    if (type === 'down') {
      const button = browserButton(event.button);
      if (!button) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      pointerDown.current = true;
      keyboard.current?.focus({ preventScroll: true });
      send({ type, ...position, button });
    } else if (type === 'up') {
      const button = browserButton(event.button);
      if (button) send({ type, ...position, button });
      pointerDown.current = false;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    } else {
      const now = performance.now();
      if (now - lastMoveSentAtRef.current < (pointerDown.current ? 16 : 28)) return;
      lastMoveSentAtRef.current = now;
      send({ type, ...position });
    }
  };
  const stopKeys = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => event.stopPropagation();

  const hasNavState = state?.capabilities?.navigation_state === true || typeof state?.can_go_back === 'boolean';
  const canGoBack = hasNavState ? Boolean(state?.can_go_back) : true;
  const canGoForward = hasNavState ? Boolean(state?.can_go_forward) : true;
  const canStop = state?.capabilities?.stop !== false;
  const isLoading = Boolean(interactive && (state?.loading || localLoading));
  const loadPhase = state?.load_phase ?? (isLoading ? 'loading' : 'idle');
  const activeFailure = state?.last_error && state.last_error.at !== dismissedFailureAt ? state.last_error : null;
  const popupNotice = state?.popup_notice ?? null;
  const popupDismissed = Boolean(
    popupNotice && (dismissedPopupIds?.has(popupNotice.id) || localDismissedPopups.has(popupNotice.id)),
  );
  const dismissPopup = (id: string) => {
    if (onDismissPopupNotice) onDismissPopupNotice(id);
    else setLocalDismissedPopups((previous) => new Set(previous).add(id));
  };
  const statusText = phase === 'connecting'
    ? tr('正在连接', 'Connecting')
    : phase === 'disconnected'
      ? tr('画面已断开', 'Display disconnected')
      : opening
        ? tr('正在打开', 'Opening')
        : isLoading
          ? tr('正在加载', 'Loading')
          : loadPhase === 'stopped'
            ? tr('已停止', 'Stopped')
            : loadPhase === 'error'
              ? tr('加载失败', 'Load failed')
              : tr('实时', 'Live');

  const canPick = state?.capabilities?.element_picker !== false;
  // In an app window the stage owns the titlebar; the URL pill brings the chrome back on demand.
  // A lost stream still shows its control row, so "reconnect" never disappears with the chrome.
  const showChrome = !appWindow || appUrlOpen;
  const showControl = showChrome || phase === 'disconnected';
  const hoverOverlayRect =
    picking && hoverHit && lastFrame.current && canvas.current
      ? browserRectToCanvas(
          hoverHit.rect,
          { width: canvas.current.clientWidth, height: canvas.current.clientHeight },
          lastFrame.current,
        )
      : null;

  return <div className="task-browser-live" data-presentation="stream"
    data-app-window={appWindow ? '1' : undefined}
    onKeyDown={(event) => {
      if (event.key === 'Escape' && (picking || picked)) {
        event.preventDefault();
        event.stopPropagation();
        void cancelPicker();
        return;
      }
      handleBrowserPaneShortcut(event, addressInput);
    }}>
    {showChrome ? <BrowserToolbar
      address={address}
      currentUrl={shownUrl}
      inputRef={addressInput}
      canGoBack={canGoBack}
      canGoForward={canGoForward}
      isLoading={isLoading}
      canStop={canStop}
      disabled={!interactive}
      inputDisabled={!interactive}
      preview={effectivePreview}
      picking={picking}
      canPick={canPick}
      onTogglePick={() => void (picking ? cancelPicker() : startPicker())}
      onOpenTerminal={onOpenTerminal}
      onAddressChange={setAddress}
      onEditingChange={setAddressEditing}
      onBack={() => send({ type: 'history', direction: 'back' })}
      onForward={() => send({ type: 'history', direction: 'forward' })}
      onReload={() => send({ type: 'history', direction: 'reload' })}
      onStop={() => void stopNavigation()}
      onSubmit={(raw) => {
        if (!interactive || !raw.trim()) return;
        try {
          const url = browserAddress(raw, stateRef.current?.display_url || stateRef.current?.url);
          setAddressEditing(false);
          setError('');
          setDismissedFailureAt('');
          if (isLoading && canStop) {
            void stopNavigation(stateRef.current?.navigation_id).finally(() => send({ type: 'navigate', url }));
          } else {
            send({ type: 'navigate', url });
          }
        } catch (failure) {
          setError(message(failure));
        }
      }}
    /> : null}
    {showControl ? <div className="task-browser-control">
      <span className="task-browser-stream-state" data-live={phase === 'live'} data-load-phase={loadPhase} aria-live="polite">
        <i />{statusText}
      </span>
      <BrowserUploadGrantPills projectId={base.project_id} conversationId={base.target.id} url={state?.url || shownUrl} />
      <BrowserModeBadge mode={controlMode} controllerName={controllerName} />
      <span className="task-browser-controller">
        {!agentEnabled && controlMode !== 'owner' ? tr("Agent 访问已关闭", "Agent access off") : ''}
      </span>
      {phase === 'disconnected' ? <Button small variant="quiet" onClick={() => { setError(''); setRetry((value) => value + 1); }}>{tr("重新连接画面", "Reconnect view")}</Button> : null}
    </div> : null}
    <BrowserPopupBanner
      notice={popupNotice}
      dismissed={popupDismissed}
      onDismiss={dismissPopup}
      onOpenPublicTab={onOpenPublicTab}
    />
    {activeFailure ? (
      <BrowserFailureBanner
        failure={activeFailure}
        isLocalOrService={source === 'local' || source === 'service'}
        preview={effectivePreview}
        onOpenTerminal={onOpenTerminal}
        onCheckStatus={() => void refreshState()}
        onReload={() => send({ type: 'history', direction: 'reload' })}
        onDismiss={() => setDismissedFailureAt(activeFailure.at)}
      />
    ) : null}
    {error && !activeFailure ? <div className="task-browser-error" role="alert">{error}</div> : null}
    <BrowserElementPickBar
      projectId={base.project_id}
      targetKind={base.target.kind}
      picking={picking}
      picked={picked}
      preview={effectivePreview}
      includeScreenshot={includeScreenshot}
      screenshot={pickScreenshot}
      screenshotBusy={screenshotBusy}
      screenshotError={screenshotError}
      notice={pickNotice}
      inserting={insertingPick}
      onToggleIncludeScreenshot={(next) => {
        setIncludeScreenshot(next);
        if (!next) {
          setPickScreenshot(null);
          setScreenshotError('');
        } else if (picked && !pickScreenshot) {
          void capturePickedScreenshot(picked, pickScopeRef.current);
        }
      }}
      onRemoveScreenshot={() => {
        setIncludeScreenshot(false);
        setPickScreenshot(null);
        setScreenshotError('');
      }}
      onInsert={() => void insertPickedElement()}
      onRepick={() => void startPicker()}
      onCancel={() => void cancelPicker()}
    />
    <div className="task-browser-viewport"
      onDragOver={event => {
        if (stageAppMode !== undefined && event.dataTransfer.types.includes('Files')) {
          event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'copy';
        }
      }}
      onDrop={event => {
        if (stageAppMode === undefined || !event.dataTransfer.files.length) return;
        event.preventDefault(); event.stopPropagation();
        void attach(Array.from(event.dataTransfer.files), 'drop');
      }}
      ref={viewport} data-control={owned ? 'owner' : 'agent'} data-picking={picking ? 'true' : 'false'}
      onPointerDown={(event) => pointer(event, 'down')}
      onPointerMove={(event) => pointer(event, 'move')}
      onPointerUp={(event) => pointer(event, 'up')}
      onPointerLeave={() => { if (picking) setHoverHit(null); }}
      onPointerCancel={() => { release(); void disconnect(); }}
      onContextMenu={(event) => { if (interactive) event.preventDefault(); }}>
      <canvas ref={canvas} aria-label={tr("当前任务浏览器实时画面", "Live task browser display")} />
      {hoverOverlayRect && hoverHit ? (
        <div className="task-browser-pick-overlay" aria-hidden="true">
          <div
            className="task-browser-pick-highlight"
            data-pick-highlight="true"
            style={{
              left: `${hoverOverlayRect.left}px`,
              top: `${hoverOverlayRect.top}px`,
              width: `${hoverOverlayRect.width}px`,
              height: `${hoverOverlayRect.height}px`,
            }}
          >
            <span className="task-browser-pick-tag">
              {hoverHit.tag}{hoverHit.name ? `「${hoverHit.name.slice(0, 28)}」` : ''}
            </span>
          </div>
        </div>
      ) : null}
      {phase === 'connecting' ? <div className="task-browser-screen-note">{tr("正在加载页面…", "Loading page…")}</div> : null}
      {phase === 'disconnected' ? <div className="task-browser-screen-note" data-stream-disconnected="true">{tr("画面连接已断开，后台页面和输入内容仍保留", "Display disconnected. The page and form state are preserved.")}</div> : null}
      <textarea ref={keyboard} className="task-browser-keyboard" aria-label={tr("浏览器键盘输入，Escape 返回工具栏", "Browser keyboard input. Escape returns to the toolbar.")}
        tabIndex={interactive ? 0 : -1} disabled={!interactive} spellCheck={false} autoComplete="off" autoCapitalize="off"
        onBlur={release}
        onKeyDown={(event) => {
          stopKeys(event);
          if (handleBrowserPaneShortcut(event, addressInput)) return;
          if (event.nativeEvent.isComposing || composing.current || event.key === 'Process') return;
          // Let the local paste event provide text; never replay a remote clipboard shortcut.
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v') return;
          if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) return;
          const key = browserKey(event.key, event.code);
          if (!key) return;
          event.preventDefault();
          if (event.key === 'Escape') {
            send({ type: 'key_down', key }); send({ type: 'key_up', key });
            addressInput.current?.focus();
            return;
          }
          if (!pressedKeys.current.has(key) || event.repeat) send({ type: 'key_down', key });
          pressedKeys.current.add(key);
        }}
        onKeyUp={(event) => {
          stopKeys(event);
          const key = browserKey(event.key, event.code);
          if (key && pressedKeys.current.delete(key)) { event.preventDefault(); send({ type: 'key_up', key }); }
        }}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={(event) => {
          composing.current = false;
          const text = event.data;
          sendText(text);
          compositionEnd.current = { text, at: performance.now() };
          event.currentTarget.value = '';
        }}
        onInput={(event) => {
          if (composing.current) return;
          const text = event.currentTarget.value;
          event.currentTarget.value = '';
          const last = compositionEnd.current;
          if (last && performance.now() - last.at < 100 && text === last.text) { compositionEnd.current = null; return; }
          sendText(text);
        }}
        onPaste={(event) => {
          event.preventDefault(); event.stopPropagation();
          if (stageAppMode !== undefined && event.clipboardData.files.length)
            return void attach(Array.from(event.clipboardData.files), 'paste');
          const text = event.clipboardData.getData('text/plain');
          sendText(text);
        }} />
    </div>
    {showChrome ? <div className="task-browser-footer">
      <span className="task-browser-stream-size" data-stream-size="true"
        title={tr("页面尺寸 · 像素倍率", "Page size · pixel ratio")}>
        {formatBrowserStreamSize(state?.width, state?.height, state?.device_scale_factor)}
      </span>
      <BrowserViewportPresets value={viewportMode} disabled={!interactive} onSelect={selectViewportMode} />
      <span className="task-browser-footer-hint">{tr("点击页面后输入", "Click the page to type")}</span>
    </div> : null}
  </div>;
}
