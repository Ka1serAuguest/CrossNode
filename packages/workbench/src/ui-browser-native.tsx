import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { client, newId, type Data } from './lib-api.ts';
import { t as tr } from './lib-i18n.ts';
import { browserAddress } from './lib-browser-input.ts';
import {
  embeddedBrowser, nativeOccluded, nativePlacement, nativeViewport, syncNativeSlot, type NativeState,
} from './lib-browser-native.ts';
import type { BrowserViewportPresetId } from './lib-browser-stream.ts';
import { BrowserModeBadge, BrowserUploadProgressBadge, useBrowserControllerName, BrowserUploadGrantPills, BrowserToolbar, BrowserViewportPresets, handleBrowserPaneShortcut } from './ui-browser-toolbar.tsx';
import { BrowserCookieModal } from './ui-browser-cookie-modal.tsx';
import type { TaskBrowserBase } from './ui-browser-live.tsx';
import { Button } from './ui-kit.tsx';
import { Icon } from './ui-icons.tsx';

type LiveState = Data<'task_browsers.state'>;

// Create hidden so the controller cannot cover the loading card or another tab.
// The coordinator navigates exactly once, after binding the blank target.
export async function prepareEmbeddedBrowser(
  base: TaskBrowserBase,
  id: string,
  source: { url: string; profile_id?: string; profile_mode?: 'named' | 'project' | 'ephemeral' },
) {
  const bridge = embeddedBrowser()!;
  const prepared = await client.call('task_browsers.prepare_native', {
    ...base,
    id,
    ...source,
    mode: 'native_com',
  });
  return bridge.ensure({ ...prepared, bounds: { x: 0, y: 0, width: 1280, height: 800 } });
}

export function NativeEmbeddedBrowser({ base, browserId, active, initialState, appWindow, appUrlOpen }: {
  base: TaskBrowserBase; browserId: string; active?: boolean; initialState: LiveState | null;
  appWindow?: boolean; appUrlOpen?: boolean;
}) {
  const bridge = embeddedBrowser()!;
  const slot = useRef<HTMLDivElement>(null);
  const addressInput = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [owner] = useState(() => newId('native-viewer'));
  const [viewportMode, setViewportMode] = useState<BrowserViewportPresetId>('fit');
  const mode = useRef(viewportMode);
  const updateSlot = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    mode.current = viewportMode;
    updateSlot.current?.();
  }, [viewportMode]);
  const [control, setControl] = useState(initialState);
  const [state, setState] = useState<NativeState>();
  const [popup, setPopup] = useState('');
  const [editing, setEditing] = useState(false);
  const [address, setAddress] = useState('');
  const [error, setError] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const attention = control?.attention;
  const confirmSend = async (decision: 'approve' | 'reject') => {
    if (attention?.reason !== 'send_confirmation_required' || confirming) return;
    setConfirming(true);
    try {
      const result = await client.call('task_browsers.confirm_send', {
        ...base, browser_id: browserId, confirmation_id: attention.confirmation_id, decision,
      });
      setControl(result.state);
      setError(false);
    } catch { setError(true); }
    finally { setConfirming(false); }
  };
  const [cookieModalOpen, setCookieModalOpen] = useState(false);
  const [cookieDomainCount, setCookieDomainCount] = useState(0);
  const hasCookieApi = Boolean(bridge.listCookies);
  const agentActive = control?.mode === 'agent' && Boolean(control.controller_session_id);
  const controllerName = useBrowserControllerName(control?.controller_session_id);
  const owned = control?.mode === 'owner' && control.owner_id === owner;
  const url = state?.url || initialState?.url || '';
  const params = useRef({ ...base, browser_id: browserId, owner_id: owner });
  const request = (action: 'take' | 'return' | 'disconnect', epoch?: number) =>
    client.call('task_browsers.control', { ...params.current, action, control_epoch: epoch, automatic: true });

  useEffect(() => {
    if (initialState) setControl(old => !old || old.control_epoch <= initialState.control_epoch ? initialState : old);
  }, [initialState]);

  const refreshCookieBadge = useCallback(() => {
    if (!bridge.listCookies) return;
    void bridge.listCookies(browserId)
      .then((res) => setCookieDomainCount(res.domains.length))
      .catch(() => {});
  }, [bridge, browserId]);

  useEffect(() => {
    if (!active || !hasCookieApi) return;
    refreshCookieBadge();
  }, [active, hasCookieApi, url, refreshCookieBadge]);

  useLayoutEffect(() => {
    const element = slot.current;
    if (!element || !active) return;
    let disposed = false;
    const fail = () => { if (!disposed) setError(true); };
    const sync = syncNativeSlot(bridge, browserId, fail);
    const update = () => {
      if (disposed) return;
      const placement = nativePlacement(element.getBoundingClientRect(), window.innerWidth, window.innerHeight);
      if (nativeOccluded(document, placement) || !element.checkVisibility({ visibilityProperty: true, opacityProperty: true })) {
        sync(null);
        return;
      }
      sync(nativeViewport(placement, mode.current));
    };
    updateSlot.current = update;
    const offState = bridge.onState(event => {
      if (event.browser_id === browserId) setState(event);
    });
    const offPopup = bridge.onPopup(event => {
      if (event.browser_id !== browserId) return;
      try { setPopup(event.open ? new URL(event.url).host : ''); }
      catch { setPopup(''); }
    });
    const offFocus = bridge.onFocus(event => {
      if (event.browser_id === browserId)
        void request('take').then(next => { if (!disposed) setControl(next); }).catch(fail);
    });
    const resize = new ResizeObserver(update);
    resize.observe(element);
    const changes = new MutationObserver(update);
    changes.observe(document.body, { subtree: true, childList: true, attributes: true,
      attributeFilter: ['role', 'hidden', 'class', 'style', 'data-native-browser-occluded'] });
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    window.addEventListener('pagehide', hide);
    document.addEventListener('visibilitychange', update);
    document.addEventListener('transitionend', update);
    function hide() { sync(null); }
    update();
    return () => {
      disposed = true;
      updateSlot.current = null;
      hide();
      offFocus(); offPopup(); offState();
      resize.disconnect(); changes.disconnect();
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
      window.removeEventListener('pagehide', hide);
      document.removeEventListener('visibilitychange', update);
      document.removeEventListener('transitionend', update);
      void request('disconnect').catch(() => {});
    };
  }, [active, bridge, browserId]);

  useEffect(() => {
    if (!active || !owned) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void request('take').then(setControl).catch(() => setError(true));
    }, 10000);
    return () => window.clearInterval(timer);
  }, [active, owned]);

  const navigate = (action: () => Promise<void>) => {
    setError(false);
    void request('take').then(next => { setControl(next); return action(); }).catch(() => setError(true));
  };
  const handoff = () => {
    panel.current?.focus({ preventScroll: true });
    void request('return', control?.control_epoch).then(setControl).catch(() => setError(true));
  };
  const showChrome = !appWindow || appUrlOpen;
  return <div ref={panel} tabIndex={-1} className="task-browser-live" data-presentation="native"
    data-agent-active={agentActive ? '1' : undefined}
    data-app-window={appWindow ? '1' : undefined}
    onKeyDown={event => handleBrowserPaneShortcut(event, addressInput)}>
    {showChrome && <BrowserToolbar address={editing ? address : url} currentUrl={url} inputRef={addressInput}
      canGoBack={Boolean(state?.can_go_back ?? initialState?.can_go_back)}
      canGoForward={Boolean(state?.can_go_forward ?? initialState?.can_go_forward)}
      isLoading={Boolean(state?.loading ?? initialState?.loading)} canStop disabled={false}
      onAddressChange={setAddress} onEditingChange={value => { if (value) setAddress(url); setEditing(value); }}
      onBack={() => navigate(() => bridge.goBack(browserId))}
      onForward={() => navigate(() => bridge.goForward(browserId))}
      onReload={() => navigate(() => bridge.reload(browserId))}
      onStop={() => navigate(() => bridge.stop(browserId))}
      onSubmit={raw => { setEditing(false); navigate(() => bridge.navigate(browserId, browserAddress(raw, url))); }} />}
    {(owned || agentActive || showChrome || error || hasCookieApi) && <div className="task-browser-control">
      <BrowserUploadGrantPills projectId={base.project_id} conversationId={base.target.id} url={url} />
      <BrowserModeBadge mode={control?.mode === 'agent' && !agentActive ? 'idle' : control?.mode ?? 'idle'} controllerName={controllerName} />
      <BrowserUploadProgressBadge upload={control?.upload} />
      <span className="task-browser-controller" title={state?.title}>{error ? tr('浏览器连接异常', 'Browser connection interrupted') : state?.title}</span>
      {hasCookieApi && <button
        type="button"
        className="btn quiet sm native-cookie-btn"
        title={tr('管理隔离配置中的 Cookie 与登录态', 'Manage cookies and saved sessions in this isolated profile')}
        onClick={() => setCookieModalOpen(true)}
      >
        <Icon name="lock" size={13} />
        <span>Cookie</span>
        {cookieDomainCount > 0 ? <span className="native-cookie-badge">{cookieDomainCount}</span> : null}
      </button>}
      {owned && <Button small variant="quiet" onClick={handoff}>{tr('交还 Agent', 'Return to Agent')}</Button>}
    </div>}
    {attention && <div role="status" className="task-browser-control" style={{ background: 'rgba(220, 150, 20, 0.16)' }}>
      {attention.reason === 'send_confirmation_required' ? <>
        <span className="task-browser-controller" title={attention.prompt_preview}>
          {tr('等待发送确认', 'Awaiting send approval')} · {attention.summary} {attention.prompt_preview}
        </span>
        <Button disabled={confirming} title={confirming ? tr('正在处理…', 'Saving decision…') : undefined} onClick={() => void confirmSend('approve')}>{tr('放行发送', 'Approve')}</Button>
        <Button disabled={confirming} title={confirming ? tr('正在处理…', 'Saving decision…') : undefined} onClick={() => void confirmSend('reject')}>{tr('拒绝发送', 'Reject')}</Button>
      </> : <span>{tr('请在下方浏览器中完成人工验证', 'Complete verification in the browser below.')}</span>}
    </div>}
    <div ref={slot} className="task-browser-viewport">
      {popup && <div className="embedded-browser-popup">
        {tr('登录弹窗', 'Sign-in window')} <bdi dir="ltr">{popup}</bdi>
        <button type="button" onClick={() => void bridge.closePopup(browserId).catch(() => setError(true))}>
          {tr('关闭', 'Close')}
        </button>
      </div>}
    </div>
    <div className="task-browser-footer">
      <BrowserViewportPresets value={viewportMode} disabled={!active} onSelect={setViewportMode} />
    </div>
    <BrowserCookieModal
      open={cookieModalOpen}
      browserId={browserId}
      bridge={bridge}
      currentUrl={url}
      onClose={() => setCookieModalOpen(false)}
      onReload={() => navigate(() => bridge.reload(browserId))}
      onChanged={(list) => setCookieDomainCount(list.domains.length)}
    />
  </div>;
}
