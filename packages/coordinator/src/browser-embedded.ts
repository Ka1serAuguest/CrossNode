import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { fail } from '../../contracts/src/index.ts';
import type { SharedBrowserProxy } from './browser-shared-proxy.ts';

export type NativeAttachment = { cdp_url: string; target_hint: string };
type Network = Awaited<ReturnType<SharedBrowserProxy['registerNative']>>;
type Profile = {
  dir: string;
  network: Promise<Network>;
  refs: number;
  connection?: Promise<Browser>;
  endpoint?: string;
  targets: Set<string>;
};
type Reservation = {
  scope: string;
  profileId: string;
  profile: Profile;
  timer: NodeJS.Timeout;
};

export function nativeCdpPort(url: string) {
  const match = /^http:\/\/(?:127\.0\.0\.1|localhost):([1-9]\d{0,4})\/?$/.exec(url);
  if (!match || Number(match[1]) > 65535)
    fail('SCOPE_DENIED', 'Embedded CDP requires an explicit loopback HTTP port.');
  return Number(match[1]);
}

async function findTarget(context: BrowserContext, target: string) {
  const matches = async (page: Page) => {
    const session = await context.newCDPSession(page);
    try {
      const { targetInfo } = await session.send('Target.getTargetInfo');
      return targetInfo.targetId === target && targetInfo.type === 'page' && !targetInfo.openerId;
    } finally {
      await session.detach().catch(() => {});
    }
  };
  // A controller may have been created while Playwright was attaching to the profile.
  for (let attempt = 0; attempt < 30; attempt++) {
    for (const page of context.pages()) {
      if (await matches(page).catch(() => false)) return page;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  fail('NOT_FOUND', 'Embedded page target is unavailable.');
}

export class EmbeddedBrowsers {
  private profiles = new Map<string, Profile>();
  private pending = new Map<string, Reservation>();

  async prepare(proxy: SharedBrowserProxy, scope: string, id: string, persistentId: string | null) {
    const root = process.env.CROSSNODE_EMBEDDED_BROWSER_ROOT;
    if (!root || !path.isAbsolute(root)) fail('UNSUPPORTED', 'Embedded browser requires the desktop shell.');
    if (this.pending.size >= 24 || this.pending.has(id)) fail('BUSY', 'Browser preparation is busy.');
    const profileId = persistentId ?? 'temporary_' + randomUUID();
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(profileId)) fail('INVALID_REQUEST', 'Invalid profile.');
    const dir = path.join(root, profileId);
    let profile = this.profiles.get(profileId);
    if (!profile) {
      profile = { dir, network: proxy.registerNative(), refs: 0, targets: new Set() };
      this.profiles.set(profileId, profile);
    }
    profile.refs++;
    const timer = setTimeout(() => this.cancel(id), 45_000);
    timer.unref();
    this.pending.set(id, { scope, profileId, profile, timer });
    try {
      const { proxy_url } = await profile.network;
      await mkdir(dir, { recursive: true });
      return { browser_id: id, profile_id: profileId, user_data_dir: dir, proxy_url };
    } catch (error) {
      this.cancel(id);
      throw error;
    }
  }

  private release({ profileId, profile }: Reservation) {
    if (--profile.refs) return;
    this.profiles.delete(profileId);
    void profile.network.then(({ network }) => network.unregister()).catch(() => {});
    if (profileId.startsWith('temporary_'))
      void rm(profile.dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }).catch(() => {});
  }

  cancel(id: string) {
    const reservation = this.pending.get(id);
    if (!reservation) return;
    clearTimeout(reservation.timer);
    this.pending.delete(id);
    this.release(reservation);
  }

  async forget(id: string) {
    const root = process.env.CROSSNODE_EMBEDDED_BROWSER_ROOT;
    if (root && /^named_[a-f0-9]+$/.test(id))
      await rm(path.join(root, id), { recursive: true, force: true, maxRetries: 6, retryDelay: 200 }).catch(() => {});
  }

  close() {
    for (const id of this.pending.keys()) this.cancel(id);
  }

  async attach(scope: string, id: string, profileId: string | null, attachment: NativeAttachment) {
    const port = nativeCdpPort(attachment.cdp_url);
    const reservation = this.pending.get(id);
    if (!reservation || reservation.scope !== scope ||
      (profileId ? reservation.profileId !== profileId : !reservation.profileId.startsWith('temporary_')))
      fail('SCOPE_DENIED', 'Native browser preparation is missing or expired.');
    this.pending.delete(id);
    clearTimeout(reservation.timer);
    const { profile } = reservation;
    const target = attachment.target_hint;
    try {
      // Pin both the TCP port and the WebSocket path to the shell-managed profile.
      // Never follow a discovery redirect or accept a WebSocket host from the client.
      const active = await readFile(path.join(profile.dir, 'EBWebView', 'DevToolsActivePort'), 'utf8')
        .catch(() => readFile(path.join(profile.dir, 'DevToolsActivePort'), 'utf8'));
      const [actual, socket] = active.split(/\r?\n/);
      if (actual !== String(port) || !socket || !/^\/devtools\/browser\/[\w-]+$/.test(socket))
        fail('SCOPE_DENIED', 'CDP endpoint does not belong to the prepared profile.');
      const endpoint = 'ws://127.0.0.1:' + port + socket;
      if (profile.endpoint && profile.endpoint !== endpoint) fail('SCOPE_DENIED', 'CDP profile changed.');
      profile.endpoint = endpoint;
      const { chromium } = await import('playwright-core');
      profile.connection ??= chromium.connectOverCDP(endpoint, { noDefaults: true, timeout: 8000 });
      const browser = await profile.connection;
      const context = browser.contexts()[0];
      if (!context) fail('NOT_FOUND', 'Embedded browser has no default context.');
      const page = await findTarget(context, target);
      if (profile.targets.has(target) || page.url() !== 'about:blank')
        fail('SCOPE_DENIED', 'Expected a fresh, unbound controller.');
      const { network, probe } = await profile.network;
      // A machine policy can override Chromium's proxy switch. Verify the actual
      // route from the blank controller before sending any requested website URL.
      if (!probe.seen) {
        await page.evaluate(url => fetch(url, { mode: 'no-cors', cache: 'no-store', signal: AbortSignal.timeout(3500) })
          .then(() => {}).catch(() => {}), probe.url);
        if (!probe.seen) fail('NATIVE_ATTACH_FAILED', 'Embedded proxy verification failed.');
      }
      if (profile.targets.has(target)) fail('SCOPE_DENIED', 'Controller is already bound.');
      profile.targets.add(target);
      const release = async () => {
        if (!profile.targets.delete(target)) return;
        try {
          if (!page.isClosed()) await page.close();
        } finally {
          this.release(reservation);
        }
      };
      return { browser, context, page, network, release };
    } catch (error) {
      this.release(reservation);
      if ((error as { code?: string }).code === 'SCOPE_DENIED') throw error;
      fail('NATIVE_ATTACH_FAILED', 'Could not connect to the embedded browser.');
    }
  }
}
