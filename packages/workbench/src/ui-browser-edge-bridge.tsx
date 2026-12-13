import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { client, mutate, newId, type Data } from './lib-api.ts';
import { t as tr, useLocale } from './lib-i18n.ts';
import { browserAddress } from './lib-browser-input.ts';
import { decodeBrowserBinaryFrame, MAX_BROWSER_FRAME_BYTES } from './lib-browser-stream.ts';
import { edgeHostBridge, edgeSnapBridge } from './lib-browser-dock.ts';
import { nativeOccluded, nativePlacement, type NativeBounds } from './lib-browser-native.ts';
import { BrowserToolbar, handleBrowserPaneShortcut } from './ui-browser-toolbar.tsx';
import { Button } from './ui-kit.tsx';
import type { TaskBrowserBase } from './ui-browser-live.tsx';

type LiveState = Data<'task_browsers.state'>;
type PendingFrame = { bytes: Uint8Array<ArrayBuffer>; mime: string; sequence: number };
type StreamMessage = { type?: string; data?: string; mime_type?: string; sequence?: number; state?: LiveState; error?: { message?: string } };
type EdgeInput =
  | { type: 'navigate'; url: string }
  | { type: 'history'; direction: 'back' | 'forward' | 'reload' };

/**
 * Viewer for a tab the coordinator drives in a dedicated real Microsoft Edge instance.
 * Inside the Windows Tauri desktop shell, Edge is natively embedded via Win32 `SetParent`
 * into the live host slot (zero popped-out floating window, zero static JPEG screenshot).
 * When detached or on Web/macOS/Linux, it cleanly falls back to the live JPEG preview.
 */
export function EdgeBridgeBrowser({
  base,
  browserId,
  active = true,
  initialState,
  appWindow = false,
  appUrlOpen = false,
  embedEligible = true,
}: {
  base: TaskBrowserBase;
  browserId: string;
  active?: boolean;
  initialState: LiveState | null;
  appWindow?: boolean;
  appUrlOpen?: boolean;
  embedEligible?: boolean;
}) {
  useLocale();
  const hostBridge = edgeHostBridge();
  const [ownerId] = useState(() => newId('edge-bridge-viewer'));
  const [state, setState] = useState<LiveState | null>(initialState);
  const stateRef = useRef(state);
  stateRef.current = state;
  const [frame, setFrame] = useState<{ url: string; sequence: number } | null>(null);
  const [phase, setPhase] = useState<'connecting' | 'live' | 'disconnected'>('connecting');
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState<'focus' | 'dock' | 'detach' | null>(null);
  const [detached, setDetached] = useState(false);
  const [hostAttached, setHostAttached] = useState(false);
  const [hostFailed, setHostFailed] = useState(false);
  const [syncNonce, setSyncNonce] = useState(0);
  const [address, setAddress] = useState(initialState?.display_url ?? initialState?.url ?? '');
  const [editing, setEditing] = useState(false);
  const addressInput = useRef<HTMLInputElement>(null);
  const slotRef = useRef<HTMLDivElement>(null);
  const socket = useRef<WebSocket | null>(null);
  const sequence = useRef(0);
  const params = { ...base, browser_id: browserId };
  const paramsRef = useRef(params);
  paramsRef.current = params;

  const edgePid = state?.edge_pid;
  const canEmbed = Boolean(hostBridge && edgePid && embedEligible);
  const useEmbeddedHost = Boolean(canEmbed && !detached && !hostFailed);

  const acceptState = useCallback((next: LiveState) => {
    const previous = stateRef.current;
    if (previous && (next.control_epoch < previous.control_epoch
      || next.viewport_epoch < previous.viewport_epoch
      || next.page_revision < previous.page_revision)) return;
    stateRef.current = next;
    setState(next);
  }, []);

  useEffect(() => { if (initialState) acceptState(initialState); }, [initialState, acceptState]);

  // Fetch initial state immediately if edge_pid has not arrived yet so Win32 hosting attaches right away.
  useEffect(() => {
    if (!active || !hostBridge || edgePid) return;
    let cancelled = false;
    void client.call('task_browsers.state', { ...paramsRef.current })
      .then((next) => { if (!cancelled) acceptState(next); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [active, hostBridge, edgePid, browserId, acceptState]);

  // Revoke the previous preview blob once React has committed the new one (and on unmount).
  useEffect(() => {
    if (!frame) return;
    const url = frame.url;
    return () => { URL.revokeObjectURL(url); };
  }, [frame]);

  // Native Win32 SetParent in-panel Edge host lifecycle.
  useLayoutEffect(() => {
    if (!useEmbeddedHost || !hostBridge || !edgePid) {
      setHostAttached(false);
      return;
    }
    if (!active) {
      void hostBridge.edgeHostSetVisible({ browserId, visible: false }).catch(() => {});
      return;
    }
    const element = slotRef.current;
    if (!element) return;

    let disposed = false;
    let attached = false;
    let lastRect: NativeBounds | null = null;
    let lastVisible: boolean | undefined;

    const computeSlot = (): { bounds: NativeBounds; visible: boolean } => {
      const raw = element.getBoundingClientRect();
      const placement = nativePlacement(
        { x: raw.left, y: raw.top, width: raw.width, height: raw.height },
        window.innerWidth,
        window.innerHeight,
      );
      const hasArea = placement.width >= 1 && placement.height >= 1;
      const visible =
        hasArea &&
        !nativeOccluded(document, placement) &&
        element.checkVisibility({ visibilityProperty: true, opacityProperty: true });
      return { bounds: placement, visible };
    };

    const syncLayout = () => {
      if (disposed || !attached) return;
      const { bounds, visible } = computeSlot();
      if (!visible) {
        if (lastVisible !== false) {
          lastVisible = false;
          void hostBridge.edgeHostSetVisible({ browserId, visible: false }).catch(() => {});
        }
        return;
      }
      const rectChanged =
        !lastRect ||
        lastRect.x !== bounds.x ||
        lastRect.y !== bounds.y ||
        lastRect.width !== bounds.width ||
        lastRect.height !== bounds.height;
      if (rectChanged) {
        lastRect = bounds;
        lastVisible = true;
        void hostBridge.edgeHostSetBounds({ browserId, bounds, visible: true }).catch(() => {});
      } else if (lastVisible !== true) {
        lastVisible = true;
        void hostBridge.edgeHostSetVisible({ browserId, visible: true }).catch(() => {});
      }
    };

    const hide = () => {
      lastVisible = false;
      void hostBridge.edgeHostSetVisible({ browserId, visible: false }).catch(() => {});
    };

    const resize = new ResizeObserver(syncLayout);
    resize.observe(element);
    const changes = new MutationObserver(syncLayout);
    changes.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['role', 'hidden', 'class', 'style', 'aria-modal', 'data-native-browser-occluded'],
    });
    window.addEventListener('resize', syncLayout);
    window.addEventListener('scroll', syncLayout, true);
    window.addEventListener('pagehide', hide);
    document.addEventListener('visibilitychange', syncLayout);
    document.addEventListener('transitionend', syncLayout);

    const initial = computeSlot();
    lastRect = initial.bounds;
    lastVisible = initial.visible;

    void (async () => {
      try {
        const res = await hostBridge.edgeHostAttach({
          browserId,
          edgePid,
          bounds: initial.bounds,
          visible: initial.visible,
        });
        if (disposed) {
          void hostBridge.edgeHostSetVisible({ browserId, visible: false }).catch(() => {});
          return;
        }
        if (!res?.attached) {
          setHostAttached(false);
          setHostFailed(true);
          return;
        }
        attached = true;
        setHostAttached(true);
        setError('');
        // Re-sync immediately in case panel bounds or modal occlusion changed during attach.
        lastRect = null;
        lastVisible = undefined;
        syncLayout();
        // Activate this tab inside the shared embedded Edge window without popping out.
        if (computeSlot().visible) {
          void client.call('task_browsers.edge_focus', { ...paramsRef.current }).catch(() => {});
        }
      } catch (failure) {
        if (disposed) return;
        setHostAttached(false);
        setHostFailed(true);
        setError(
          failure instanceof Error && failure.message
            ? failure.message
            : tr('无法内嵌真实 Edge，已切换为预览模式', 'Could not embed real Edge; falling back to preview mode'),
        );
      }
    })();

    return () => {
      disposed = true;
      attached = false;
      hide();
      resize.disconnect();
      changes.disconnect();
      window.removeEventListener('resize', syncLayout);
      window.removeEventListener('scroll', syncLayout, true);
      window.removeEventListener('pagehide', hide);
      document.removeEventListener('visibilitychange', syncLayout);
      document.removeEventListener('transitionend', syncLayout);
    };
  }, [useEmbeddedHost, active, hostBridge, browserId, edgePid, syncNonce]);

  // Fallback live JPEG preview WebSocket stream (only active when detached or non-Windows/Web).
  useEffect(() => {
    if (!active || useEmbeddedHost) return;
    let disposed = false;
    let received = false;
    let latest: PendingFrame | null = null;
    let draining = false;
    const drain = () => {
      if (draining) return;
      draining = true;
      try {
        // Only the newest pending frame is painted; older undecoded frames are dropped.
        while (latest && !disposed) {
          const item = latest;
          latest = null;
          const url = URL.createObjectURL(new Blob([item.bytes], { type: item.mime }));
          setFrame({ url, sequence: item.sequence });
        }
      } finally { draining = false; }
    };
    const queue = (item: PendingFrame) => { latest = item; drain(); };
    const text = (failure: unknown) =>
      failure instanceof Error && failure.message ? failure.message : tr('预览不可用', 'Preview unavailable');
    const url = new URL('/api/v1/browser-stream', window.location.origin);
    url.searchParams.set('project_id', base.project_id);
    url.searchParams.set('target_kind', base.target.kind);
    url.searchParams.set('target_id', base.target.id);
    url.searchParams.set('browser_id', browserId);
    url.searchParams.set('viewer_id', ownerId);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('binary', '1');
    let ws: WebSocket;
    try {
      ws = new WebSocket(url.toString());
      ws.binaryType = 'arraybuffer';
    } catch {
      setPhase('disconnected');
      setError(tr('无法连接预览画面', 'Could not connect to the preview'));
      return;
    }
    socket.current = ws;
    const firstFrameTimer = window.setTimeout(() => {
      if (disposed || received) return;
      setPhase('disconnected');
      setError(tr('尚未收到 Edge 画面，可刷新预览', 'No Edge frame received yet. Refresh the preview.'));
    }, 15000);
    ws.onmessage = (event) => {
      if (disposed) return;
      try {
        if (event.data instanceof ArrayBuffer) {
          if (event.data.byteLength > MAX_BROWSER_FRAME_BYTES)
            throw new Error(tr('预览画面超过接收限制', 'Preview frame exceeds the receive limit'));
          const { header, bytes } = decodeBrowserBinaryFrame(event.data);
          if (header.state && typeof header.state === 'object') acceptState(header.state as LiveState);
          queue({ bytes, mime: header.mime_type, sequence: header.sequence });
          received = true;
          setPhase('live');
          setError('');
          return;
        }
        if (typeof event.data !== 'string' || event.data.length > MAX_BROWSER_FRAME_BYTES) return;
        const parsed = JSON.parse(event.data) as StreamMessage;
        if (parsed.type === 'error') throw new Error(parsed.error?.message || tr('浏览器已关闭', 'Browser closed'));
        if (parsed.state) acceptState(parsed.state);
        if (parsed.type !== 'frame' || typeof parsed.data !== 'string') return;
        const binary = atob(parsed.data);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
        queue({ bytes, mime: parsed.mime_type ?? 'image/jpeg', sequence: parsed.sequence ?? 0 });
        received = true;
        setPhase('live');
        setError('');
      } catch (failure) {
        setError(text(failure));
        setPhase('disconnected');
      }
    };
    ws.onerror = () => { if (!disposed) { setPhase('disconnected'); setError(tr('预览连接已断开', 'Preview connection dropped')); } };
    ws.onclose = () => { if (!disposed) { setPhase('disconnected'); setError(tr('预览连接已断开', 'Preview connection dropped')); } };
    return () => {
      disposed = true;
      window.clearTimeout(firstFrameTimer);
      if (socket.current === ws) socket.current = null;
      ws.onmessage = null; ws.onerror = null; ws.onclose = null;
      try { ws.close(1000, 'unmount'); } catch { /* already closed */ }
    };
  }, [base.project_id, base.target.kind, base.target.id, browserId, ownerId, active, useEmbeddedHost, retry, acceptState]);

  // A toolbar navigation takes the control lease explicitly, exactly like the embedded viewer.
  useEffect(() => () => {
    const current = stateRef.current;
    if (current?.mode !== 'owner' || current.owner_id !== ownerId) return;
    void client.call('task_browsers.control', {
      ...paramsRef.current, owner_id: ownerId, action: 'disconnect',
      control_epoch: current.control_epoch, automatic: true,
    }).catch(() => {});
  }, [ownerId]);

  const act = useCallback(async (input: EdgeInput) => {
    setError('');
    try {
      const control = await client.call('task_browsers.control', {
        ...paramsRef.current, owner_id: ownerId, action: 'take', automatic: true,
      });
      acceptState(control);
      const next = await client.call('task_browsers.input', {
        ...paramsRef.current, owner_id: ownerId, control_epoch: control.control_epoch,
        viewport_epoch: control.viewport_epoch, sequence: ++sequence.current, input,
      });
      acceptState(next);
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : tr('操作失败', 'Action failed'));
    }
  }, [ownerId, acceptState]);

  const focus = useCallback(async () => {
    setBusy('focus');
    setError('');
    try {
      await mutate('task_browsers.edge_focus', { ...paramsRef.current },
        tr('聚焦真实 Edge 窗口', 'Focus the real Edge window'), { project_id: base.project_id });
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : tr('无法聚焦 Edge 窗口', 'Could not focus the Edge window'));
    } finally { setBusy(null); }
  }, [base.project_id]);

  const dock = useCallback(async () => {
    setBusy('dock');
    setError('');
    try {
      const bridge = edgeSnapBridge();
      const bounds = bridge?.snapLeftForEdge ? await bridge.snapLeftForEdge() : undefined;
      await mutate('task_browsers.edge_dock', { ...paramsRef.current, ...(bounds ? { bounds } : {}) },
        tr('左右贴靠 Edge 窗口', 'Dock the Edge window side by side'), { project_id: base.project_id });
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : tr('无法贴靠 Edge 窗口', 'Could not dock the Edge window'));
    } finally { setBusy(null); }
  }, [base.project_id]);

  const detachWindow = useCallback(async () => {
    if (!hostBridge) return;
    setBusy('detach');
    setError('');
    try {
      await hostBridge.edgeHostDetach({ browserId });
      setHostAttached(false);
      setDetached(true);
    } catch (failure) {
      setError(
        failure instanceof Error && failure.message
          ? failure.message
          : tr('弹出 Edge 窗口失败', 'Could not pop out the Edge window'),
      );
    } finally { setBusy(null); }
  }, [hostBridge, browserId]);

  const reembedWindow = useCallback(() => {
    setError('');
    setHostFailed(false);
    setDetached(false);
    setSyncNonce((value) => value + 1);
  }, []);

  const refreshSync = useCallback(async () => {
    setError('');
    try {
      const latest = await client.call('task_browsers.state', { ...paramsRef.current });
      acceptState(latest);
      const element = slotRef.current;
      if (hostBridge && element) {
        const raw = element.getBoundingClientRect();
        const placement = nativePlacement(
          { x: raw.left, y: raw.top, width: raw.width, height: raw.height },
          window.innerWidth,
          window.innerHeight,
        );
        const visible =
          placement.width >= 1 &&
          placement.height >= 1 &&
          !nativeOccluded(document, placement) &&
          element.checkVisibility({ visibilityProperty: true, opacityProperty: true });
        await hostBridge.edgeHostSetBounds({ browserId, bounds: placement, visible });
        if (visible) {
          await client.call('task_browsers.edge_focus', { ...paramsRef.current }).catch(() => {});
        }
      }
    } catch (failure) {
      setError(
        failure instanceof Error && failure.message
          ? failure.message
          : tr('刷新同步失败', 'Could not refresh sync'),
      );
    }
  }, [acceptState, browserId, hostBridge]);

  const refresh = useCallback(() => {
    const ws = socket.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: 'sync', id: 'edge-sync-' + Date.now() })); } catch { /* reconnect below */ }
      return;
    }
    setError('');
    setPhase('connecting');
    setRetry((value) => value + 1);
  }, []);

  const url = state?.display_url || state?.url || '';
  useEffect(() => { if (!editing && url) setAddress(url); }, [url, editing]);

  if (useEmbeddedHost) {
    const embeddedLabel = hostAttached
      ? tr('真实 Edge · 已内嵌', 'Real Edge · Embedded')
      : tr('真实 Edge · 正在内嵌…', 'Real Edge · Embedding…');
    return <div className="task-browser-live" data-presentation="edge_bridge" data-edge-embedded="1"
      data-app-window={appWindow ? '1' : undefined}>
      <div className="edge-bridge-strip edge-bridge-strip-embedded">
        <span className="edge-bridge-status" data-phase={hostAttached ? 'live' : 'connecting'} aria-live="polite">
          <i aria-hidden="true" />{embeddedLabel}
        </span>
        <span className="edge-bridge-title" title={state?.title}>{state?.title}</span>
        <Button small variant="quiet" disabled={busy !== null} onClick={() => void refreshSync()}>
          {tr('刷新同步', 'Refresh Sync')}
        </Button>
        <Button small variant="quiet" disabled={busy !== null} onClick={() => void detachWindow()}>
          {tr('弹出窗口', 'Pop Out')}
        </Button>
      </div>
      {error ? <div className="task-browser-error" role="alert">{error}</div> : null}
      <div
        ref={slotRef}
        className="task-browser-viewport edge-bridge-host-slot"
        data-embedded={hostAttached ? 'true' : 'pending'}
        onMouseDown={() => {
          if (hostAttached) void hostBridge?.edgeHostFocus({ browserId }).catch(() => {});
        }}
      />
    </div>;
  }

  const showChrome = !appWindow || appUrlOpen;
  const label = phase === 'live'
    ? tr('真实 Edge · 独立配置', 'Real Edge · Dedicated Profile')
    : phase === 'connecting'
      ? tr('真实 Edge · 连接预览中', 'Real Edge · Connecting preview')
      : tr('真实 Edge · 预览已断开', 'Real Edge · Preview disconnected');
  const hint = tr('点击聚焦真实 Edge 窗口操作', 'Click to focus the real Edge window');
  return <div className="task-browser-live" data-presentation="edge_bridge"
    data-app-window={appWindow ? '1' : undefined}
    onKeyDown={(event) => handleBrowserPaneShortcut(event, addressInput)}>
    {showChrome && <BrowserToolbar address={editing ? address : url} currentUrl={url} inputRef={addressInput}
      canGoBack={Boolean(state?.can_go_back)} canGoForward={Boolean(state?.can_go_forward)}
      isLoading={Boolean(state?.loading)} canStop={false} disabled={false}
      onAddressChange={setAddress}
      onEditingChange={(value) => { if (value) setAddress(url); setEditing(value); }}
      onBack={() => void act({ type: 'history', direction: 'back' })}
      onForward={() => void act({ type: 'history', direction: 'forward' })}
      onReload={() => void act({ type: 'history', direction: 'reload' })}
      onStop={() => {}}
      onSubmit={(raw) => {
        try {
          const next = browserAddress(raw, url);
          setEditing(false);
          void act({ type: 'navigate', url: next });
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : tr('请输入有效的网址', 'Enter a valid URL'));
        }
      }} />}
    <div className="edge-bridge-strip">
      <span className="edge-bridge-status" data-phase={phase} aria-live="polite"><i aria-hidden="true" />{label}</span>
      <span className="edge-bridge-title" title={state?.title}>{state?.title}</span>
      {canEmbed ? (
        <Button small variant="quiet" disabled={busy !== null} onClick={reembedWindow}>
          {tr('重新嵌入', 'Re-embed')}
        </Button>
      ) : null}
      <Button small variant="quiet" disabled={busy !== null} onClick={() => void focus()}>{tr('聚焦 Edge', 'Focus Edge')}</Button>
      <Button small variant="quiet" disabled={busy !== null} onClick={() => void dock()}>{tr('左右贴靠', 'Snap Side-by-Side')}</Button>
      <Button small variant="quiet" onClick={refresh}>{tr('刷新预览', 'Refresh Preview')}</Button>
    </div>
    {error ? <div className="task-browser-error" role="alert">{error}</div> : null}
    <div className="task-browser-viewport edge-bridge-viewport">
      {frame ? (
        <button type="button" className="edge-bridge-frame" onClick={() => void focus()} title={hint}>
          <img src={frame.url} alt={tr('真实 Edge 窗口实时预览', 'Live preview of the real Edge window')} draggable={false} />
          <span className="edge-bridge-hint">{hint}</span>
        </button>
      ) : (
        <div className="edge-bridge-empty">
          <span>{phase === 'disconnected'
            ? tr('预览已断开', 'Preview disconnected')
            : tr('正在获取真实 Edge 画面…', 'Fetching the real Edge view…')}</span>
          <Button small variant="quiet" onClick={() => void focus()}>{tr('聚焦真实 Edge 窗口', 'Focus the real Edge window')}</Button>
        </div>
      )}
    </div>
  </div>;
}
