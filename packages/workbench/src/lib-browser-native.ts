export type NativeBounds = { x: number; y: number; width: number; height: number };
export type NativeState = {
  browser_id: string; title: string; url: string; can_go_back: boolean; can_go_forward: boolean; loading: boolean;
};
type Subscription<T> = (callback: (event: T) => void) => () => void;
type Command = (id: string) => Promise<void>;
export interface EmbeddedBrowser {
  ensure(input: {
    browser_id: string; profile_id: string; user_data_dir: string; proxy_url: string;
    initial_url?: string; bounds: NativeBounds;
  }): Promise<{ cdp_url: string; target_hint: string }>;
  setBounds(id: string, bounds: NativeBounds, visible: boolean): Promise<void>;
  setVisible(id: string, visible: boolean): Promise<void>;
  navigate(id: string, url: string): Promise<void>;
  goBack: Command;
  goForward: Command;
  reload: Command;
  stop: Command;
  closePopup: Command;
  close: Command;
  onState: Subscription<NativeState>;
  onPopup: Subscription<{ browser_id: string; open: boolean; url: string }>;
  onFocus: Subscription<{ browser_id: string }>;
}

export function embeddedBrowser() {
  return (window as Window & { crossnodeDesktop?: { embeddedBrowser?: EmbeddedBrowser } })
    .crossnodeDesktop?.embeddedBrowser;
}

export const occlusionSelector =
  '[role="dialog"], [role="menu"], [role="listbox"], .modal-backdrop, .browser-settings-popover, [data-native-browser-occluded="true"]';

export function nativeOccluded(doc: Pick<Document, 'hidden' | 'querySelectorAll'>) {
  if (doc.hidden) return true;
  for (const element of doc.querySelectorAll(occlusionSelector)) {
    if (element.getClientRects().length && element.checkVisibility({ visibilityProperty: true })) return true;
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
