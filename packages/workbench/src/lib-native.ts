type TauriInternals = {
  invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
};

function internals(): TauriInternals | null {
  return (window as Window & { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__ ?? null;
}

function browserNotification(title: string, body: string): void {
  if (!('Notification' in window)) return;
  if (Notification.permission === 'granted') {
    new Notification(title, { body });
    return;
  }
  if (Notification.permission === 'default') {
    void Notification.requestPermission().then((permission) => {
      if (permission === 'granted') new Notification(title, { body });
    });
  }
}

/** Native notification is best-effort: a browser preview must keep working. */
export function notifyNative(title: string, body: string): void {
  const invoke = internals()?.invoke;
  if (!invoke) {
    browserNotification(title, body);
    return;
  }
  void invoke('plugin:notification|notify', { options: { title, body } }).catch(() =>
    browserNotification(title, body),
  );
}

/** Local desktop timing only. Browsers and older shells need no bridge. */
export function reportStartupPhase(phase: string): void {
  if (!(window as Window & { __crossnodeCustomChrome?: boolean }).__crossnodeCustomChrome) return;
  void internals()?.invoke?.('startup_phase', { phase }).catch(() => {});
}

export function setNativeTitle(title: string): void {
  void internals()?.invoke?.('plugin:window|set_title', { label: 'main', value: title }).catch(() => {});
}

/** Flash the taskbar icon while the window is not focused. */
export function requestNativeAttention(): void {
  void internals()
    ?.invoke?.('plugin:window|request_user_attention', { label: 'main', requestType: 'critical' })
    .catch(() => {});
}
