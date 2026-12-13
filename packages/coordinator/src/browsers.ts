import type { Browser, BrowserContext, Page } from 'playwright-core';
import type { Host } from '../../p0-host/src/host.ts';
import { CrossnodeError, fail } from '../../contracts/src/index.ts';
import { requestErrorOutcome } from '../../contracts/src/request-outcome.ts';
import { BROWSER_CLEANUP_UNCONFIRMED, setBrowserRecovery, type BrowserRecovery } from '../../contracts/src/browser-recovery.ts';
import type { Artifacts } from './artifacts.ts';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EmbeddedBrowsers, nativeCdpPort, type NativeAttachment } from './browser-embedded.ts';
import { BrowserLive } from './browser-live.ts';
import type {
  BrowserActor,
  BrowserLiveFrame,
  BrowserLiveState,
  BrowserOwnerInput,
  BrowserViewport,
  PickedElement,
  PickedElementRect,
} from './browser-live.ts';
import {
  browserOpenFailureMessage,
  sanitizeBrowserDisplayUrl,
  type BrowserPopupNotice,
  type NewWindowRequest,
} from './browser-diagnostics.ts';
export { browserOpenFailureMessage };
import { PublicBrowserProxy, publicBrowserTarget, serviceBrowserTarget } from './browser-network.ts';
import type { BrowserNavigationMode } from './browser-network.ts';
import type { BrowserOpenTiming } from './browser-open-timing.ts';
import { BrowserAxTracker, type BrowserAxSnapshotResult } from './browser-ax.ts';
import { BrowserObserver, type BrowserDiagnosticsSummary } from './browser-observer.ts';
import {
  captureSmartScreenshot,
  executeBrowserEval,
  executeBrowserStep,
  getRecipeFallbackGuidance,
  inspectSendSubmission,
  VIEWPORT_PRESETS,
  type BrowserActionStepInput,
  type BrowserBatchStepOutcome,
  type BrowserEmulateInput,
  type BrowserEvalInput,
  type BrowserScreenshotOptions,
  type WebAiRecipeFallbackGuidance,
} from './browser-actions.ts';
import type { BrowserAttention, WebAiRecipe } from '../../contracts/src/browser-target.ts';
import { webAiRecipe } from './browser-web-ai-hub.ts';
import { SharedBrowserProxy, type SharedProxyRegistration } from './browser-shared-proxy.ts';
import { BrowserDaemonPool, BrowserProfileStore, type BrowserProfileRecord } from './browser-daemon.ts';
import { diagnoseBrowserLaunchFailure } from './browser-runtime-installer.ts';
import {
  EdgeBridgeManager,
  EdgeBridgeSurface,
  validateEdgeBridgeUrl,
  type EdgeWindowBounds,
} from './browser-edge-bridge.ts';
export type { BrowserActionStepInput, BrowserBatchStepOutcome, BrowserEmulateInput, BrowserEvalInput, BrowserScreenshotOptions, BrowserProfileRecord, EdgeWindowBounds };
interface Surface {
  channel: BrowserCreateOptions['channel'];
  id: string;
  project_id: string;
  origin: string;
  display_origin?: string;
  navigation_mode: BrowserNavigationMode;
  network?: PublicBrowserProxy;
  sharedProxyReg?: SharedProxyRegistration;
  daemonRelease?: () => Promise<void>;
  profile_id: string | null;
  daemon_id: string | null;
  isolated_profile: boolean;
  browser: Browser;
  context: BrowserContext;
  page: Page;
  edgeBridge?: EdgeBridgeSurface;
  interaction: BrowserLive;
  ax: BrowserAxTracker;
  observer: BrowserObserver;
  cleanupListeners?: () => void;
  events: Array<{ sequence: number; kind: string; data: unknown; at: string }>;
  sequence: number;
}
type BrowserStatus =
  'creating' | 'running' | 'closed' | 'closed_after_restart' | 'closed_unexpected' | 'failed';
export interface BrowserInfo {
  id: string;
  project_id: string;
  origin: string;
  navigation_mode: BrowserNavigationMode;
  url: string;
  isolated_profile: boolean;
  profile_id?: string | null;
  daemon_id?: string | null;
  restorable?: boolean;
  headless: boolean;
  presentation: 'native' | 'stream' | 'edge_bridge';
  status: BrowserStatus;
  active: boolean;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  cleanup_pending?: boolean;
  /** Historical URLs omit credentials, queries, fragments, and launch codes. */
  last_url: string | null;
}
export interface BrowserListOptions {
  include_closed?: boolean;
  limit?: number;
  before?: string;
}
export interface BrowserPrewarmScope {
  scope_key: string;
  project_id: string;
  target: { kind: 'conversation' | 'team_conversation'; id: string };
  origin: string;
  onClaim?: (standbyId: string, browserId: string) => void;
}
export interface BrowserPrewarmOptions {
  standby_id: string;
  scope_key: string;
  project_id: string;
  target: { kind: 'conversation' | 'team_conversation'; id: string };
  origin: string;
  channel: 'msedge' | 'chrome';
  width: number;
  height: number;
  onDiscard?: () => Promise<void> | void;
}
interface StandbySurface {
  standbyId: string;
  scopeKey: string;
  projectId: string;
  target: { kind: 'conversation' | 'team_conversation'; id: string };
  origin: string;
  width: number;
  height: number;
  network?: PublicBrowserProxy;
  browser: Browser;
  context: BrowserContext;
  page: Page;
  createdAt: number;
  idleTimer: ReturnType<typeof setTimeout>;
  onDiscard?: () => Promise<void> | void;
  discardNotified: boolean;
  dead: boolean;
  claimed: boolean;
  claimedSurface?: Surface;
}
export interface BrowserCreateOptions {
  id: string;
  url: string;
  channel: 'msedge' | 'chrome';
  width: number;
  height: number;
  navigation_mode?: BrowserNavigationMode;
  /** Profile mode: 'ephemeral' (isolated temp context on shared daemon), 'project' (project persistent profile), or 'named'. */
  profile_mode?: 'project' | 'ephemeral' | 'named';
  /** Explicit persistent profile ID (implies persistent context). */
  profile_id?: string;
  /** Logical origin shown and persisted in redacted history when runtime traffic uses a temporary forward port. */
  display_origin?: string;
  engine?: 'edge_bridge' | 'embedded';
  native?: NativeAttachment;
  native_target?: { project_id: string; target: { kind: 'conversation' | 'team_conversation'; id: string } };
  /** Whether to capture an initial page snapshot after initial commit. Defaults to true. */
  initial_snapshot?: boolean;
  /** Optional standby prewarm scope (used for project_file previews). */
  prewarm_scope?: BrowserPrewarmScope;
  /** In-process stage timing owned by the caller; never serialized into native requests. */
  timing?: BrowserOpenTiming;
}

export const bundledMacosBrowserPath = fileURLToPath(
  new URL('../../../dist/native/browser/chrome-headless-shell', import.meta.url),
);

/** macOS has no WebView2/CDP child surface. Prefer an installed Chromium browser
 * (Chrome, Edge, Arc, Brave, Chromium, Vivaldi) and fall back to the bundled
 * Playwright chromium-headless-shell shipped inside the macOS runtime. */
export function streamBrowserLaunchOptions(channel: BrowserCreateOptions['channel'], options: {
  platform?: NodeJS.Platform; home?: string; exists?: (file: string) => boolean; bundledPath?: string;
} = {}): {channel: BrowserCreateOptions['channel']} | {executablePath: string} {
  if ((options.platform ?? process.platform) !== 'darwin') return {channel};
  const exists = options.exists ?? existsSync;
  const primary = {
    chrome: 'Google Chrome.app/Contents/MacOS/Google Chrome',
    msedge: 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  };
  const secondary = [
    'Arc.app/Contents/MacOS/Arc',
    'Brave Browser.app/Contents/MacOS/Brave Browser',
    'Chromium.app/Contents/MacOS/Chromium',
    'Vivaldi.app/Contents/MacOS/Vivaldi',
    'Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  ];
  const candidates = [
    primary[channel],
    primary[channel === 'chrome' ? 'msedge' : 'chrome'],
    ...secondary,
  ];
  const directories = ['/Applications', path.posix.join(options.home ?? os.homedir(), 'Applications')];
  for (const relative of candidates)
    for (const directory of directories) {
      const file = path.posix.join(directory, relative);
      if (exists(file)) return {executablePath: file};
    }
  const bundled = options.bundledPath ?? bundledMacosBrowserPath;
  if (bundled && exists(bundled)) return {executablePath: bundled};
  fail('BROWSER_NOT_INSTALLED', 'Install Google Chrome, Microsoft Edge, or another Chromium browser to use the macOS task browser.');
}
/** Defaults here preserve Owner API behaviour. Agent schemas select compact explicitly. */
export interface BrowserSnapshotOptions {
  detail?: 'compact' | 'full';
  selector?: string;
  max_text_chars?: number;
  max_elements?: number;
  diff?: boolean;
  include_hidden?: boolean;
  diag_after?: number;
  events_after?: number;
  event_limit?: number;
}
const snapshotOptionsSchema = z
  .object({
    detail: z.enum(['compact', 'full']).default('full'),
    selector: z.string().min(1).max(500).optional(),
    max_text_chars: z.number().int().min(1).max(60000).optional(),
    max_elements: z.number().int().min(0).max(150).optional(),
    diff: z.boolean().optional(),
    include_hidden: z.boolean().optional(),
    diag_after: z.number().int().min(0).optional(),
    events_after: z.number().int().min(0).optional(),
    event_limit: z.number().int().min(0).max(50).optional(),
  })
  .strict();

export class Browsers {
  live = new Map<string, Surface>();
  onTabClosed?: (id: string) => void;
  onNewWindow?: (browserId: string, request: NewWindowRequest) => unknown;
  private creating = new Map<string, { projectId: string; abort: AbortController; done: Promise<unknown> }>();
  private closingBrowsers = new Map<string, { projectId: string; done: Promise<void> }>();
  private closing?: Promise<void>;
  private standby?: StandbySurface;
  private prewarming?: {
    standbyId: string;
    scopeKey: string;
    projectId: string;
    target: { kind: 'conversation' | 'team_conversation'; id: string };
    origin: string;
    abort: AbortController;
    done: Promise<StandbySurface | null>;
  };
  /** Idle TTL for the global standby prewarmed browser (default 5 minutes). */
  prewarmIdleMs = 5 * 60 * 1000;
  private readonly stateDir: string;
  readonly profiles: BrowserProfileStore;
  private sharedProxyPromise?: Promise<SharedBrowserProxy>;
  private sharedProxy?: SharedBrowserProxy;
  private daemonPool?: BrowserDaemonPool;
  readonly embedded = new EmbeddedBrowsers();
  readonly edgeBridge: EdgeBridgeManager;

  canUseEdgeBridge(url?: string): boolean {
    if (!this.edgeBridge.isAvailable()) return false;
    if (Boolean((SharedBrowserProxy.open as { mock?: unknown }).mock)) return false;
    if (url) {
      try {
        const hostname = new URL(url).hostname.toLowerCase();
        if (hostname === 'test' || hostname.endsWith('.test')) return false;
      } catch {
        // Ignore malformed URL here; main validator handles it.
      }
    }
    return true;
  }

  setAllowLoopbackForTests(allow: boolean): void {
    this.edgeBridge.allowLoopbackForTests = allow;
  }

  async prepareNative(host: Host, target: NonNullable<BrowserCreateOptions['native_target']>['target'], id: string, profileId: string | null) {
    if (this.closing || host.closed) fail('CANCELLED', 'Browser owner is closing.');
    if (this.db.prepare('SELECT 1 FROM browser_instances WHERE id=?').get(id))
      fail('VERSION_CONFLICT', 'Browser ID already exists.');
    const { proxy } = await this.ensureSharedInfra();
    return this.embedded.prepare(proxy, JSON.stringify([host.config.workspace.id, target.kind, target.id]), id, profileId);
  }

  private guardedProfiles = new WeakSet<BrowserContext>();
  artifacts: Artifacts;
  db: DatabaseSync;
  constructor(
    artifacts: Artifacts,
    db: DatabaseSync,
    stateDir?: string,
    options?: { allowLoopbackForTests?: boolean; edgeExecutablePath?: string | null },
  ) {
    this.artifacts = artifacts;
    this.db = db;
    this.stateDir = stateDir ?? path.join(os.tmpdir(), 'crossnode-browser-state');
    this.profiles = new BrowserProfileStore(db, this.stateDir);
    this.edgeBridge = new EdgeBridgeManager({
      stateDir: this.stateDir,
      allowLoopbackForTests: options?.allowLoopbackForTests,
      executablePath: options?.edgeExecutablePath,
    });
    db.exec(
      'CREATE TABLE IF NOT EXISTS browser_instances(id TEXT PRIMARY KEY,project_id TEXT NOT NULL,origin TEXT NOT NULL,status TEXT NOT NULL,created_at TEXT NOT NULL)',
    );
    const columns = new Set(
      db
        .prepare('PRAGMA table_info(browser_instances)')
        .all()
        .map((row) => String(row.name)),
    );
    for (const name of ['last_url', 'updated_at', 'closed_at', 'profile_id', 'daemon_id'])
      if (!columns.has(name)) db.exec('ALTER TABLE browser_instances ADD COLUMN ' + name + ' TEXT');
    if (!columns.has('navigation_mode')) db.exec("ALTER TABLE browser_instances ADD COLUMN navigation_mode TEXT NOT NULL DEFAULT 'service'");
    if (!columns.has('presentation')) db.exec("ALTER TABLE browser_instances ADD COLUMN presentation TEXT NOT NULL DEFAULT 'stream'");
    if (!columns.has('restorable')) db.exec('ALTER TABLE browser_instances ADD COLUMN restorable INTEGER NOT NULL DEFAULT 0');
    db.exec(`CREATE INDEX IF NOT EXISTS browser_instances_project_history
      ON browser_instances(project_id,created_at DESC,id DESC)`);
    db.prepare('UPDATE browser_instances SET updated_at=created_at WHERE updated_at IS NULL').run();
    const restartedAt = new Date().toISOString();
    db.prepare(
      "UPDATE browser_instances SET status='closed_after_restart',updated_at=?,closed_at=? WHERE status IN ('creating','running')",
    ).run(restartedAt, restartedAt);
  }
  private async ensureSharedInfra(): Promise<{ proxy: SharedBrowserProxy; pool: BrowserDaemonPool }> {
    if (!this.sharedProxyPromise) {
      this.sharedProxyPromise = SharedBrowserProxy.open().then((proxy) => {
        this.sharedProxy = proxy;
        return proxy;
      }).catch((error) => {
        this.sharedProxyPromise = undefined;
        throw error;
      });
    }
    const proxy = await this.sharedProxyPromise;
    if (!this.daemonPool) {
      this.daemonPool = new BrowserDaemonPool({
        profiles: this.profiles,
        proxy,
        stateDir: this.stateDir,
        acceptDownloads: true,
      });
    }
    return { proxy, pool: this.daemonPool };
  }
  daemonStats() {
    return {
      daemon: this.daemonPool?.stats() ?? {
        ephemeralRunning: false,
        ephemeralContexts: 0,
        persistentProfiles: 0,
        totalActivePages: 0,
      },
      proxy: this.sharedProxy?.stats() ?? null,
    };
  }
  activeCreations(): Array<{ browser_id: string; project_id: string }> {
    const items: Array<{ browser_id: string; project_id: string }> = [];
    for (const [browserId, entry] of this.creating) {
      if (!this.live.has(browserId)) {
        items.push({ browser_id: browserId, project_id: entry.projectId });
      }
    }
    return items;
  }
  prewarmEnabled(): boolean {
    return process.env.CROSSNODE_BROWSER_PREWARM !== '0';
  }
  prewarmStatus(): {
    state: 'empty' | 'warming' | 'ready';
    scope_key?: string;
    project_id?: string;
    origin?: string;
    standby_id?: string;
  } {
    if (this.standby && !this.standby.dead && !this.standby.claimed) {
      return {
        state: 'ready',
        scope_key: this.standby.scopeKey,
        project_id: this.standby.projectId,
        origin: this.standby.origin,
        standby_id: this.standby.standbyId,
      };
    }
    if (this.prewarming) {
      return {
        state: 'warming',
        scope_key: this.prewarming.scopeKey,
        project_id: this.prewarming.projectId,
        origin: this.prewarming.origin,
        standby_id: this.prewarming.standbyId,
      };
    }
    return { state: 'empty' };
  }
  private async notifyStandbyDiscard(entry: StandbySurface): Promise<void> {
    if (entry.discardNotified) return;
    entry.discardNotified = true;
    await Promise.resolve(entry.onDiscard?.()).catch(() => {});
  }
  private resetStandbyIdleTimer(entry: StandbySurface) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      void this.discardStandby(entry);
    }, this.prewarmIdleMs);
    entry.idleTimer.unref();
  }
  private async installContextGuards(
    context: BrowserContext,
    page: Page,
    mode: BrowserNavigationMode,
    origin: string,
    getSurface: () => Surface | undefined,
    current: () => void,
  ) {
    const popupRequests = new WeakMap<Page, { url: string; method: string; isNavigation: boolean }>();
    const orphanPopupNavRequests: Array<{ url: string; method: string; isNavigation: boolean; at: number }> = [];
    await context.route('**/*', async (route) => {
      const surface = getSurface();
      if (!surface) {
        if (route.request().url() === 'about:blank') await route.continue();
        else await route.abort();
        return;
      }
      let requestPage: Page | undefined;
      let frameUnavailable = false;
      try { requestPage = route.request().frame().page(); } catch { frameUnavailable = true; }
      if (requestPage && requestPage !== page) {
        if (route.request().isNavigationRequest() || !popupRequests.has(requestPage)) {
          popupRequests.set(requestPage, {
            url: route.request().url(),
            method: route.request().method(),
            isNavigation: route.request().isNavigationRequest(),
          });
        }
        await route.abort();
        return;
      }
      if (frameUnavailable && route.request().isNavigationRequest()) {
        orphanPopupNavRequests.push({
          url: route.request().url(),
          method: route.request().method(),
          isNavigation: true,
          at: Date.now(),
        });
        if (orphanPopupNavRequests.length > 16) orphanPopupNavRequests.shift();
        await route.abort();
        return;
      }
      const url = new URL(route.request().url());
      let allowed = url.origin === origin;
      if (mode === 'public_web') {
        try { publicBrowserTarget(url.href); allowed = true; }
        catch { allowed = false; }
      }
      if (allowed) await route.continue();
      else {
        this.event(surface, 'request.blocked', { origin: url.origin });
        await route.abort();
      }
    });
    current();
    if (mode === 'service') await context.routeWebSocket('**/*', (ws) => {
      const surface = getSurface();
      if (!surface) {
        ws.close();
        return;
      }
      const url = new URL(ws.url());
      let allowed = false;
      try { serviceBrowserTarget(url.href, origin, true); allowed = true; } catch { /* Exact service origin only. */ }
      if (allowed) ws.connectToServer();
      else {
        this.event(surface, 'websocket.blocked', { origin: url.origin });
        ws.close();
      }
    });
    current();
    context.on('page', (popup) => {
      if (popup === page) return;
      const surface = getSurface();
      if (!surface) {
        void popup.close().catch(() => {});
        return;
      }
      void (async () => {
        const hasDomOpener = await popup.evaluate(() => Boolean(window.opener)).catch(() => false);
        const hasHttpPopupUrl = (href: string) =>
          href.startsWith('http://') || href.startsWith('https://');
        for (let attempt = 0; attempt < 20; attempt++) {
          if (popupRequests.get(popup)) break;
          const popupHref = popup.url();
          const nowCheck = Date.now();
          if (
            orphanPopupNavRequests.some(
              (entry) =>
                nowCheck - entry.at <= 2000 &&
                (!hasHttpPopupUrl(popupHref) || entry.url === popupHref),
            )
          ) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        const now = Date.now();
        while (orphanPopupNavRequests.length && now - orphanPopupNavRequests[0]!.at > 2000) {
          orphanPopupNavRequests.shift();
        }
        let reqInfo = popupRequests.get(popup);
        const popupHref = popup.url();
        if (!reqInfo && orphanPopupNavRequests.length) {
          const idx = hasHttpPopupUrl(popupHref)
            ? orphanPopupNavRequests.findLastIndex((entry) => entry.url === popupHref)
            : orphanPopupNavRequests.length - 1;
          if (idx >= 0) reqInfo = orphanPopupNavRequests.splice(idx, 1)[0];
        }
        const rawUrl = reqInfo?.url || (hasHttpPopupUrl(popupHref) ? popupHref : '');
        await popup.close().catch(() => {});
        const matched = (surface.interaction as BrowserLive).consumeRecentWindowOpen(rawUrl);
        const hasNamedTarget = Boolean(matched && matched.windowName && matched.windowName !== '_blank');
        const popupFeaturePattern = /^(?:width|height|innerwidth|innerheight|outerwidth|outerheight|left|top|screenx|screeny|popup|dialog|modal)\b|^(?:menubar|toolbar|location|status|scrollbars|resizable)\s*=\s*(?:no|0|false)$/i;
        const hasWindowFeatures = Boolean(
          matched && matched.windowFeatures.some((feature) => popupFeaturePattern.test(feature.trim())),
        );
        const userGesture = matched ? matched.userGesture : (surface.interaction as BrowserLive).hadRecentUserInput();
        if (rawUrl && rawUrl !== 'about:blank') {
          await this.onNewWindow?.(surface.id, {
            url: rawUrl,
            userGesture,
            background: (surface.interaction as BrowserLive).recentBackgroundTrigger(),
            hasOpener: hasDomOpener || hasNamedTarget,
            hasWindowFeatures,
            method: reqInfo?.method,
          });
        }
      })().catch(() => {});
    });
  }
  async prewarm(
    host: Host,
    options: BrowserPrewarmOptions,
  ): Promise<{ status: 'ready' | 'reused' | 'disabled' | 'skipped'; standby_id?: string }> {
    if (!this.prewarmEnabled()) return { status: 'disabled' };
    if (this.closing || host.closed) return { status: 'skipped' };
    if (
      this.standby &&
      !this.standby.dead &&
      !this.standby.claimed &&
      this.standby.scopeKey === options.scope_key &&
      this.standby.origin === options.origin
    ) {
      this.resetStandbyIdleTimer(this.standby);
      return { status: 'reused', standby_id: this.standby.standbyId };
    }
    if (
      this.prewarming &&
      this.prewarming.scopeKey === options.scope_key &&
      this.prewarming.origin === options.origin
    ) {
      const warmed = await this.prewarming.done.catch(() => null);
      if (warmed && !warmed.dead && !warmed.claimed) {
        return { status: 'reused', standby_id: warmed.standbyId };
      }
      return { status: 'skipped' };
    }
    // Enforce global cap of 1 standby browser.
    await this.discardStandby();
    if (this.closing || host.closed || this.live.size + this.creating.size >= 11) {
      return { status: 'skipped' };
    }
    const abort = new AbortController();
    const signal = abort.signal;
    const current = () => {
      signal.throwIfAborted();
      if (this.closing || host.closed) fail('CANCELLED', 'Browser owner is closing.');
    };
    const done = (async (): Promise<StandbySurface | null> => {
      let network: PublicBrowserProxy | undefined;
      let browser: Browser | undefined;
      try {
        current();
        network = await PublicBrowserProxy.openService(options.origin);
        current();
        await network.resolve(new URL(options.origin).hostname);
        current();
        const { chromium } = await import('playwright-core');
        current();
        browser = await chromium.launch({
          ...streamBrowserLaunchOptions(options.channel),
          headless: true,
          timeout: 15000,
          proxy: network.settings(),
          ignoreDefaultArgs: ['--hide-scrollbars'],
          args: ['--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
        });
        current();
        const context = await browser.newContext({
          proxy: network.settings(),
          viewport: { width: options.width, height: options.height },
          acceptDownloads: false,
          serviceWorkers: 'block',
        });
        current();
        const page = await context.newPage();
        current();
        page.setDefaultTimeout(5000);
        page.setDefaultNavigationTimeout(10000);
        const entry: StandbySurface = {
          standbyId: options.standby_id,
          scopeKey: options.scope_key,
          projectId: options.project_id,
          target: options.target,
          origin: options.origin,
          width: options.width,
          height: options.height,
          network,
          browser,
          context,
          page,
          createdAt: Date.now(),
          idleTimer: setTimeout(() => {}, this.prewarmIdleMs),
          onDiscard: options.onDiscard,
          discardNotified: false,
          dead: false,
          claimed: false,
        };
        clearTimeout(entry.idleTimer);
        await this.installContextGuards(
          context,
          page,
          'service',
          options.origin,
          () => entry.claimedSurface,
          current,
        );
        browser.on('disconnected', () => {
          if (entry.claimed) {
            const surface = entry.claimedSurface;
            void network?.close().catch(() => {});
            if (!surface || !this.live.delete(surface.id)) return;
            void surface.interaction.close().catch(() => {});
            this.terminal(surface.id, 'closed_unexpected');
            return;
          }
          entry.dead = true;
          clearTimeout(entry.idleTimer);
          if (this.standby === entry) this.standby = undefined;
          void network?.close().catch(() => {});
          void this.notifyStandbyDiscard(entry);
        });
        current();
        this.resetStandbyIdleTimer(entry);
        this.standby = entry;
        return entry;
      } catch {
        try {
          if (browser) await this.closeOwnedBrowser(options.standby_id, options.project_id, browser, undefined, network);
          else await network?.close();
        } catch { /* best-effort standby cleanup */ }
        void Promise.resolve(options.onDiscard?.()).catch(() => {});
        return null;
      } finally {
        if (this.prewarming?.standbyId === options.standby_id) this.prewarming = undefined;
      }
    })();
    this.prewarming = {
      standbyId: options.standby_id,
      scopeKey: options.scope_key,
      projectId: options.project_id,
      target: options.target,
      origin: options.origin,
      abort,
      done,
    };
    const ready = await done;
    return ready ? { status: 'ready', standby_id: ready.standbyId } : { status: 'skipped' };
  }
  async discardStandby(specific?: StandbySurface): Promise<void> {
    if (!specific && this.prewarming) {
      const pending = this.prewarming;
      pending.abort.abort();
      await pending.done.catch(() => {});
    }
    const entry = specific ?? this.standby;
    if (!entry || entry.claimed) return;
    if (specific && this.standby !== specific) return;
    if (this.standby === entry) this.standby = undefined;
    entry.dead = true;
    clearTimeout(entry.idleTimer);
    await Promise.allSettled([
      this.closeOwnedBrowser(entry.standbyId, entry.projectId, entry.browser, undefined, entry.network),
      this.notifyStandbyDiscard(entry),
    ]);
  }
  async discardStandbyForTarget(projectId: string, target: { kind: string; id: string }): Promise<void> {
    if (
      this.prewarming &&
      this.prewarming.projectId === projectId &&
      this.prewarming.target.kind === target.kind &&
      this.prewarming.target.id === target.id
    ) {
      const pending = this.prewarming;
      pending.abort.abort();
      await pending.done.catch(() => {});
    }
    if (
      this.standby &&
      this.standby.projectId === projectId &&
      this.standby.target.kind === target.kind &&
      this.standby.target.id === target.id
    ) {
      await this.discardStandby(this.standby);
    }
  }
  async discardStandbyForProject(projectId: string): Promise<void> {
    if (this.prewarming && this.prewarming.projectId === projectId) {
      const pending = this.prewarming;
      pending.abort.abort();
      await pending.done.catch(() => {});
    }
    if (this.standby && this.standby.projectId === projectId) {
      await this.discardStandby(this.standby);
    }
  }
  private async claimStandby(
    host: Host,
    p: BrowserCreateOptions,
    signal: AbortSignal,
    current: () => void,
    beforeNavigate?: () => void | Promise<void>,
  ): Promise<StandbySurface | null> {
    const scope = p.prewarm_scope;
    if (!scope) return null;
    const timing = p.timing;
    let sawStale = false;
    if (this.prewarming) {
      if (this.prewarming.scopeKey === scope.scope_key && this.prewarming.origin === scope.origin) {
        const pending = this.prewarming.done;
        let onAbort: (() => void) | undefined;
        try {
          await Promise.race([
            pending,
            new Promise<never>((_, reject) => {
              onAbort = () => reject(signal.reason ?? new CrossnodeError('CANCELLED', 'Browser open cancelled.'));
              if (signal.aborted) onAbort();
              else signal.addEventListener('abort', onAbort, { once: true });
            }),
          ]);
        } finally {
          if (onAbort) signal.removeEventListener('abort', onAbort);
        }
        current();
      } else {
        sawStale = true;
        const pending = this.prewarming;
        pending.abort.abort();
        await pending.done.catch(() => {});
        current();
      }
    }
    const candidate = this.standby;
    if (!candidate) {
      timing?.setPrewarm(sawStale ? 'stale' : 'miss');
      return null;
    }
    if (
      candidate.dead ||
      candidate.claimed ||
      candidate.scopeKey !== scope.scope_key ||
      candidate.origin !== scope.origin
    ) {
      await this.discardStandby(candidate);
      timing?.setPrewarm('stale');
      return null;
    }
    // Re-run all security and scope assertions before claiming. If they reject,
    // discard the standby so a disabled/revoked scope never retains idle processes.
    try {
      current();
      await beforeNavigate?.();
      current();
    } catch (error) {
      await this.discardStandby(candidate);
      timing?.setPrewarm('stale');
      throw error;
    }
    if (this.standby !== candidate || candidate.dead || candidate.claimed) {
      timing?.setPrewarm('stale');
      return null;
    }
    this.standby = undefined;
    clearTimeout(candidate.idleTimer);
    candidate.claimed = true;
    try {
      if (candidate.width !== p.width || candidate.height !== p.height) {
        await candidate.page.setViewportSize({ width: p.width, height: p.height });
      }
      timing?.mark('stream_claim');
      current();
    } catch {
      // Failed claim (for example older desktop binary without native.claim or
      // concurrent native close): discard standby and fall back to cold launch.
      candidate.dead = true;
      await Promise.allSettled([
        this.closeOwnedBrowser(candidate.standbyId, candidate.projectId, candidate.browser, undefined, candidate.network),
        this.notifyStandbyDiscard(candidate),
      ]);
      timing?.setPrewarm('stale');
      return null;
    }
    scope.onClaim?.(candidate.standbyId, p.id);
    timing?.setPrewarm('hit');
    return candidate;
  }
  cleanupPending(host: Host, id: string): boolean {
    return this.closingBrowsers.get(id)?.projectId === host.config.workspace.id;
  }
  /** origin/navigation_mode are fixed at create; last_url/status are mutable
   * observations and cannot establish this public-only creation boundary. */
  isPublicNavigationScope(host:Pick<Host,'config'>,id:string):boolean {
    const row=this.db.prepare('SELECT project_id,origin,navigation_mode FROM browser_instances WHERE id=?').get(id);
    if(!row||row.project_id!==host.config.workspace.id||row.navigation_mode!=='public_web'||typeof row.origin!=='string')return false;
    try{
      return validateEdgeBridgeUrl(row.origin, undefined, { allowLoopbackForTests: this.edgeBridge.allowLoopbackForTests }).origin===row.origin;
    }catch{return false;}
  }
  private get(host: Host, id: string) {
    const surface = this.live.get(id);
    if (!surface) {
      const previous = this.db.prepare('SELECT status FROM browser_instances WHERE id=? AND project_id=?').get(id, host.config.workspace.id);
      if (previous && ['failed', 'closed', 'closed_after_restart', 'closed_unexpected'].includes(String(previous.status)))
        fail('NOT_FOUND', previous.status === 'failed' ? 'This project browser failed to open and has been closed.' : 'This project browser is closed.');
      fail('NOT_FOUND', 'Browser is not owned by this project.');
    }
    if (surface.project_id !== host.config.workspace.id)
      fail('NOT_FOUND', 'Browser is not owned by this project.');
    return surface;
  }
  private event(surface: Surface, kind: string, data: unknown) {
    surface.events.push({ sequence: ++surface.sequence, kind, data, at: new Date().toISOString() });
    if (surface.events.length > 300) surface.events.shift();
  }
  list(host: Host, options: BrowserListOptions = {}): BrowserInfo[] {
    const projectId = host.config.workspace.id;
    const limit = options.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200)
      fail('INVALID_REQUEST', 'Browser history limit must be between 1 and 200.');
    let cursor;
    if (options.before) {
      cursor = this.db
        .prepare('SELECT created_at,id FROM browser_instances WHERE id=? AND project_id=?')
        .get(options.before, projectId);
      if (!cursor) fail('NOT_FOUND', 'Browser cursor does not belong to this project.');
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM browser_instances WHERE project_id=?
        ${options.include_closed ? '' : "AND status='running'"}
        ${cursor ? 'AND (created_at<? OR (created_at=? AND id<?))' : ''}
        ORDER BY created_at DESC,id DESC${options.include_closed ? ' LIMIT ?' : ''}`,
      )
      .all(
        projectId,
        ...(cursor ? [cursor.created_at, cursor.created_at, cursor.id] : []),
        ...(options.include_closed ? [limit] : []),
      );
    return rows
      .filter((row) => options.include_closed || this.live.has(String(row.id)))
      .slice(0, limit)
      .map((row) => {
        const surface = this.live.get(String(row.id));
        return {
          id: String(row.id),
          project_id: projectId,
          origin: String(row.origin),
          navigation_mode: row.navigation_mode === 'public_web' ? 'public_web' : 'service',
          url: surface
            ? (surface.edgeBridge ? surface.edgeBridge.url() : surface.page!.url())
            : String(row.last_url ?? row.origin),
          isolated_profile: row.profile_id == null,
          profile_id: row.profile_id == null ? null : String(row.profile_id),
          daemon_id: row.daemon_id == null ? null : String(row.daemon_id),
          restorable: Boolean(row.restorable),
          headless: row.presentation !== 'native' && row.presentation !== 'edge_bridge',
          presentation:
            row.presentation === 'native'
              ? 'native'
              : row.presentation === 'edge_bridge'
                ? 'edge_bridge'
                : 'stream',
          status: String(row.status) as BrowserStatus,
          active: Boolean(surface),
          created_at: String(row.created_at),
          updated_at: String(row.updated_at),
          closed_at: row.closed_at === null ? null : String(row.closed_at),
          cleanup_pending:this.cleanupPending(host,String(row.id)),
          last_url: row.last_url === null ? null : String(row.last_url),
        };
      });
  }
  private rememberUrl(surface: Surface) {
    let raw: URL;
    try {
      raw = new URL(surface.edgeBridge ? surface.edgeBridge.url() : surface.page!.url());
    } catch {
      return;
    }
    if (surface.navigation_mode === 'service' && raw.origin !== surface.origin) return;
    if (surface.navigation_mode === 'public_web') {
      try {
        validateEdgeBridgeUrl(raw.href, undefined, {
          allowLoopbackForTests: this.edgeBridge.allowLoopbackForTests,
        });
      } catch {
        return;
      }
    }
    const url = surface.display_origin ? new URL(surface.display_origin) : new URL(raw.href);
    if (surface.display_origin) url.pathname = raw.pathname;
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    if (url.pathname.startsWith('/launch/')) url.pathname = '/launch/[redacted]';
    this.db
      .prepare('UPDATE browser_instances SET last_url=?,updated_at=? WHERE id=?')
      .run(url.href, new Date().toISOString(), surface.id);
  }
  private terminal(id: string, status: BrowserStatus) {
    this.onTabClosed?.(id);
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE browser_instances SET status=?,updated_at=?,closed_at=? WHERE id=?')
      .run(status, now, now, id);
  }
  create(
    host: Host,
    p: BrowserCreateOptions,
    signal?: AbortSignal,
    beforeNavigate?: () => void | Promise<void>,
  ) {
    return this.startTab(host, p, signal, beforeNavigate);
  }
  private startTab(
    host: Host, p: BrowserCreateOptions, signal?: AbortSignal, beforeNavigate?: () => void | Promise<void>,
  ) {
    if (this.closing || host.closed) fail('CANCELLED', 'Browser owner is closing.');
    if (this.creating.has(p.id)) fail('VERSION_CONFLICT', 'Browser creation is already in progress.');
    const abort = new AbortController();
    const combined = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
    const done = this.createOwned(host, p, combined, beforeNavigate);
    this.creating.set(p.id, { projectId: host.config.workspace.id, abort, done });
    void done.finally(() => this.creating.delete(p.id)).catch(() => {});
    return done;
  }
  private async createOwned(
    host: Host,
    p: BrowserCreateOptions,
    signal: AbortSignal,
    beforeNavigate?: () => void | Promise<void>,
  ) {
    const current = () => {
      signal.throwIfAborted();
      if (host.closed) fail('CANCELLED', 'Browser owner is closing.');
    };
    current();
    if (this.db.prepare('SELECT 1 FROM browser_instances WHERE id=?').get(p.id))
      fail(
        'VERSION_CONFLICT',
        'Browser IDs cannot be reused; existing grants bind the original browser identity.',
      );
    if (this.live.size + this.creating.size >= 24) fail('BUSY', 'Twenty-four browser pages are already running or starting.');
    const mode = p.navigation_mode ?? 'service';
    if (p.native) {
      nativeCdpPort(p.native.cdp_url);
      if (mode !== 'public_web' || !p.native_target || p.native_target.project_id !== host.config.workspace.id)
        fail('SCOPE_DENIED', 'Embedded browser requires a public task tab.');
    } else this.embedded.cancel(p.id);
    const origin = (
      mode === 'public_web'
        ? validateEdgeBridgeUrl(p.url, undefined, {
            allowLoopbackForTests: this.edgeBridge.allowLoopbackForTests,
          })
        : new URL(p.url)
    ).origin;
    const createdAt = new Date().toISOString();
    if (p.profile_mode === 'ephemeral' && p.profile_id) {
      fail('INVALID_REQUEST', 'profile_mode="ephemeral" cannot be combined with profile_id.');
    }
    if (p.profile_mode === 'named' && !p.profile_id) {
      fail('INVALID_REQUEST', 'profile_mode="named" requires a profile_id.');
    }
    const usePersistent = Boolean(
      p.profile_id || p.profile_mode === 'project' || p.profile_mode === 'named',
    );
    let resolvedProfile: BrowserProfileRecord | null = null;
    if (usePersistent) {
      if (p.profile_id) {
        resolvedProfile = this.profiles.get(p.profile_id);
        if (!resolvedProfile || resolvedProfile.archived_at) {
          fail('NOT_FOUND', 'The requested browser profile does not exist or is archived.');
        }
        if (resolvedProfile.project_id && resolvedProfile.project_id !== host.config.workspace.id) {
          fail('SCOPE_DENIED', 'Browser profile belongs to another project.');
        }
      } else {
        resolvedProfile = this.profiles.ensureProjectProfile(host.config.workspace.id);
      }
      this.profiles.touch(resolvedProfile.id);
    }
    this.db
      .prepare(
        'INSERT INTO browser_instances(id,project_id,origin,status,created_at,updated_at,navigation_mode,profile_id,restorable) VALUES(?,?,?,?,?,?,?,?,?)',
      )
      .run(
        p.id,
        host.config.workspace.id,
        origin,
        'creating',
        createdAt,
        createdAt,
        mode,
        resolvedProfile?.id ?? null,
        resolvedProfile ? 1 : 0,
      );
    const timing = p.timing;
    timing?.mark('instance_record');
    let browser: Browser | null = null;
    let network: PublicBrowserProxy | undefined;
    let sharedProxyReg: SharedProxyRegistration | undefined;
    let daemonRelease: (() => Promise<void>) | undefined;
    let daemonId: string | null = null;
    let persistentContext = false;
    let navigationStarted = false;
    let stage: 'navigation' | 'snapshot' = 'navigation';
    let interaction: BrowserLive | EdgeBridgeSurface | undefined;
    let ax: BrowserAxTracker | undefined;
    let observer: BrowserObserver | undefined;
    let browserClosing: Promise<void> | undefined;
    const abortBrowser = () => {
      if (browser || daemonRelease || interaction) {
        browserClosing ??= this.closeSurfaceResources(p.id, host.config.workspace.id, {
          browser,
          daemonRelease,
          interaction,
          ax,
          observer,
          network,
          sharedProxyReg: persistentContext ? undefined : sharedProxyReg,
        });
        void browserClosing.catch(() => {});
      }
    };
    signal.addEventListener('abort', abortBrowser, { once: true });
    try {
      const useEdgeBridge =
        mode === 'public_web' &&
        p.engine === 'edge_bridge' &&
        !p.native &&
        this.edgeBridge.isAvailable();
      if (useEdgeBridge) {
        const sanitizeProfileKey = (raw: string) => raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'default';
        const edgeProfileId = resolvedProfile
          ? resolvedProfile.id
          : p.profile_mode === 'ephemeral'
            ? 'ephem-' + sanitizeProfileKey(p.id)
            : 'project-' + sanitizeProfileKey(host.config.workspace.id);
        this.db.prepare("UPDATE browser_instances SET presentation='edge_bridge' WHERE id=?").run(p.id);
        await beforeNavigate?.();
        current();
        navigationStarted = true;
        const tabInfo = await this.edgeBridge.openTab(edgeProfileId, {
          url: p.url,
          active: true,
          reuseBlank: true,
          width: p.width,
          height: p.height,
        });
        timing?.mark('goto');
        const surface: Surface = {
          channel: p.channel,
          id: p.id,
          project_id: host.config.workspace.id,
          origin,
          display_origin: p.display_origin,
          navigation_mode: mode,
          profile_id: resolvedProfile?.id ?? null,
          daemon_id: null,
          isolated_profile: !resolvedProfile,
          browser: null as unknown as Browser,
          context: null as unknown as BrowserContext,
          page: {
            url: () => surface.edgeBridge?.url() ?? p.url,
            once: () => {},
            on: () => {},
            off: () => {},
          } as unknown as Page,
          interaction: null as unknown as BrowserLive,
          ax: { dispose: async () => {}, clearForNavigation: () => {} } as unknown as BrowserAxTracker,
          observer: { dispose: async () => {}, getPendingDialog: () => null } as unknown as BrowserObserver,
          events: [],
          sequence: 0,
        };
        const edgeSurface = new EdgeBridgeSurface({
          browserId: p.id,
          profileId: edgeProfileId,
          tabInfo,
          width: p.width,
          height: p.height,
          navigationMode: mode,
          displayOrigin: p.display_origin,
          manager: this.edgeBridge,
          onEvent: (kind, data) => this.event(surface, kind, data),
          onUrlChanged: () => this.rememberUrl(surface),
          onUnexpectedClose: () => {
            if (!this.live.delete(p.id)) return;
            this.terminal(p.id, 'closed_unexpected');
          },
        });
        surface.edgeBridge = edgeSurface;
        surface.interaction = edgeSurface as unknown as BrowserLive;
        interaction = edgeSurface;
        current();
        this.live.set(p.id, surface);
        this.rememberUrl(surface);
        this.event(surface, 'browser.edge_bridge', {
          presentation: 'edge_bridge',
          profile_id: edgeProfileId,
          tab_id: tabInfo.tabId,
        });
        host.shutdownHooks.add(async () => {
          await this.close(host, p.id);
        });
        timing?.mark('commit');
        if (p.initial_snapshot !== false) {
          stage = 'snapshot';
          const snapshot = await this.snapshot(host, p.id);
          current();
          timing?.mark('snapshot');
          this.db
            .prepare("UPDATE browser_instances SET status='running',updated_at=? WHERE id=?")
            .run(new Date().toISOString(), p.id);
          timing?.mark('db_running');
          if (timing) this.event(surface, 'browser.open_timing', timing.finish());
          return snapshot;
        }
        this.db
          .prepare("UPDATE browser_instances SET status='running',updated_at=? WHERE id=?")
          .run(new Date().toISOString(), p.id);
        timing?.mark('db_running');
        if (timing) this.event(surface, 'browser.open_timing', timing.finish());
        return edgeSurface.state();
      }
      const claimed = p.native || usePersistent ? null : await this.claimStandby(host, p, signal, current, beforeNavigate);
      let context: BrowserContext, page: Page;
      if (p.native) {
        const { project_id, target } = p.native_target!;
        const scope = JSON.stringify([project_id, target.kind, target.id]);
        const lease = await this.embedded.attach(scope, p.id, resolvedProfile?.id ?? null, p.native);
        browser = lease.browser;
        context = lease.context;
        page = lease.page;
        daemonRelease = lease.release;
        sharedProxyReg = lease.network;
        persistentContext = true;
        current();
        this.db.prepare("UPDATE browser_instances SET presentation='native' WHERE id=?").run(p.id);
        await sharedProxyReg.resolve(new URL(p.url).hostname);
      } else if (claimed) {
        network = claimed.network;
        browser = claimed.browser;
        context = claimed.context;
        page = claimed.page;
      } else {
        const { proxy, pool } = await this.ensureSharedInfra();
        current();
        if (resolvedProfile) {
          persistentContext = true;
          let lease;
          try {
            lease = await pool.acquirePersistentPage({
              profileId: resolvedProfile.id,
              mode,
              ...(mode === 'service' ? { serviceOrigin: origin } : {}),
              viewport: { width: p.width, height: p.height },
              channel: p.channel,
              signal,
            });
          } catch (launchErr) {
            if (launchErr instanceof CrossnodeError && launchErr.code === 'BROWSER_NOT_INSTALLED') {
              throw launchErr;
            }
            const diag = diagnoseBrowserLaunchFailure(launchErr);
            if (diag.category !== 'unknown') {
              fail(
                diag.category === 'missing_browser' ? 'BROWSER_NOT_INSTALLED' : 'BROWSER_LAUNCH_FAILED',
                `${diag.summary} ${diag.remediation.join(' ')}`.trim(),
              );
            }
            throw launchErr;
          }
          // Bind lease resources BEFORE checking abort/current() so catch/abortBrowser always releases them.
          daemonId = lease.daemonId;
          browser = (lease.browser ?? lease.context.browser()) as Browser;
          context = lease.context;
          page = lease.page;
          sharedProxyReg = lease.network;
          daemonRelease = lease.release;
          current();
          timing?.mark('proxy');
          await sharedProxyReg.resolve(new URL(p.url).hostname);
          current();
          timing?.mark('stream_page');
        } else {
          sharedProxyReg = proxy.registerContext({
            mode,
            ...(mode === 'service' ? { serviceOrigin: origin } : {}),
          });
          timing?.mark('proxy');
          await sharedProxyReg.resolve(new URL(p.url).hostname);
          current();
          let lease;
          try {
            lease = await pool.acquireEphemeralPage({
              proxy: sharedProxyReg.settings,
              viewport: { width: p.width, height: p.height },
              channel: p.channel,
              signal,
            });
          } catch (launchErr) {
            if (launchErr instanceof CrossnodeError && launchErr.code === 'BROWSER_NOT_INSTALLED') {
              throw launchErr;
            }
            const diag = diagnoseBrowserLaunchFailure(launchErr);
            if (diag.category !== 'unknown') {
              fail(
                diag.category === 'missing_browser' ? 'BROWSER_NOT_INSTALLED' : 'BROWSER_LAUNCH_FAILED',
                `${diag.summary} ${diag.remediation.join(' ')}`.trim(),
              );
            }
            throw launchErr;
          }
          // Bind lease resources BEFORE checking abort/current() so catch/abortBrowser always releases them.
          daemonId = lease.daemonId;
          browser = (lease.browser ?? lease.context.browser()) as Browser;
          context = lease.context;
          page = lease.page;
          daemonRelease = lease.release;
          current();
          timing?.mark('stream_launch');
          timing?.mark('stream_page');
        }
        if (daemonId) {
          this.db.prepare('UPDATE browser_instances SET daemon_id=? WHERE id=?').run(daemonId, p.id);
        }
      }
      current();
      page.setDefaultTimeout(5000);
      page.setDefaultNavigationTimeout(mode === 'public_web' ? 45000 : 10000);
      ax = new BrowserAxTracker();
      observer = new BrowserObserver(page);
      const failureProbe = () => network?.failure() ?? sharedProxyReg?.failure();
      const surface: Surface = {
        channel: p.channel,
        id: p.id,
        project_id: host.config.workspace.id,
        origin,
        display_origin: p.display_origin,
        navigation_mode: mode,
        network,
        sharedProxyReg,
        daemonRelease,
        profile_id: resolvedProfile?.id ?? null,
        daemon_id: daemonId,
        isolated_profile: !resolvedProfile,
        browser: browser!,
        context,
        page,
        ax,
        observer,
        interaction: new BrowserLive(page, p.id, origin, (kind, data) => this.event(surface, kind, data), mode,
          failureProbe, undefined, p.native ? undefined : (request) => this.onNewWindow?.(p.id, request), p.display_origin,
          undefined, Boolean(p.native)),
        events: [],
        sequence: 0,
      };
      interaction = surface.interaction;
      (interaction as BrowserLive).setNavigationHook(() => surface.ax!.clearForNavigation());
      if (claimed) {
        claimed.claimedSurface = surface;
      } else if (p.native) {
        // WebView2 owns the profile, service workers and NewWindowRequested deferrals.
        this.event(surface, 'browser.embedded', { presentation: 'native' });
      } else if (persistentContext) {
        // Page routes take precedence, but never see the first request of a popup.
        // Deny requests without a managed page route, once per shared profile.
        if (!this.guardedProfiles.has(context)) {
          await context.route('**/*', route => route.abort());
          this.guardedProfiles.add(context);
          current();
        }
        await page.route('**/*', async (route) => {
          const url = new URL(route.request().url());
          let allowed = url.origin === origin;
          if (mode === 'public_web') {
            try { publicBrowserTarget(url.href); allowed = true; }
            catch { allowed = false; }
          }
          if (allowed) await route.continue();
          else {
            this.event(surface, 'request.blocked', { origin: url.origin });
            await route.abort();
          }
        });
        if (mode === 'service') {
          await page.routeWebSocket('**/*', (ws) => {
            const url = new URL(ws.url());
            let allowed = false;
            try {
              serviceBrowserTarget(url.href, origin, true);
              allowed = true;
            } catch {
              /* Exact service origin only. */
            }
            if (allowed) ws.connectToServer();
            else {
              this.event(surface, 'websocket.blocked', { origin: url.origin });
              ws.close();
            }
          });
        }
        page.on('popup', (popup) => {
          const rawHref = popup.url();
          void popup.close().catch(() => {});
          this.event(surface, 'popup.blocked', { url: sanitizeBrowserDisplayUrl(rawHref) });
        });
      } else {
        await this.installContextGuards(context, page, mode, origin, () => surface, current);
      }
      page.on('pageerror', (error) =>
        this.event(surface, 'page.error', { message: error.message.slice(0, 2000) }),
      );
      page.on('console', (message) => {
        if (['warning', 'error'].includes(message.type()))
          this.event(surface, 'console.' + message.type(), { text: message.text().slice(0, 2000) });
      });
      page.on('response', (response) => {
        try {
          const url = new URL(response.url());
          this.event(surface, 'response', {
            status: response.status(),
            path: url.pathname.startsWith('/launch/') ? '/launch/[redacted]' : url.pathname,
          });
        } catch {
          // Ignore non-standard response URLs.
        }
      });
      page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame()) this.rememberUrl(surface);
      });
      const onUnexpectedClose = () => {
        if (!this.live.delete(p.id)) return;
        void surface.ax?.dispose().catch(() => {});
        void surface.observer?.dispose().catch(() => {});
        void surface.interaction.close().catch(() => {});
        if (surface.sharedProxyReg && !persistentContext) surface.sharedProxyReg.unregister();
        void surface.daemonRelease?.().catch(() => {});
        void surface.network?.close().catch(() => {});
        this.terminal(p.id, 'closed_unexpected');
      };
      if (!claimed) {
        page.on('close', onUnexpectedClose);
        surface.cleanupListeners = () => {
          page.off('close', onUnexpectedClose);
        };
      }
      this.live.set(p.id, surface);
      const routeSource = network?.routeSource ?? sharedProxyReg?.routeSource;
      if (routeSource) this.event(surface,'network.route',{mode,route:routeSource,
        ...(mode === 'public_web' ? { pinned_public_addresses:true } : { pinned_service_origin:origin })});
      host.shutdownHooks.add(async () => {
        await this.close(host, p.id);
      });
      if (!claimed) timing?.mark('route_setup');
      await beforeNavigate?.();
      current();
      const liveInteraction = surface.interaction as BrowserLive;
      await liveInteraction.prepareNativeNavIntentProbe().catch(() => {});
      current();
      if (!claimed) timing?.mark('nav_probe');
      navigationStarted = true;
      await page.goto(p.url, { waitUntil: 'domcontentloaded' });
      current();
      timing?.mark('goto');
      await liveInteraction.markInitialCommitted();
      if (!surface.observer!.getPendingDialog()) await liveInteraction.checkVerification().catch(() => {});
      current();
      timing?.mark('commit');
      if (p.initial_snapshot !== false) {
        stage = 'snapshot';
        const snapshot = await this.snapshot(host, p.id);
        current();
        timing?.mark('snapshot');
        this.db.prepare("UPDATE browser_instances SET status='running',updated_at=? WHERE id=?").run(new Date().toISOString(), p.id);
        timing?.mark('db_running');
        if (timing) this.event(surface, 'browser.open_timing', timing.finish());
        return snapshot;
      }
      this.db.prepare("UPDATE browser_instances SET status='running',updated_at=? WHERE id=?").run(new Date().toISOString(), p.id);
      timing?.mark('db_running');
      if (timing) this.event(surface, 'browser.open_timing', timing.finish());
      return surface.interaction.state();
    } catch (error) {
      this.live.delete(p.id);
      this.terminal(p.id, 'failed');
      const networkFailure = network?.failure() ?? sharedProxyReg?.failure();
      let cleanupError: unknown;
      try {
        if (browser || daemonRelease || interaction) {
          await (browserClosing ??= this.closeSurfaceResources(p.id, host.config.workspace.id, {
            browser,
            daemonRelease,
            interaction,
            ax,
            observer,
            network,
            sharedProxyReg: persistentContext ? undefined : sharedProxyReg,
          }));
        } else {
          await observer?.dispose().catch(() => {});
          await ax?.dispose().catch(() => {});
          if (sharedProxyReg && !persistentContext) sharedProxyReg.unregister();
          await network?.close().catch(() => {});
        }
      } catch (failure) {
        cleanupError = failure;
      }
      if(navigationStarted)fail('BROWSER_EFFECT_UNKNOWN', browserOpenFailureMessage(stage,error,networkFailure,mode) +
        (cleanupError ? ' ' + BROWSER_CLEANUP_UNCONFIRMED : ''));
      if(cleanupError) throw cleanupError;
      throw error;
    } finally {
      signal.removeEventListener('abort', abortBrowser);
      await browserClosing?.catch(() => {});
    }
  }
  resolveWebAiRecipe(
    host: Host,
    url: string,
    needsHumanAttention?: boolean,
  ): WebAiRecipe | undefined {
    return webAiRecipe(url, {
      db: this.db,
      projectId: host.config.workspace.id,
      workspaceRoot: host.files?.root,
      ...(needsHumanAttention !== undefined ? { needsHumanAttention } : {}),
    });
  }
  private resolveSomAnnotateDefault(host: Host, browserId: string): boolean {
    try {
      const row = this.db
        .prepare(
          `SELECT s.som_annotate_default FROM task_browser_tabs t
           JOIN task_browser_settings s
             ON s.project_id=t.project_id AND s.kind=t.kind AND s.target_id=t.target_id
           WHERE t.browser_id=? AND t.project_id=?`,
        )
        .get(browserId, host.config.workspace.id) as { som_annotate_default?: number } | undefined;
      return Boolean(row?.som_annotate_default);
    } catch {
      return false;
    }
  }
  resolveSendConfirmation(
    host: Host,
    id: string,
    confirmationId: string,
    decision: 'approve' | 'reject',
  ) {
    return this.get(host, id).interaction.resolveSendConfirmation(confirmationId, decision);
  }
  async closeProfile(profileId: string): Promise<void> {
    await Promise.allSettled([
      this.daemonPool?.closeProfile(profileId),
      this.edgeBridge.forgetProfile(profileId),
    ]);
  }
  async focusEdgeTab(host: Host, id: string) {
    const surface = this.get(host, id);
    if (!surface.edgeBridge) {
      fail('INVALID_REQUEST', 'This browser tab is not running in Microsoft Edge Bridge mode.');
    }
    const focused = await this.edgeBridge.focusTab(
      surface.edgeBridge.profileId,
      surface.edgeBridge.tabId,
    );
    return {
      browser_id: id,
      focused: focused.focused,
      tab_id: focused.tabId,
      window_id: focused.windowId,
      state: surface.edgeBridge.state(),
    };
  }
  async dockEdgeTab(host: Host, id: string, bounds?: EdgeWindowBounds) {
    const surface = this.get(host, id);
    if (!surface.edgeBridge) {
      fail('INVALID_REQUEST', 'This browser tab is not running in Microsoft Edge Bridge mode.');
    }
    if (bounds) {
      const docked = await this.edgeBridge.setWindowBounds(
        surface.edgeBridge.profileId,
        surface.edgeBridge.tabId,
        { ...bounds, focused: true },
      );
      return {
        browser_id: id,
        docked: true,
        bounds: {
          left: docked.left,
          top: docked.top,
          width: docked.width,
          height: docked.height,
        },
        state: surface.edgeBridge.state(),
      };
    }
    const focused = await this.edgeBridge.focusTab(
      surface.edgeBridge.profileId,
      surface.edgeBridge.tabId,
    );
    return {
      browser_id: id,
      docked: Boolean(focused.focused),
      state: surface.edgeBridge.state(),
    };
  }
  async snapshot(host: Host, id: string, options: BrowserSnapshotOptions = {}, actor?: BrowserActor) {
    const parsed = snapshotOptionsSchema.parse(options);
    const surface = this.get(host, id);
    if (surface.edgeBridge) {
      const edge = surface.edgeBridge;
      edge.observe(actor);
      const preState = edge.state();
      const preNavId = preState.navigation_id;
      const effectiveDetail = options.detail ?? (actor ? 'compact' : parsed.detail);
      const initialRecipe = this.resolveWebAiRecipe(host, edge.url(), Boolean(preState.attention));
      const isWebAi = Boolean(initialRecipe);
      const defaultMaxText = effectiveDetail === 'full' ? 60000 : isWebAi ? 2800 : 4000;
      const defaultMaxElements = effectiveDetail === 'full' ? 100 : isWebAi ? 24 : 25;
      const maxText = parsed.max_text_chars ?? defaultMaxText;
      const maxElements = parsed.max_elements ?? defaultMaxElements;
      const axSnap = await this.edgeBridge.snapshot(edge.profileId, edge.tabId, {
        detail: effectiveDetail,
        selector: parsed.selector,
        max_text_chars: maxText,
        max_elements: maxElements,
        include_hidden: parsed.include_hidden,
      });
      edge.recordSnapshotMeta(axSnap);
      const diagnostics = await this.edgeBridge.diagnostics(
        edge.profileId,
        edge.tabId,
        parsed.diag_after ?? 0,
      );
      const currentState = edge.state();
      const recipe = this.resolveWebAiRecipe(host, axSnap.url, Boolean(currentState.attention));
      const trimmed = axSnap.text_truncated || axSnap.tree_truncated || axSnap.elements_truncated;
      return {
        browser_id: id,
        project_id: host.config.workspace.id,
        url: axSnap.url,
        navigation_mode: surface.navigation_mode,
        title: axSnap.title,
        snapshot_id: axSnap.snapshot_id,
        page_revision: currentState.page_revision,
        doc_epoch: currentState.doc_epoch,
        viewport_epoch: currentState.viewport_epoch,
        page_changed: currentState.navigation_id !== preNavId,
        control: currentState,
        ...(currentState.attention ? { attention: currentState.attention } : {}),
        ...(recipe ? { web_ai_recipe: recipe } : {}),
        detail: effectiveDetail,
        ...(parsed.selector === undefined ? {} : { selector: parsed.selector }),
        tree: axSnap.tree,
        tree_truncated: axSnap.tree_truncated,
        diff_applied: false,
        text: axSnap.text,
        truncated: axSnap.text_truncated,
        text_truncated: axSnap.text_truncated,
        elements: axSnap.elements,
        elements_truncated: axSnap.elements_truncated,
        ...(trimmed
          ? {
              truncation_hint: `Snapshot trimmed for ${isWebAi ? 'web_ai_hub' : effectiveDetail} context budget (max_text_chars=${maxText}, max_elements=${maxElements}). Pass diff:true, selector, detail:"full", or explicit limits to inspect more.`,
            }
          : {}),
        diagnostics,
        pending_dialog: null,
        ...(parsed.events_after === undefined
          ? {}
          : this.eventPage(surface, parsed.events_after, parsed.event_limit ?? 20)),
        execution_node_id: host.config.node_id,
      };
    }
    const page = surface.page!;
    const ax = surface.ax!;
    const observer = surface.observer!;
    const interaction = surface.interaction as BrowserLive;
    interaction.observe(actor);
    const observed = interaction.state();
    const effectiveDetail = options.detail ?? (actor ? 'compact' : parsed.detail);
    const pageUrl = page.url();
    const initialRecipe = this.resolveWebAiRecipe(host, pageUrl, Boolean(observed.attention));
    const isWebAi = Boolean(initialRecipe);
    const defaultMaxText = effectiveDetail === 'full' ? 60000 : isWebAi ? 2800 : 4000;
    const defaultMaxElements = effectiveDetail === 'full' ? 100 : isWebAi ? 24 : 25;
    const maxText = parsed.max_text_chars ?? defaultMaxText;
    const maxElements = parsed.max_elements ?? defaultMaxElements;
    const docEpoch = observed.doc_epoch ?? interaction.getDocEpoch();
    const buildDialogSnapshot = (pendingDialog: NonNullable<ReturnType<BrowserObserver['getPendingDialog']>>) => {
      const diagnostics: BrowserDiagnosticsSummary = observer.snapshot(parsed.diag_after);
      const currentState = interaction.state();
      const recipe = this.resolveWebAiRecipe(host, page.url(), Boolean(currentState.attention));
      return {
        browser_id: id,
        project_id: host.config.workspace.id,
        url: page.url(),
        navigation_mode: surface.navigation_mode,
        title: currentState.title,
        snapshot_id: 0,
        page_revision: observed.page_revision,
        doc_epoch: docEpoch,
        viewport_epoch: observed.viewport_epoch,
        page_changed: observed.page_revision !== currentState.page_revision,
        control: currentState,
        ...(currentState.attention ? { attention: currentState.attention } : {}),
        ...(recipe ? { web_ai_recipe: recipe } : {}),
        detail: effectiveDetail,
        ...(parsed.selector === undefined ? {} : { selector: parsed.selector }),
        tree: `[pending ${pendingDialog.type} dialog] ${pendingDialog.message}`,
        tree_truncated: false,
        diff_applied: false,
        text: `[pending ${pendingDialog.type} dialog] ${pendingDialog.message}`,
        truncated: false,
        text_truncated: false,
        elements: [],
        elements_truncated: false,
        diagnostics,
        pending_dialog: pendingDialog,
        ...(parsed.events_after === undefined
          ? {}
          : this.eventPage(surface, parsed.events_after, parsed.event_limit ?? 20)),
        execution_node_id: host.config.node_id,
      };
    };
    const existingDialog = observer.getPendingDialog();
    if (existingDialog) return buildDialogSnapshot(existingDialog);
    let offDialog: (() => void) | undefined;
    const dialogRace = new Promise<{ kind: 'dialog'; dialog: NonNullable<ReturnType<BrowserObserver['getPendingDialog']>> }>((resolve) => {
      offDialog = observer.onDialogOpened((dialog) => resolve({ kind: 'dialog', dialog }));
    });
    const captureRace = ax
      .capture(page, docEpoch, {
        detail: effectiveDetail,
        selector: parsed.selector,
        max_text_chars: maxText,
        max_elements: maxElements,
        diff: parsed.diff,
        include_hidden: parsed.include_hidden,
      })
      .then((snap) => ({ kind: 'snap' as const, snap }));
    // Prevent unhandled rejection if dialog wins the race and capture rejects later.
    captureRace.catch(() => {});
    let outcome:
      | { kind: 'dialog'; dialog: NonNullable<ReturnType<BrowserObserver['getPendingDialog']>> }
      | { kind: 'snap'; snap: BrowserAxSnapshotResult };
    try {
      outcome = await Promise.race([captureRace, dialogRace]);
    } finally {
      offDialog?.();
    }
    if (outcome.kind === 'dialog') {
      return buildDialogSnapshot(outcome.dialog);
    }
    const axSnap: BrowserAxSnapshotResult = outcome.snap;
    const diagnostics: BrowserDiagnosticsSummary = observer.snapshot(parsed.diag_after);
    const currentState = interaction.state();
    const recipe = this.resolveWebAiRecipe(host, axSnap.url, Boolean(currentState.attention));
    const trimmed = axSnap.text_truncated || axSnap.tree_truncated || axSnap.elements_truncated;
    return {
      browser_id: id,
      project_id: host.config.workspace.id,
      url: axSnap.url,
      navigation_mode: surface.navigation_mode,
      title: axSnap.title,
      snapshot_id: axSnap.snapshot_id,
      page_revision: observed.page_revision,
      doc_epoch: observed.doc_epoch,
      viewport_epoch: observed.viewport_epoch,
      page_changed: observed.page_revision !== currentState.page_revision,
      control: currentState,
      ...(currentState.attention ? { attention: currentState.attention } : {}),
      ...(recipe ? { web_ai_recipe: recipe } : {}),
      detail: effectiveDetail,
      ...(parsed.selector === undefined ? {} : { selector: parsed.selector }),
      tree: axSnap.tree,
      tree_truncated: axSnap.tree_truncated,
      diff_applied: axSnap.diff_applied,
      ...(axSnap.diff_base_snapshot_id === undefined
        ? {}
        : { diff_base_snapshot_id: axSnap.diff_base_snapshot_id }),
      text: axSnap.text,
      truncated: axSnap.text_truncated,
      text_truncated: axSnap.text_truncated,
      elements: axSnap.elements,
      elements_truncated: axSnap.elements_truncated,
      ...(trimmed
        ? {
            truncation_hint: `Snapshot trimmed for ${isWebAi ? 'web_ai_hub' : effectiveDetail} context budget (max_text_chars=${maxText}, max_elements=${maxElements}). Pass diff:true, selector, detail:"full", or explicit limits to inspect more.`,
          }
        : {}),
      diagnostics,
      pending_dialog: diagnostics.pending_dialog,
      ...(parsed.events_after === undefined
        ? {}
        : this.eventPage(surface, parsed.events_after, parsed.event_limit ?? 20)),
      execution_node_id: host.config.node_id,
    };
  }
  async navigate(host: Host, id: string, url: string, options: BrowserSnapshotOptions = {}, actor?: BrowserActor) {
    snapshotOptionsSchema.parse(options);
    const surface = this.get(host, id);
    if (surface.edgeBridge) {
      const edge = surface.edgeBridge;
      const target = validateEdgeBridgeUrl(url, edge.url(), {
        allowLoopbackForTests: this.edgeBridge.allowLoopbackForTests,
      });
      await edge.runAction(actor, async () => {
        try {
          const info = await this.edgeBridge.navigate(edge.profileId, edge.tabId, target.href, edge.url());
          edge.recordSnapshotMeta({ url: info.url, title: info.title });
          this.rememberUrl(surface);
        } catch (err) {
          if (err instanceof CrossnodeError && err.code === 'SCOPE_DENIED') throw err;
          fail(
            'BROWSER_EFFECT_UNKNOWN',
            'Navigation may have started. Inspect the current page before another attempt.',
          );
        }
      });
      return this.snapshot(host, id, {
        ...(actor && options.detail === undefined ? { detail: 'compact' as const } : {}),
        ...options,
      });
    }
    const page = surface.page!;
    const target = surface.navigation_mode === 'public_web' ? publicBrowserTarget(url, page.url()) : new URL(url, surface.origin);
    if (surface.navigation_mode === 'service' && (target.origin !== surface.origin || target.username || target.password))
      fail('SCOPE_DENIED', 'Navigation is limited to the registered development service origin.');
    await surface.interaction.runAction(actor, async () => {
      try {
        await page.goto(target.href, { waitUntil: 'domcontentloaded' });
      } catch {
        const netMsg = surface.network?.failure()?.message ?? surface.sharedProxyReg?.failure()?.message;
        fail(
          'BROWSER_EFFECT_UNKNOWN',
          'Navigation may have started. Inspect the current page before another attempt.' + (netMsg ? ' ' + netMsg : ''),
        );
      }
    });
    return this.snapshot(host, id, {
      ...(actor && options.detail === undefined ? { detail: 'compact' as const } : {}),
      ...options,
    });
  }
  /** Observe a rejected action for the next model decision; never replay a mutation. */
  async withPreflightRecovery<T>(
    host: Host,
    id: string,
    actor: BrowserActor | undefined,
    authorize: () => void,
    work: () => Promise<T>,
  ): Promise<T> {
    try { return await work(); }
    catch (error) {
      const recipeFallback = error instanceof CrossnodeError ? getRecipeFallbackGuidance(error) : undefined;
      if (!(error instanceof CrossnodeError) ||
          (!['BROWSER_PAGE_CHANGED', 'BROWSER_SNAPSHOT_REQUIRED'].includes(error.code) && !recipeFallback) ||
          requestErrorOutcome(error) !== 'rejected') throw error;
      try {
        authorize();
        const state = this.liveState(host, id);
        const recovery: BrowserRecovery = {
          action_executed: false,
          expected_revision: actor?.expected_revision ?? null,
          current_revision: state.page_revision,
          next_action: state.mode === 'agent' ? 'read_snapshot' : 'wait_for_owner',
          ...(recipeFallback ? { snapshot: { recipe_fallback_guidance: recipeFallback } } : {}),
        };
        if (state.mode === 'agent') {
          try {
            // No actor: recovery must not acquire or extend an Agent control lease.
            const snapshot = await this.snapshot(host, id, { detail: 'compact', max_text_chars: 6000, max_elements: 30 });
            authorize();
            const current = this.liveState(host, id);
            snapshot.page_changed ||= current.page_revision !== snapshot.page_revision;
            recovery.current_revision = current.page_revision;
            recovery.next_action = current.mode !== 'agent' ? 'wait_for_owner'
              : snapshot.page_changed ? 'read_snapshot' : 'review_snapshot';
            recovery.snapshot = recipeFallback
              ? { ...snapshot, recipe_fallback_guidance: recipeFallback }
              : snapshot;
          } catch {
            // Failed reads must not replace the known no-effect operation outcome.
          }
        }
        authorize();
        setBrowserRecovery(error, recovery);
      } catch {
        // Closed/revoked browsers disclose no new observation.
      }
      throw error;
    }
  }
  async action(
    host: Host,
    id: string,
    p: BrowserActionStepInput,
    options: BrowserSnapshotOptions = {},
    actor?: BrowserActor,
  ) {
    snapshotOptionsSchema.parse(options);
    const surface = this.get(host, id);
    const result: Pick<BrowserBatchStepOutcome, 'final_text' | 'final_text_truncated'> & {
      downloads?: import('./browser-observer.ts').BrowserDownloadEntry[];
      blocked_for_confirmation?: boolean;
      action_executed?: boolean;
      attention?: BrowserAttention;
    } = {};
    let blockedAttention: Extract<BrowserAttention, { reason: 'send_confirmation_required' }> | undefined;
    if (surface.edgeBridge) {
      const edge = surface.edgeBridge;
      await edge.runAction(actor, async (epoch = edge.state().control_epoch) => {
        const recipe = this.resolveWebAiRecipe(host, edge.url());
        if (actor) {
          if (['fill', 'type', 'upload', 'drop_files', 'select', 'check', 'uncheck'].includes(p.action)) {
            edge.clearApprovedSend();
          }
          const currentDocEpoch = edge.getDocEpoch();
          if (recipe?.send_confirmation_required) {
            const inspection = await this.edgeBridge.inspectSend(edge.profileId, edge.tabId, p, recipe);
            if (inspection.isSend && !edge.consumeApprovedSend(recipe.site, currentDocEpoch, inspection.promptPreview)) {
              blockedAttention = edge.requestSendConfirmation({
                site: recipe.site,
                url: edge.url(),
                action: p.action,
                summary: inspection.summary,
                prompt_preview: inspection.promptPreview,
                doc_epoch: currentDocEpoch,
                target_selector: p.selector,
                target_ref: p.ref,
              });
              result.blocked_for_confirmation = true;
              result.action_executed = false;
              result.attention = blockedAttention;
              return;
            }
          }
        }
        edge.assertAutomation(epoch);
        actor?.before_action?.();
        const stepOut = await this.edgeBridge.action(edge.profileId, edge.tabId, p);
        if (typeof stepOut.page_revision === 'number') edge.bumpRevision(stepOut.page_revision);
        if (stepOut.final_text !== undefined) result.final_text = stepOut.final_text;
        if (stepOut.final_text_truncated !== undefined) result.final_text_truncated = stepOut.final_text_truncated;
        this.event(surface, 'action.' + p.action, {
          ...(p.ref ? { ref: p.ref } : {}),
          ...(p.selector ? { selector: p.selector } : {}),
          ...(p.point ? { point: p.point } : {}),
          value_length: p.value?.length ?? 0,
        });
      });
      const postOptions: BrowserSnapshotOptions = {
        ...(actor && options.detail === undefined ? { detail: 'compact' as const } : {}),
        ...(p.wait_state === 'stable' ? { diff: true } : {}),
        ...options,
      };
      if (blockedAttention) {
        const current = edge.state();
        const recipe = this.resolveWebAiRecipe(host, edge.url(), true);
        const diagnostics = await this.edgeBridge.diagnostics(edge.profileId, edge.tabId, options.diag_after ?? 0);
        return {
          browser_id: id,
          project_id: host.config.workspace.id,
          url: edge.url(),
          navigation_mode: surface.navigation_mode,
          title: current.title,
          snapshot_id: 0,
          ...result,
          ...(recipe ? { web_ai_recipe: recipe } : {}),
          page_revision: current.page_revision,
          doc_epoch: current.doc_epoch,
          viewport_epoch: current.viewport_epoch,
          page_changed: false,
          control: current,
          detail: postOptions.detail ?? 'compact',
          tree: '',
          tree_truncated: false,
          diff_applied: false,
          text: '',
          truncated: false,
          text_truncated: false,
          elements: [],
          elements_truncated: false,
          diagnostics,
          pending_dialog: null,
          execution_node_id: host.config.node_id,
        };
      }
      const snapshot = await this.snapshot(host, id, postOptions);
      return { ...snapshot, ...result };
    }
    const page = surface.page!;
    const ax = surface.ax!;
    const observer = surface.observer!;
    const interaction = surface.interaction as BrowserLive;
    const resolveDownloadFiles = actor ? actor.resolveDownloadFiles : async () => host.files;
    const runWork = async (epoch = interaction.state().control_epoch) => {
      const recipe = this.resolveWebAiRecipe(host, page.url());
      if (actor) {
        if (['fill', 'type', 'upload', 'drop_files', 'select', 'check', 'uncheck'].includes(p.action)) {
          interaction.clearApprovedSend();
        }
        const currentDocEpoch = interaction.getDocEpoch();
        if (recipe?.send_confirmation_required) {
          const inspection = await inspectSendSubmission(
            page,
            ax,
            currentDocEpoch,
            p,
            recipe,
          );
          if (inspection.isSend && !interaction.consumeApprovedSend(recipe.site, currentDocEpoch, inspection.promptPreview)) {
            blockedAttention = interaction.requestSendConfirmation({
              site: recipe.site,
              url: page.url(),
              action: p.action,
              summary: inspection.summary,
              prompt_preview: inspection.promptPreview,
              doc_epoch: currentDocEpoch,
              target_selector: p.selector,
              target_ref: p.ref,
            });
            result.blocked_for_confirmation = true;
            result.action_executed = false;
            result.attention = blockedAttention;
            return;
          }
        }
      }
      const captured = await observer.withDownloadCapture(
        resolveDownloadFiles,
        () => {
          interaction.assertAutomation(epoch);
          actor?.before_action?.();
        },
        async () =>
          executeBrowserStep(
            {
              page,
              ax,
              observer,
              docEpoch: () => interaction.getDocEpoch(),
              files: host.files,
              resolveUploadFiles: actor?.resolveUploadFiles,
              beforeUpload: actor?.before_action,
              onUpload: progress => interaction.setUpload(progress),
              assertControl: () => interaction.assertAutomation(epoch),
              ...(recipe ? { webAiRecipe: recipe } : {}),
            },
            p,
          ),
      );
      Object.assign(result, captured.value);
      if (captured.downloads.length > 0) result.downloads = captured.downloads;
      this.event(surface, 'action.' + p.action, {
        ...(p.ref ? { ref: p.ref } : {}),
        ...(p.selector ? { selector: p.selector } : {}),
        ...(p.point ? { point: p.point } : {}),
        value_length: p.value?.length ?? 0,
      });
    };
    if (p.action === 'dialog') {
      await interaction.runUrgentAction(actor, runWork);
    } else {
      await interaction.runAction(actor, runWork);
    }
    const postOptions: BrowserSnapshotOptions = {
      ...(actor && options.detail === undefined ? { detail: 'compact' as const } : {}),
      ...(p.wait_state === 'stable' ? { diff: true } : {}),
      ...options,
    };
    if (blockedAttention) {
      const current = interaction.state();
      const recipe = this.resolveWebAiRecipe(host, page.url(), true);
      return {
        browser_id: id,
        project_id: host.config.workspace.id,
        url: page.url(),
        navigation_mode: surface.navigation_mode,
        title: current.title,
        snapshot_id: 0,
        ...result,
        ...(recipe ? { web_ai_recipe: recipe } : {}),
        page_revision: current.page_revision,
        doc_epoch: current.doc_epoch,
        viewport_epoch: current.viewport_epoch,
        page_changed: false,
        control: current,
        detail: postOptions.detail ?? 'compact',
        tree: '',
        tree_truncated: false,
        diff_applied: false,
        text: '',
        truncated: false,
        text_truncated: false,
        elements: [],
        elements_truncated: false,
        diagnostics: observer.snapshot(options.diag_after),
        pending_dialog: observer.getPendingDialog(),
        execution_node_id: host.config.node_id,
      };
    }
    try {
      const snapshot = await this.snapshot(host, id, postOptions);
      return { ...snapshot, ...result };
    } catch (error) {
      const current = interaction.state();
      return {
        browser_id: id,
        project_id: host.config.workspace.id,
        url: page.url(),
        navigation_mode: surface.navigation_mode,
        title: current.title,
        snapshot_id: 0,
        ...result,
        action_succeeded: true,
        snapshot_error: error instanceof Error ? error.message : String(error),
        page_revision: current.page_revision,
        doc_epoch: current.doc_epoch,
        viewport_epoch: current.viewport_epoch,
        page_changed: false,
        control: current,
        detail: options.detail ?? 'full',
        tree: '',
        tree_truncated: false,
        diff_applied: false,
        text: '',
        truncated: false,
        text_truncated: false,
        elements: [],
        elements_truncated: false,
        diagnostics: observer.snapshot(options.diag_after),
        pending_dialog: observer.getPendingDialog(),
        execution_node_id: host.config.node_id,
      };
    }
  }
  async batch(
    host: Host,
    id: string,
    input: { steps: BrowserActionStepInput[]; stop_on_error?: boolean },
    options: BrowserSnapshotOptions = {},
    actor?: BrowserActor,
  ) {
    snapshotOptionsSchema.parse(options);
    const surface = this.get(host, id);
    const stopOnError = input.stop_on_error !== false;
    const outcomes: BrowserBatchStepOutcome[] = [];
    let halted = false;
    let blockedAttention: Extract<BrowserAttention, { reason: 'send_confirmation_required' }> | undefined;
    let lastRecipeFallbackGuidance: WebAiRecipeFallbackGuidance | undefined;
    const batchDeadline = Date.now() + (input.steps.some(step => step.wait_state === 'stable' || (step.timeout_ms ?? 0) > 60_000) ? 120_000 : 60_000);
    if (surface.edgeBridge) {
      const edge = surface.edgeBridge;
      await edge.runAction(actor, async (controlEpoch) => {
        const initialDocEpoch = edge.getDocEpoch();
        for (let index = 0; index < input.steps.length; index++) {
          const step = input.steps[index]!;
          const started = Date.now();
          try {
            if (Date.now() > batchDeadline) {
              fail('TIMEOUT', 'browser_batch exceeded its execution deadline.');
            }
            edge.assertAgentControl(actor ? { ...actor, expected_revision: undefined } : undefined, controlEpoch);
            const currentDocEpoch = edge.getDocEpoch();
            if (
              currentDocEpoch !== initialDocEpoch &&
              step.action !== 'wait_for' &&
              step.action !== 'dialog' &&
              (step.selector || step.point)
            ) {
              fail(
                'BROWSER_PAGE_CHANGED',
                'The page navigated mid-batch; take a fresh snapshot before targeting elements by selector or coordinates.',
              );
            }
            const recipe = this.resolveWebAiRecipe(host, edge.url());
            if (actor) {
              if (['fill', 'type', 'upload', 'drop_files', 'select', 'check', 'uncheck'].includes(step.action)) {
                edge.clearApprovedSend();
              }
              if (recipe?.send_confirmation_required) {
                const inspection = await this.edgeBridge.inspectSend(edge.profileId, edge.tabId, step, recipe);
                if (inspection.isSend && !edge.consumeApprovedSend(recipe.site, currentDocEpoch, inspection.promptPreview)) {
                  blockedAttention = edge.requestSendConfirmation({
                    site: recipe.site,
                    url: edge.url(),
                    action: step.action,
                    summary: inspection.summary,
                    prompt_preview: inspection.promptPreview,
                    doc_epoch: currentDocEpoch,
                    target_selector: step.selector,
                    target_ref: step.ref,
                  });
                  outcomes.push({
                    index,
                    action: step.action,
                    status: 'failed',
                    duration_ms: Date.now() - started,
                    error: {
                      code: 'SEND_CONFIRMATION_REQUIRED',
                      message: 'Paused before sending on high-risk site; waiting for owner confirmation.',
                    },
                  });
                  halted = true;
                  break;
                }
              }
            }
            edge.assertAutomation(controlEpoch);
            actor?.before_action?.();
            const stepOut = await this.edgeBridge.action(edge.profileId, edge.tabId, {
              ...step,
              timeout_ms: Math.min(
                step.timeout_ms ?? (step.wait_state === 'stable' ? 60_000 : 5000),
                Math.max(1, batchDeadline - Date.now()),
              ),
            });
            if (typeof stepOut.page_revision === 'number') edge.bumpRevision(stepOut.page_revision);
            outcomes.push({
              index,
              action: step.action,
              status: 'succeeded',
              ...(stepOut.final_text !== undefined ? { final_text: stepOut.final_text } : {}),
              ...(stepOut.final_text_truncated !== undefined ? { final_text_truncated: stepOut.final_text_truncated } : {}),
              duration_ms: Date.now() - started,
            });
            this.event(surface, 'action.' + step.action, {
              batch_index: index,
              ...(step.ref ? { ref: step.ref } : {}),
              ...(step.selector ? { selector: step.selector } : {}),
              value_length: step.value?.length ?? 0,
            });
          } catch (error) {
            const code = error instanceof CrossnodeError ? error.code : 'BROWSER_EFFECT_UNKNOWN';
            const message = error instanceof Error ? error.message : String(error);
            const fallbackGuidance = getRecipeFallbackGuidance(error);
            if (fallbackGuidance) lastRecipeFallbackGuidance = fallbackGuidance;
            outcomes.push({
              index,
              action: step.action,
              status: 'failed',
              duration_ms: Date.now() - started,
              error: { code, message },
              ...(fallbackGuidance ? { recipe_fallback_guidance: fallbackGuidance } : {}),
            });
            const mustHalt =
              stopOnError ||
              code === 'BROWSER_EFFECT_UNKNOWN' ||
              code === 'BROWSER_OWNER_CONTROLLED' ||
              code === 'BROWSER_CONTROL_CHANGED' ||
              code === 'BROWSER_DIALOG_PENDING' ||
              code === 'TIMEOUT';
            if (mustHalt) {
              halted = true;
              break;
            }
          }
        }
      });
      const batchSnapshotOpts: BrowserSnapshotOptions = {
        ...(actor && options.detail === undefined ? { detail: 'compact' as const } : {}),
        ...(input.steps.some((step) => step.wait_state === 'stable') ? { diff: true } : {}),
        ...options,
      };
      const snapshot = await this.snapshot(host, id, batchSnapshotOpts).catch(() => null);
      return {
        ...(snapshot ?? {
          browser_id: id,
          project_id: host.config.workspace.id,
          url: edge.url(),
          page_revision: edge.state().page_revision,
          doc_epoch: edge.getDocEpoch(),
          control: edge.state(),
        }),
        ...(blockedAttention
          ? {
              blocked_for_confirmation: true,
              action_executed: outcomes.some((o) => o.status === 'succeeded'),
              attention: blockedAttention,
            }
          : {}),
        ...(lastRecipeFallbackGuidance
          ? { recipe_fallback_guidance: lastRecipeFallbackGuidance }
          : {}),
        batch: {
          total_steps: input.steps.length,
          executed_steps: outcomes.length,
          succeeded_steps: outcomes.filter((o) => o.status === 'succeeded').length,
          failed_steps: outcomes.filter((o) => o.status === 'failed').length,
          halted,
          steps: outcomes,
        },
      };
    }
    const page = surface.page!;
    const ax = surface.ax!;
    const observer = surface.observer!;
    const interaction = surface.interaction as BrowserLive;
    const resolveDownloadFiles = actor ? actor.resolveDownloadFiles : async () => host.files;
    const batchDownloads: import('./browser-observer.ts').BrowserDownloadEntry[] = [];
    await interaction.runAction(actor, async (controlEpoch) => {
      const initialDocEpoch = interaction.getDocEpoch();
      for (let index = 0; index < input.steps.length; index++) {
        const step = input.steps[index]!;
        const started = Date.now();
        try {
          if (Date.now() > batchDeadline) {
            fail('TIMEOUT', 'browser_batch exceeded its execution deadline.');
          }
          // Re-check owner takeover and session authorization before EVERY step.
          if (index && step.action !== 'dialog') await interaction.checkVerification();
          // runAction already fenced the caller's initial revision, then advanced it.
          interaction.assertAgentControl(actor ? { ...actor, expected_revision: undefined } : undefined, controlEpoch);
          // If a previous step caused a full document navigation, fence stale selector/point targeting.
          const currentDocEpoch = interaction.getDocEpoch();
          if (
            currentDocEpoch !== initialDocEpoch &&
            step.action !== 'wait_for' &&
            step.action !== 'dialog' &&
            (step.selector || step.point)
          ) {
            fail(
              'BROWSER_PAGE_CHANGED',
              'The page navigated mid-batch; take a fresh snapshot before targeting elements by selector or coordinates.',
            );
          }
          const recipe = this.resolveWebAiRecipe(host, page.url());
          if (actor) {
            if (['fill', 'type', 'upload', 'drop_files', 'select', 'check', 'uncheck'].includes(step.action)) {
              interaction.clearApprovedSend();
            }
            if (recipe?.send_confirmation_required) {
              const inspection = await inspectSendSubmission(
                page,
                ax,
                currentDocEpoch,
                step,
                recipe,
              );
              if (inspection.isSend && !interaction.consumeApprovedSend(recipe.site, currentDocEpoch, inspection.promptPreview)) {
                blockedAttention = interaction.requestSendConfirmation({
                  site: recipe.site,
                  url: page.url(),
                  action: step.action,
                  summary: inspection.summary,
                  prompt_preview: inspection.promptPreview,
                  doc_epoch: currentDocEpoch,
                  target_selector: step.selector,
                  target_ref: step.ref,
                });
                outcomes.push({
                  index,
                  action: step.action,
                  status: 'failed',
                  duration_ms: Date.now() - started,
                  error: {
                    code: 'SEND_CONFIRMATION_REQUIRED',
                    message: 'Paused before sending on high-risk site; waiting for owner confirmation.',
                  },
                });
                halted = true;
                break;
              }
            }
          }
          const captured = await observer.withDownloadCapture(
            resolveDownloadFiles,
            () => {
              interaction.assertAutomation(controlEpoch);
              actor?.before_action?.();
            },
            async () =>
              executeBrowserStep(
                {
                  page,
                  ax,
                  observer,
                  docEpoch: () => interaction.getDocEpoch(),
                  files: host.files,
                  resolveUploadFiles: actor?.resolveUploadFiles,
                  beforeUpload: actor?.before_action,
                  onUpload: progress => interaction.setUpload(progress),
                  assertControl: () => interaction.assertAutomation(controlEpoch),
                  ...(recipe ? { webAiRecipe: recipe } : {}),
                },
                { ...step, timeout_ms: Math.min(step.timeout_ms ?? (step.wait_state === 'stable' ? 60_000 : 5000), Math.max(1, batchDeadline - Date.now())) },
              ),
          );
          const result = captured.value;
          if (captured.downloads.length > 0) batchDownloads.push(...captured.downloads);
          outcomes.push({
            index,
            action: step.action,
            status: 'succeeded',
            ...result,
            duration_ms: Date.now() - started,
          });
          this.event(surface, 'action.' + step.action, {
            batch_index: index,
            ...(step.ref ? { ref: step.ref } : {}),
            ...(step.selector ? { selector: step.selector } : {}),
            value_length: step.value?.length ?? 0,
          });
        } catch (error) {
          const code = error instanceof CrossnodeError ? error.code : 'BROWSER_EFFECT_UNKNOWN';
          const message = error instanceof Error ? error.message : String(error);
          const fallbackGuidance = getRecipeFallbackGuidance(error);
          if (fallbackGuidance) lastRecipeFallbackGuidance = fallbackGuidance;
          outcomes.push({
            index,
            action: step.action,
            status: 'failed',
            duration_ms: Date.now() - started,
            error: { code, message },
            ...(fallbackGuidance ? { recipe_fallback_guidance: fallbackGuidance } : {}),
          });
          const mustHalt =
            stopOnError ||
            code === 'BROWSER_EFFECT_UNKNOWN' ||
            code === 'BROWSER_OWNER_CONTROLLED' ||
            code === 'BROWSER_CONTROL_CHANGED' ||
            code === 'BROWSER_DIALOG_PENDING' ||
            code === 'TIMEOUT';
          if (mustHalt) {
            halted = true;
            break;
          }
        }
      }
    });
    const batchSnapshotOpts: BrowserSnapshotOptions = {
      ...(actor && options.detail === undefined ? { detail: 'compact' as const } : {}),
      ...(input.steps.some(step => step.wait_state === 'stable') ? { diff: true } : {}),
      ...options,
    };
    const snapshot = await this.snapshot(host, id, batchSnapshotOpts).catch(() => null);
    return {
      ...(snapshot ?? {
        browser_id: id,
        project_id: host.config.workspace.id,
        url: page.url(),
        page_revision: interaction.state().page_revision,
        doc_epoch: interaction.getDocEpoch(),
        control: interaction.state(),
      }),
      ...(blockedAttention
        ? {
            blocked_for_confirmation: true,
            action_executed: outcomes.some((o) => o.status === 'succeeded'),
            attention: blockedAttention,
          }
        : {}),
      ...(batchDownloads.length > 0 ? { downloads: batchDownloads } : {}),
      ...(lastRecipeFallbackGuidance
        ? { recipe_fallback_guidance: lastRecipeFallbackGuidance }
        : {}),
      batch: {
        total_steps: input.steps.length,
        executed_steps: outcomes.length,
        succeeded_steps: outcomes.filter((o) => o.status === 'succeeded').length,
        failed_steps: outcomes.filter((o) => o.status === 'failed').length,
        halted,
        steps: outcomes,
      },
    };
  }
  async evaluate(
    host: Host,
    id: string,
    input: BrowserEvalInput,
    actor?: BrowserActor,
  ) {
    const surface = this.get(host, id);
    if (surface.edgeBridge) {
      const edge = surface.edgeBridge;
      const result = await edge.runAction(actor, async () => {
        if (actor && this.resolveWebAiRecipe(host, edge.url())?.send_confirmation_required) {
          fail(
            'SCOPE_DENIED',
            'browser_eval is disabled on send-confirmation-guarded Web AI sites; use browser_snapshot and browser_action.',
          );
        }
        return this.edgeBridge.evaluate(edge.profileId, edge.tabId, input);
      });
      const state = edge.state();
      return {
        browser_id: id,
        project_id: host.config.workspace.id,
        url: edge.url(),
        value: result.value,
        type: result.type,
        truncated: result.truncated,
        page_revision: state.page_revision,
        doc_epoch: state.doc_epoch,
        control: state,
      };
    }
    const page = surface.page!;
    const result = await surface.interaction.runAction(actor, async () => {
      if (actor && this.resolveWebAiRecipe(host, page.url())?.send_confirmation_required) {
        fail(
          'SCOPE_DENIED',
          'browser_eval is disabled on send-confirmation-guarded Web AI sites; use browser_snapshot and browser_action.',
        );
      }
      return executeBrowserEval(page, input, surface.observer);
    });
    const state = surface.interaction.state();
    return {
      browser_id: id,
      project_id: host.config.workspace.id,
      url: page.url(),
      value: result.value,
      type: result.type,
      truncated: result.truncated,
      page_revision: state.page_revision,
      doc_epoch: state.doc_epoch,
      control: state,
    };
  }
  async emulate(
    host: Host,
    id: string,
    input: BrowserEmulateInput,
    actor?: BrowserActor,
  ) {
    const surface = this.get(host, id);
    if (actor) surface.interaction.observe(actor);
    const presetDefaults = input.preset ? VIEWPORT_PRESETS[input.preset] : undefined;
    const width = input.width ?? presetDefaults?.width;
    const height = input.height ?? presetDefaults?.height;
    const device_scale_factor = input.device_scale_factor ?? presetDefaults?.device_scale_factor;
    const is_mobile = input.is_mobile ?? presetDefaults?.is_mobile;
    const state = await surface.interaction.emulate({
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(device_scale_factor !== undefined ? { device_scale_factor } : {}),
      ...(is_mobile !== undefined ? { is_mobile } : {}),
      ...(input.color_scheme !== undefined ? { color_scheme: input.color_scheme } : {}),
    });
    return {
      browser_id: id,
      project_id: host.config.workspace.id,
      viewport: { width: state.width, height: state.height },
      device_scale_factor: state.device_scale_factor,
      ...(is_mobile !== undefined ? { is_mobile } : {}),
      ...(input.color_scheme !== undefined ? { color_scheme: input.color_scheme } : {}),
      page_revision: state.page_revision,
      doc_epoch: state.doc_epoch,
      viewport_epoch: state.viewport_epoch,
      control: state,
    };
  }
  liveState(host: Host, id: string) {
    const surface = this.get(host, id);
    const state = surface.interaction.state();
    if (surface.edgeBridge) {
      const edgePid = state.edge_pid ?? this.edgeBridge.getProfilePid(surface.edgeBridge.profileId);
      if (edgePid && state.edge_pid !== edgePid) {
        return { ...state, edge_pid: edgePid };
      }
    }
    return state;
  }
  subscribeState(host: Host, id: string, listener: (state: BrowserLiveState) => void) {
    return this.get(host, id).interaction.subscribeState(listener);
  }
  setPopupNotice(host: Host, id: string, notice: BrowserPopupNotice | null) {
    const surface = this.live.get(id);
    if (!surface || surface.project_id !== host.config.workspace.id) return;
    surface.interaction.setPopupNotice(notice);
  }
  markForwardDisconnected(projectId: string, id: string) {
    const surface = this.live.get(id);
    if (!surface || surface.project_id !== projectId) return;
    surface.interaction.markForwardDisconnected();
  }
  stopNavigation(host: Host, id: string, ownerId?: string, navigationId?: number) {
    return this.get(host, id).interaction.stopNavigation(ownerId, navigationId);
  }
  async pickElement(
    host: Host,
    id: string,
    request:
      | { action: 'start' }
      | { action: 'cancel' }
      | { action: 'hover'; x: number; y: number; page_revision: number; viewport_epoch: number }
      | { action: 'select'; x: number; y: number; page_revision: number; viewport_epoch: number }
      | { action: 'screenshot'; page_revision: number; viewport_epoch: number; rect: PickedElementRect; label?: string },
  ): Promise<{
    state: BrowserLiveState;
    hit?: PickedElement | null;
    picked?: PickedElement | null;
    page_changed?: boolean;
    screenshot?: {
      artifact_id: string;
      name: string;
      path: string;
      bytes: number;
      mime_type: string;
      kind: 'image';
    };
  }> {
    const surface = this.get(host, id);
    if (surface.edgeBridge) {
      if (request.action === 'cancel') return { state: surface.edgeBridge.state() };
      fail('INVALID_REQUEST', 'In-workbench element picker is not available for external Edge Bridge windows.');
    }
    const interaction = surface.interaction as BrowserLive;
    if (request.action === 'start') {
      const state = await interaction.startPicker();
      return { state };
    }
    if (request.action === 'cancel') {
      const state = await interaction.cancelPicker();
      return { state };
    }
    if (request.action === 'hover') {
      return interaction.hoverElementAt(
        request.x,
        request.y,
        request.page_revision,
        request.viewport_epoch,
      );
    }
    if (request.action === 'select') {
      return interaction.pickElementAt(
        request.x,
        request.y,
        request.page_revision,
        request.viewport_epoch,
      );
    }
    const bytes = await interaction.captureElementScreenshot(
      request.rect,
      request.page_revision,
      request.viewport_epoch,
    );
    const safeBase = (request.label || 'element')
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'element';
    const fileName = `browser-pick-${safeBase}.png`;
    const artifact = await this.artifacts.importImage(host, fileName, bytes.toString('base64'));
    return {
      state: surface.interaction.state(),
      screenshot: {
        artifact_id: artifact.id,
        name: artifact.name ?? fileName,
        path: artifact.path,
        bytes: artifact.bytes,
        mime_type: artifact.mime_type ?? 'image/png',
        kind: 'image',
      },
    };
  }
  subscribeFrames(host: Host, id: string, listener: (frame: BrowserLiveFrame) => void | Promise<void>) {
    return this.get(host, id).interaction.subscribe(listener);
  }
  takeControl(host: Host, id: string, ownerId: string, automatic = false) {
    return this.get(host, id).interaction.takeControl(ownerId, automatic);
  }
  syncViewport(host: Host, id: string, input: import('./browser-live.ts').StageViewport, appMode: boolean) {
    return this.get(host, id).interaction.syncViewport(input, appMode);
  }
  attachFiles(host: Host, id: string, input: import('./browser-live.ts').StageFiles) {
    return this.get(host, id).interaction.attachFiles(input);
  }
  configureViewport(host: Host, id: string, value: BrowserViewport) {
    return this.get(host, id).interaction.configureViewport(value);
  }
  requestSyncFrame(host: Host, id: string) {
    return this.get(host, id).interaction.requestSyncFrame();
  }
  returnControl(host: Host, id: string, ownerId: string, controlEpoch: number) {
    return this.get(host, id).interaction.returnControl(ownerId, controlEpoch);
  }
  releaseAgent(host: Host, id: string, sessionId: string) {
    return this.get(host, id).interaction.releaseAgent(sessionId);
  }
  input(host: Host, id: string, input: BrowserOwnerInput) {
    return this.get(host, id).interaction.input(input);
  }
  async disconnectOwner(host: Host, id: string, ownerId: string) {
    return this.get(host, id).interaction.disconnectOwner(ownerId);
  }
  async screenshot(
    host: Host,
    id: string,
    actor?: BrowserActor,
    options: BrowserScreenshotOptions = {},
  ): Promise<{
    id: string;
    project_id: string;
    name: string;
    kind: 'file' | 'image' | 'video';
    path: string;
    hash: string;
    bytes: number;
    created_at: string;
    mime_type: 'image/png' | 'image/jpeg';
    compressed?: boolean;
    annotate_refs?: boolean;
    viewport: { width: number; height: number };
    url: string;
    page_revision: number;
    doc_epoch?: number;
    viewport_epoch: number;
    page_changed: boolean;
    control: BrowserLiveState;
  }> {
    const surface = this.get(host, id);
    surface.interaction.observe(actor);
    const observed = surface.interaction.state();
    const MAX_BYTES = 1024 * 1024;
    const effectiveAnnotateRefs =
      options.annotate_refs !== undefined
        ? Boolean(options.annotate_refs)
        : this.resolveSomAnnotateDefault(host, id);
    const effectiveOptions: BrowserScreenshotOptions =
      effectiveAnnotateRefs !== options.annotate_refs
        ? { ...options, annotate_refs: effectiveAnnotateRefs }
        : options;
    if (surface.edgeBridge) {
      const edge = surface.edgeBridge;
      const captured = await edge.captureScreenshotWithPolicy(effectiveOptions, MAX_BYTES);
      const ext = captured.mime_type === 'image/jpeg' ? '.jpg' : '.png';
      const artifact = await this.artifacts.capture(host, 'browser/' + id + ext, captured.bytes);
      const postState = edge.state();
      return {
        ...artifact,
        mime_type: captured.mime_type,
        compressed: captured.compressed,
        annotate_refs: effectiveAnnotateRefs,
        viewport: { width: postState.width, height: postState.height },
        url: edge.url(),
        page_revision: observed.page_revision,
        doc_epoch: observed.doc_epoch,
        viewport_epoch: observed.viewport_epoch,
        page_changed: observed.page_revision !== postState.page_revision,
        control: postState,
      };
    }
    const page = surface.page!;
    const ax = surface.ax!;
    const interaction = surface.interaction as BrowserLive;
    const useSmart =
      Boolean(effectiveOptions.annotate_refs || effectiveOptions.full_page || effectiveOptions.ref || effectiveOptions.selector || effectiveOptions.format || effectiveOptions.quality);
    let bytes: Buffer;
    let mimeType: 'image/png' | 'image/jpeg' = 'image/png';
    let compressed = false;
    const docEpoch = observed.doc_epoch ?? interaction.getDocEpoch();
    if (useSmart) {
      const captured = await captureSmartScreenshot(
        page,
        ax,
        docEpoch,
        effectiveOptions,
        MAX_BYTES,
      );
      bytes = captured.bytes;
      mimeType = captured.mime_type;
      compressed = captured.compressed;
    } else {
      bytes = await interaction.screenshot();
      if (bytes.byteLength > MAX_BYTES) {
        const captured = await captureSmartScreenshot(
          page,
          ax,
          docEpoch,
          { format: 'auto' },
          MAX_BYTES,
        );
        bytes = captured.bytes;
        mimeType = captured.mime_type;
        compressed = captured.compressed;
      }
    }
    const ext = mimeType === 'image/jpeg' ? '.jpg' : '.png';
    const artifact = await this.artifacts.capture(host, 'browser/' + id + ext, bytes);
    return {
      ...artifact,
      mime_type: mimeType,
      compressed,
      annotate_refs: effectiveAnnotateRefs,
      viewport: { width: observed.width, height: observed.height },
      url: page.url(),
      page_revision: observed.page_revision,
      doc_epoch: observed.doc_epoch,
      viewport_epoch: observed.viewport_epoch,
      page_changed: observed.page_revision !== interaction.state().page_revision,
      control: interaction.state(),
    };
  }
  events(host: Host, id: string, after: number) {
    const surface = this.get(host, id);
    return {
      events: surface.events.filter((e) => e.sequence > after),
      first_available: surface.events[0]?.sequence ?? 0,
      events_dropped: after > 0 && after < (surface.events[0]?.sequence ?? 1) - 1,
    };
  }
  private eventPage(surface: Surface, after: number, limit: number) {
    if (after > surface.sequence)
      fail(
        'INVALID_REQUEST',
        'Browser event cursor is ahead of this browser runtime. Read again from zero.',
      );
    const available = surface.events.filter((event) => event.sequence > after);
    const events = available.slice(0, limit);
    const firstAvailable = surface.events[0]?.sequence ?? 0;
    return {
      browser_events: events,
      next_event_sequence: events.at(-1)?.sequence ?? after,
      first_available_event: firstAvailable,
      last_event_sequence: surface.sequence,
      history_truncated: firstAvailable > after + 1,
      has_more_events: available.length > events.length,
    };
  }
  async close(host: Host, id: string) {
    const creating = this.creating.get(id);
    if (creating) {
      if (creating.projectId !== host.config.workspace.id) fail('SCOPE_DENIED', 'Browser belongs to another project.');
      creating.abort.abort();
      await creating.done.catch(() => {});
    }
    const closing = this.closingBrowsers.get(id);
    if (closing) {
      if (closing.projectId !== host.config.workspace.id) fail('SCOPE_DENIED', 'Browser belongs to another project.');
      await closing.done;
      return { closed: true };
    }
    const surface = this.live.get(id);
    if (!surface) return { closed: true };
    if (surface.project_id !== host.config.workspace.id)
      fail('SCOPE_DENIED', 'Browser belongs to another project.');
    this.live.delete(id);
    this.terminal(id, 'closed');
    await this.closeSurfaceResources(id, surface.project_id, {
      browser: surface.browser,
      daemonRelease: surface.daemonRelease,
      interaction: surface.interaction,
      ax: surface.ax,
      observer: surface.observer,
      network: surface.network,
      sharedProxyReg: surface.isolated_profile && !surface.interaction.embedded ? surface.sharedProxyReg : undefined,
      cleanupListeners: surface.cleanupListeners,
    });
    return { closed: true };
  }
  private closeSurfaceResources(
    id: string,
    projectId: string,
    res: {
      browser: Browser | null;
      daemonRelease?: () => Promise<void>;
      interaction?: BrowserLive | EdgeBridgeSurface;
      ax?: BrowserAxTracker;
      observer?: BrowserObserver;
      network?: PublicBrowserProxy;
      sharedProxyReg?: SharedProxyRegistration;
      cleanupListeners?: () => void;
    },
  ): Promise<void> {
    const existing = this.closingBrowsers.get(id);
    if (existing) return existing.done;
    const done = Promise.resolve().then(async () => {
      res.cleanupListeners?.();
      const draining = Promise.allSettled([
        Promise.resolve().then(() => res.observer?.dispose()),
        Promise.resolve().then(() => res.ax?.dispose()),
        Promise.resolve().then(() => res.interaction?.close()),
      ]);
      const destroying = res.daemonRelease
        ? Promise.resolve().then(() => res.daemonRelease!())
        : res.browser
          ? Promise.resolve().then(() => res.browser!.close())
          : Promise.resolve();
      const [drainResults, destroyResult] = await Promise.all([
        draining,
        destroying.then(
          () => ({ status: 'fulfilled' as const }),
          (reason) => ({ status: 'rejected' as const, reason }),
        ),
      ]);
      const errors: unknown[] = [];
      for (const item of drainResults) {
        if (item.status === 'rejected') errors.push(item.reason);
      }
      if (destroyResult.status === 'rejected') errors.push(destroyResult.reason);
      try {
        res.sharedProxyReg?.unregister();
      } catch (error) {
        errors.push(error);
      }
      try {
        await res.network?.close();
      } catch (error) {
        errors.push(error);
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length) throw new AggregateError(errors, 'Owned browser cleanup failed.');
    });
    this.closingBrowsers.set(id, { projectId, done });
    void done.then(() => {
      if (this.closingBrowsers.get(id)?.done === done) this.closingBrowsers.delete(id);
    }, () => {});
    return done;
  }
  private closeOwnedBrowser(id: string, projectId: string, browser: Browser, interaction?: BrowserLive, network?: PublicBrowserProxy): Promise<void> {
    return this.closeSurfaceResources(id, projectId, { browser, interaction, network });
  }
  closeAll(): Promise<void> {
    return (this.closing ??= this.closeAllOwned().finally(() => { this.closing = undefined; }));
  }
  private async closeAllOwned() {
    this.embedded.close();
    const standbyDiscard = this.discardStandby();
    const creating = [...this.creating.values()];
    for (const pending of creating) pending.abort.abort();
    await Promise.allSettled([standbyDiscard, ...creating.map(pending => pending.done)]);
    const live = [...this.live.values()];
    const closing = [...this.closingBrowsers.values()].map(entry => entry.done);
    for (const surface of live) {
      this.live.delete(surface.id);
      this.terminal(surface.id, 'closed');
      closing.push(
        this.closeSurfaceResources(surface.id, surface.project_id, {
          browser: surface.browser,
          daemonRelease: surface.daemonRelease,
          interaction: surface.interaction,
          ax: surface.ax,
          observer: surface.observer,
          network: surface.network,
          sharedProxyReg: surface.isolated_profile && !surface.interaction.embedded ? surface.sharedProxyReg : undefined,
          cleanupListeners: surface.cleanupListeners,
        }),
      );
    }
    const settled = Promise.allSettled(closing);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), 6000);
      timer.unref();
    });
    const outcome = await Promise.race([settled, timeout]);
    if (timer) clearTimeout(timer);
    const pool = this.daemonPool;
    this.daemonPool = undefined;
    const proxy = this.sharedProxy;
    const pendingProxy = this.sharedProxyPromise;
    this.sharedProxy = undefined;
    this.sharedProxyPromise = undefined;
    let infraTimer: ReturnType<typeof setTimeout> | undefined;
    const infraTimeout = new Promise<void>((resolve) => {
      infraTimer = setTimeout(resolve, 4000);
      infraTimer.unref();
    });
    const infraCleanup = Promise.allSettled([
      this.edgeBridge.closeAll().catch(() => {}),
      pool?.close().catch(() => {}),
      proxy?.close().catch(() => {}),
      pendingProxy
        ? pendingProxy.then((opened) => (opened !== proxy ? opened.close().catch(() => {}) : undefined)).catch(() => {})
        : Promise.resolve(),
    ]);
    await Promise.race([infraCleanup, infraTimeout]);
    if (infraTimer) clearTimeout(infraTimer);
    if (outcome === 'timeout')
      throw new AggregateError(
        [new CrossnodeError('BROWSER_CLOSE_TIMEOUT', 'Owned browser cleanup timed out during shutdown.')],
        'Owned browser cleanup failed.',
      );
    const failures = outcome.filter(result => result.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Owned browser cleanup failed.');
  }
}
