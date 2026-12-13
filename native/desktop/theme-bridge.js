(() => {
  if (window.top !== window) return;
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  const dock = window.__crossnodeBrowserDock;
  const windowLabel = dock?.windowLabel === 'browser-dock' ? 'browser-dock' : 'main';
  let queue = Promise.resolve();
  let applied;
  function setTheme(mode) {
    if (!['auto', 'light', 'dark'].includes(mode))
      return Promise.reject(new Error('INVALID_THEME'));
    const theme = mode === 'auto' ? (media.matches ? 'dark' : 'light') : mode;
    const task = queue.then(async () => {
      if (applied === theme) return;
      const invoke = window.__TAURI_INTERNALS__?.invoke;
      if (!invoke) throw new Error('DESKTOP_BRIDGE_UNAVAILABLE');
      await invoke('plugin:window|set_theme', { label: windowLabel, value: theme });
      applied = theme;
    });
    queue = task.catch(() => {});
    return task;
  }
  function invokeWindow(command, args) {
    const invoke = window.__TAURI_INTERNALS__?.invoke;
    if (!invoke) return Promise.reject(new Error('DESKTOP_BRIDGE_UNAVAILABLE'));
    return invoke(command, args);
  }
  const windowControls =
    windowLabel === 'main' && window.__crossnodeCustomChrome === true
      ? Object.freeze({
          platform: 'win32',
          minimize: () => invokeWindow('plugin:window|minimize', { label: windowLabel }),
          toggleMaximize: () => invokeWindow('plugin:window|toggle_maximize', { label: windowLabel }),
          close: () => invokeWindow('plugin:window|close', { label: windowLabel }),
          startDragging: () => invokeWindow('plugin:window|start_dragging', { label: windowLabel }),
          startResizeDragging: (direction) =>
            invokeWindow('plugin:window|start_resize_dragging', {
              label: windowLabel,
              value: direction,
            }),
          getState: async () => {
            const [maximized, fullscreen] = await Promise.all([
              invokeWindow('plugin:window|is_maximized', { label: windowLabel }),
              invokeWindow('plugin:window|is_fullscreen', { label: windowLabel }),
            ]);
            return { maximized: Boolean(maximized), fullscreen: Boolean(fullscreen) };
          },
        })
      : undefined;
  Object.defineProperty(window, 'crossnodeDesktop', {
    value: Object.freeze({
      protocol: dock?.nativeBrowser ? 3 : dock ? 2 : 1,
      setTheme,
      windowLabel,
      ...(typeof dock?.setBrowserDock === 'function' ? { setBrowserDock: dock.setBrowserDock } : {}),
      ...(typeof dock?.getBrowserDock === 'function' ? { getBrowserDock: dock.getBrowserDock } : {}),
      ...(typeof dock?.snapLeftForEdge === 'function' ? { snapLeftForEdge: dock.snapLeftForEdge } : {}),
      ...(typeof dock?.closeBrowserViewer === 'function' ? { closeBrowserViewer: dock.closeBrowserViewer } : {}),
      ...(dock?.embeddedBrowser ? { embeddedBrowser: dock.embeddedBrowser } : {}),
      ...(dock?.nativeBrowser ? { nativeBrowser: true } : {}),
      ...(typeof dock?.setBrowserView === 'function' ? { setBrowserView: dock.setBrowserView } : {}),
      ...(typeof dock?.releaseBrowserView === 'function' ? { releaseBrowserView: dock.releaseBrowserView } : {}),
      ...(typeof dock?.focusBrowserView === 'function' ? { focusBrowserView: dock.focusBrowserView } : {}),
      ...(windowControls ? { windowControls } : {}),
    }),
    writable: false,
    configurable: false,
  });
  function sync() {
    const mode = document.documentElement?.getAttribute('data-theme') || 'auto';
    setTheme(mode).catch(() =>
      window.dispatchEvent(new CustomEvent('crossnode:desktop-theme-error')),
    );
  }
  function attach() {
    new MutationObserver(sync).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    media.addEventListener('change', sync);
    sync();
  }
  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', attach, { once: true });
  else attach();
})();
