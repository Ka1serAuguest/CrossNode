export const NATIVE_WEB_PROFILE = 'native-web';

export type NativeBounds = { x: number; y: number; width: number; height: number };
export type NativeState = {
  browser_id: string; title: string; url: string; can_go_back: boolean; can_go_forward: boolean; loading: boolean;
};
export type CookieDomainSummary = {
  domain: string;
  count: number;
  http_only_count: number;
  secure_count: number;
  session_count: number;
};
export type CookieListResult = {
  total_cookies: number;
  domains: CookieDomainSummary[];
};
export type NativeCookieInput = {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  http_only?: boolean;
  secure?: boolean;
  same_site?: 'none' | 'lax' | 'strict';
};
export type CookieImportResult = {
  imported: number;
  skipped: number;
  domains: string[];
};
export type CookieClearResult = {
  deleted: number;
};
export type NativeEnsureResult =
  | { bridge_mode: 'native_com'; native_url: string; target_hint: string }
  | { bridge_mode?: 'cdp'; cdp_url: string; target_hint: string };

type Subscription<T> = (callback: (event: T) => void) => () => void;
type Command = (id: string) => Promise<void>;
export interface EmbeddedBrowser {
  ensure(input: {
    browser_id: string;
    profile_id: string;
    user_data_dir: string;
    proxy_url?: string | null;
    bridge_mode?: 'native_com' | 'cdp';
    initial_url?: string;
    bounds: NativeBounds;
  }): Promise<NativeEnsureResult>;
  setBounds(id: string, bounds: NativeBounds, visible: boolean): Promise<void>;
  setVisible(id: string, visible: boolean): Promise<void>;
  navigate(id: string, url: string): Promise<void>;
  goBack: Command;
  goForward: Command;
  reload: Command;
  stop: Command;
  closePopup: Command;
  close: Command;
  listCookies?(id: string): Promise<CookieListResult>;
  importCookies?(id: string, cookies: NativeCookieInput[]): Promise<CookieImportResult>;
  clearCookies?(id: string, domain?: string): Promise<CookieClearResult>;
  onState: Subscription<NativeState>;
  onPopup: Subscription<{ browser_id: string; open: boolean; url: string }>;
  onFocus: Subscription<{ browser_id: string }>;
}

export function embeddedBrowser() {
  return (window as Window & { crossnodeDesktop?: { embeddedBrowser?: EmbeddedBrowser } })
    .crossnodeDesktop?.embeddedBrowser;
}

export const globalOcclusionSelector =
  '.modal-backdrop, [aria-modal="true"], [data-native-browser-occluded="true"]';
export const overlayOcclusionSelector =
  '[role="dialog"], [role="menu"], [role="listbox"], .browser-settings-popover';
export const occlusionSelector =
  globalOcclusionSelector + ', ' + overlayOcclusionSelector;

function rectsOverlap(a: NativeBounds, b: NativeBounds): boolean {
  return a.width > 0 && a.height > 0 && b.width > 0 && b.height > 0 &&
    a.x < b.x + b.width && a.x + a.width > b.x &&
    a.y < b.y + b.height && a.y + a.height > b.y;
}

export function nativeOccluded(
  doc: Pick<Document, 'hidden' | 'querySelectorAll'>,
  slotRect?: NativeBounds | null,
) {
  if (doc.hidden) return true;
  for (const element of doc.querySelectorAll(occlusionSelector)) {
    if (!element.getClientRects().length || !element.checkVisibility({ visibilityProperty: true })) continue;
    const isGlobal = typeof element.matches === 'function' && element.matches(globalOcclusionSelector);
    if (isGlobal) return true;
    if (element.classList?.contains('turn-nav-bar-list')) continue;
    if (slotRect && typeof element.getBoundingClientRect === 'function') {
      const box = element.getBoundingClientRect();
      if (rectsOverlap({ x: box.left, y: box.top, width: box.width, height: box.height }, slotRect)) return true;
      continue;
    }
    return true;
  }
  return false;
}

export function nativePlacement(slot: NativeBounds, width: number, height: number) {
  const x = Math.max(0, slot.x), y = Math.max(0, slot.y);
  return {
    x, y, width: Math.max(0, Math.min(slot.x + slot.width, width) - x),
    height: Math.max(0, Math.min(slot.y + slot.height, height) - y),
  };
}

export function syncNativeSlot(bridge: EmbeddedBrowser, id: string, failed: () => void) {
  let last: NativeBounds | undefined;
  let shown: boolean | undefined;
  return (rect: NativeBounds | null) => {
    const visible = Boolean(rect && rect.width > 0 && rect.height > 0);
    if (visible && rect && (!last || last.x !== rect.x || last.y !== rect.y ||
        last.width !== rect.width || last.height !== rect.height)) {
      last = rect;
      void bridge.setBounds(id, rect, true).catch(failed);
    } else if (shown !== visible) {
      void bridge.setVisible(id, visible).catch(failed);
    }
    shown = visible;
  };
}
