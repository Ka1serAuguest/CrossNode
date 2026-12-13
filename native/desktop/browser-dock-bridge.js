(() => {
  if (window.top !== window || !window.__TAURI_INTERNALS__?.invoke) return;
  const windowLabel = __CROSSNODE_WINDOW_LABEL__;
  const invoke = (command, args = {}) => window.__TAURI_INTERNALS__.invoke(command, args);
  let queue = Promise.resolve();
  const serial = (action) => {
    const task = queue.then(action);
    queue = task.catch(() => {});
    return task;
  };
  const subscribe = (name) => {
    const listeners = new Set();
    const api = window.__TAURI_INTERNALS__;
    const handler = api.transformCallback(({ payload }) => {
      for (const listener of listeners) listener(payload);
    });
    invoke('plugin:event|listen', {
      event: 'crossnode://embedded-browser-' + name, target: { kind: 'Webview', label: 'main' }, handler,
    }).catch(() => api.unregisterCallback(handler));
    return (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
  };
  const command = (name) => (browser_id) => invoke('embedded_browser_' + name, { browser_id });
  let revision = Date.now() * 1000;
  const dock = windowLabel === 'main'
    ? {
        windowLabel,
        embeddedBrowser: Object.freeze({
          ensure: (args) => invoke('embedded_browser_ensure', args),
          setBounds: (browser_id, bounds, visible) => invoke('embedded_browser_set_bounds', { browser_id, bounds, visible, revision: ++revision }),
          setVisible: (browser_id, visible) => invoke('embedded_browser_set_visible', { browser_id, visible, revision: ++revision }),
          navigate: (browser_id, url) => invoke('embedded_browser_navigate', { browser_id, url }),
          goBack: command('go_back'), goForward: command('go_forward'),
          reload: command('reload'), stop: command('stop'),
          closePopup: command('close_popup'), close: command('close'),
          listCookies: command('list_cookies'),
          importCookies: (browser_id, cookies) => invoke('embedded_browser_import_cookies', { browser_id, cookies }),
          clearCookies: (browser_id, domain) => invoke('embedded_browser_clear_cookies', { browser_id, ...(domain ? { domain } : {}) }),
          onState: subscribe('state'), onPopup: subscribe('popup'), onFocus: subscribe('focus'),
        }),
        setBrowserDock: (request) => serial(() => invoke('set_browser_dock', { request })),
        getBrowserDock: () => invoke('get_browser_dock'),
      }
    : { windowLabel, closeBrowserViewer: () => serial(() => invoke('close_browser_viewer')) };
  Object.defineProperty(window, '__crossnodeBrowserDock', {
    value: Object.freeze(dock), writable: false, configurable: false,
  });
})();
