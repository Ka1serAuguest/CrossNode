/** Shared Chromium processes for browser tabs, plus durable user profiles.
 *
 * Ephemeral tabs are separate BrowserContexts (own cookies, storage and proxy credentials) of
 * one headless browser. A persistent profile is one `launchPersistentContext` whose tabs are
 * pages of that context. Use per-page routes for leases and a deny-all context fallback
 * for the first request of a popup.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Browser, BrowserContext, BrowserType, Page } from 'playwright-core';
import { CrossnodeError, fail } from '../../contracts/src/index.ts';
import { guardUnobservedDownloads } from './browser-observer.ts';
import { publicBrowserTarget } from './browser-network.ts';
import type { BrowserNavigationMode } from './browser-network.ts';
import type {
  SharedBrowserProxy,
  SharedProxyContextPolicy,
  SharedProxyRegistration,
} from './browser-shared-proxy.ts';
import {
  diagnoseBrowserLaunchFailure,
  ensureManagedChromium,
  resolveBrowserExecutable,
  type BrowserExecutableResolution,
} from './browser-runtime-installer.ts';

type Channel = 'chrome' | 'msedge';

export interface BrowserProfileRecord {
  id: string;
  scope: 'project' | 'named';
  project_id: string | null;
  name: string;
  user_data_dir: string;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
  archived_at: string | null;
}

export class BrowserProfileStore {
  private db: DatabaseSync;
  readonly stateDir: string;

  constructor(db: DatabaseSync, stateDir: string) {
    this.db = db;
    this.stateDir = path.resolve(stateDir);
    db.exec(
      'CREATE TABLE IF NOT EXISTS browser_profiles(id TEXT PRIMARY KEY, scope TEXT NOT NULL, project_id TEXT, name TEXT NOT NULL, user_data_dir TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_used_at TEXT, archived_at TEXT)',
    );
    db.exec('CREATE INDEX IF NOT EXISTS browser_profiles_project_scope ON browser_profiles(project_id,scope)');
  }

  ensureProjectProfile(projectId: string): BrowserProfileRecord {
    if (!projectId) fail('INVALID_REQUEST', 'A project profile requires a project.');
    const existing = this.db
      .prepare("SELECT * FROM browser_profiles WHERE scope='project' AND project_id=? AND archived_at IS NULL")
      .get(projectId);
    if (existing) {
      const record = { ...existing } as unknown as BrowserProfileRecord;
      mkdirSync(record.user_data_dir, { recursive: true, mode: 0o700 });
      return record;
    }
    // The id names a directory, also on case-insensitive filesystems.
    const safe = projectId.toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 64);
    let id = 'project_' + safe;
    if (safe !== projectId) id += '_' + createHash('sha256').update(projectId).digest('hex').slice(0, 8);
    // An archived profile keeps its logins out of the replacement.
    if (this.get(id)) id += '_' + randomBytes(4).toString('hex');
    return this.insert(id, 'project', projectId, 'Project profile');
  }

  createNamedProfile(input: { name: string; projectId?: string | null }): BrowserProfileRecord {
    const name = input.name.trim();
    if (!name || name.length > 100) fail('INVALID_REQUEST', 'A browser profile name needs 1 to 100 characters.');
    return this.insert('named_' + randomBytes(8).toString('hex'), 'named', input.projectId ?? null, name);
  }

  get(id: string): BrowserProfileRecord | null {
    const row = this.db.prepare('SELECT * FROM browser_profiles WHERE id=?').get(id);
    return row ? ({ ...row } as unknown as BrowserProfileRecord) : null;
  }

  list(projectId?: string, includeArchived = false): BrowserProfileRecord[] {
    const clauses = [
      ...(projectId === undefined ? [] : ['project_id=?']),
      ...(includeArchived ? [] : ['archived_at IS NULL']),
    ];
    return this.db
      .prepare(
        'SELECT * FROM browser_profiles' +
          (clauses.length ? ' WHERE ' + clauses.join(' AND ') : '') +
          ' ORDER BY created_at,id',
      )
      .all(...(projectId === undefined ? [] : [projectId]))
      .map((row) => ({ ...row }) as unknown as BrowserProfileRecord);
  }

  touch(id: string): void {
    const now = new Date().toISOString();
    this.db.prepare('UPDATE browser_profiles SET last_used_at=?,updated_at=? WHERE id=?').run(now, now, id);
  }

  /** Hides the profile; its directory stays on disk. */
  archive(id: string): boolean {
    const now = new Date().toISOString();
    return (
      Number(
        this.db
          .prepare('UPDATE browser_profiles SET archived_at=?,updated_at=? WHERE id=? AND archived_at IS NULL')
          .run(now, now, id).changes,
      ) > 0
    );
  }

  private insert(
    id: string,
    scope: BrowserProfileRecord['scope'],
    projectId: string | null,
    name: string,
  ): BrowserProfileRecord {
    const directory = path.join(this.stateDir, 'browser-profiles', id);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const now = new Date().toISOString();
    this.db
      .prepare(
        'INSERT INTO browser_profiles(id,scope,project_id,name,user_data_dir,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
      )
      .run(id, scope, projectId, name, directory, now, now);
    return this.get(id)!;
  }
}

export interface BrowserViewportSize {
  width: number;
  height: number;
}

export interface EphemeralPageOptions {
  proxy: { server: string; username: string; password: string };
  viewport: BrowserViewportSize;
  colorScheme?: 'light' | 'dark';
  channel?: Channel;
  signal?: AbortSignal;
}

export interface EphemeralPageLease {
  daemonId: string;
  browser: Browser;
  context: BrowserContext;
  page: Page;
  release: () => Promise<void>;
}

export interface PersistentPageOptions {
  profileId: string;
  mode: BrowserNavigationMode;
  /** Required for `service` tabs. */
  serviceOrigin?: string;
  viewport: BrowserViewportSize;
  colorScheme?: 'light' | 'dark';
  channel?: Channel;
  onBlocked?: SharedProxyContextPolicy['onBlocked'];
  signal?: AbortSignal;
}

export interface PersistentPageLease {
  daemonId: string;
  profileId: string;
  browser: Browser | null;
  /** Shared by every tab of the profile; never close it directly. */
  context: BrowserContext;
  page: Page;
  /** Shared network registration of the profile: use `resolve`, `failure` and `routeSource`. */
  network: SharedProxyRegistration;
  release: () => Promise<void>;
}

export interface BrowserDaemonPoolOptions {
  profiles?: BrowserProfileStore;
  /** Required for persistent profiles. */
  proxy?: SharedBrowserProxy;
  /** Enables the managed Chromium download when no browser is installed. */
  stateDir?: string;
  resolveExecutable?: (channel?: Channel) => BrowserExecutableResolution | Promise<BrowserExecutableResolution>;
  idleTtlMs?: number;
  launchTimeoutMs?: number;
  /** Off by default: a proxy cannot separate tabs of one profile, so while both kinds are open
   * a public page could reach the project's local development origins. */
  allowMixedProfileNetwork?: boolean;
  /** Off by default: callers must attach fail-closed download governance before enabling. */
  acceptDownloads?: boolean;
  /** Test seam; defaults to playwright-core's chromium. */
  launcher?: Pick<BrowserType, 'launch' | 'launchPersistentContext'>;
}

const CHROMIUM_ARGS = ['--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'];
/** Anything outside a context with its own proxy goes to a closed port instead of the network. */
const FAIL_CLOSED_PROXY = { server: 'http://127.0.0.1:9', bypass: '<-loopback>' };

interface Daemon {
  id: string;
  browser: Browser;
  contexts: Set<BrowserContext>;
}
interface Lease {
  mode: BrowserNavigationMode;
  origin?: string;
  page?: Page;
  onBlocked?: SharedProxyContextPolicy['onBlocked'];
}
interface PersistentEntry {
  daemonId: string;
  profileId: string;
  context: BrowserContext;
  network: SharedProxyRegistration;
  /** The launch page keeps the context alive and is never handed out. */
  anchor: Page | undefined;
  interactive: boolean;
  leases: Set<Lease>;
  mode: BrowserNavigationMode;
  idleTimer?: ReturnType<typeof setTimeout>;
}

export class BrowserDaemonPool {
  private options: BrowserDaemonPoolOptions;
  private daemons = new Map<string, Promise<Daemon>>();
  private running = new Set<Daemon>();
  private persistent = new Map<string, PersistentEntry>();
  private queues = new Map<string, Promise<unknown>>();
  private closed = false;
  private closing?: Promise<void>;
  /** Cancels a managed Chromium download that would otherwise delay `close`. */
  private shutdownSignal = new AbortController();

  constructor(options: BrowserDaemonPoolOptions = {}) {
    this.options = options;
  }

  async acquireEphemeralPage(options: EphemeralPageOptions): Promise<EphemeralPageLease> {
    this.assertOpen();
    options.signal?.throwIfAborted();
    for (let attempt = 0; ; attempt++) {
      const daemon = await this.daemon(options.channel, options.signal);
      options.signal?.throwIfAborted();
      let context: BrowserContext | undefined;
      try {
        this.assertOpen();
        context = await daemon.browser.newContext({
          proxy: { ...options.proxy, bypass: '<-loopback>' },
          viewport: options.viewport,
          colorScheme: options.colorScheme,
          acceptDownloads: Boolean(this.options.acceptDownloads),
          serviceWorkers: 'block',
        });
        if (this.options.acceptDownloads) guardUnobservedDownloads(context);
        const owned = context;
        daemon.contexts.add(owned);
        owned.on('close', () => daemon.contexts.delete(owned));
        const page = await owned.newPage();
        this.assertOpen();
        let released: Promise<void> | undefined;
        const release = () =>
          (released ??= owned
            .close()
            .catch((error) => {
              if (daemon.browser.isConnected()) throw error;
            })
            .finally(() => daemon.contexts.delete(owned)));
        // The context serves only this page, so a page that closes itself must not strand it.
        page.once('close', () => void release().catch(() => {}));
        return {
          daemonId: daemon.id,
          browser: daemon.browser,
          context: owned,
          page,
          release,
        };
      } catch (error) {
        if (context) {
          daemon.contexts.delete(context);
          await context.close().catch(() => {});
        }
        // The daemon may have died between lookup and use; the next lookup respawns it.
        if (attempt || this.closed || daemon.browser.isConnected()) throw error;
      }
    }
  }

  async acquirePersistentPage(options: PersistentPageOptions): Promise<PersistentPageLease> {
    this.assertOpen();
    const { profiles, proxy } = this.options;
    if (!profiles || !proxy)
      fail('INVALID_REQUEST', 'Persistent browser profiles require a profile store and the shared browser proxy.');
    let origin: string | undefined;
    if (options.mode === 'service') {
      try {
        origin = new URL(options.serviceOrigin ?? '').origin;
      } catch {
        fail('INVALID_REQUEST', 'A development preview tab requires its service origin.');
      }
      if (!/^https?:/.test(origin)) fail('INVALID_REQUEST', 'A development preview requires an HTTP or HTTPS origin.');
    }
    return this.serial(options.profileId, async () => {
      this.assertOpen();
      const profile = profiles.get(options.profileId);
      if (!profile || profile.archived_at) fail('NOT_FOUND', 'Browser profile was not found.');
      let entry = this.persistent.get(profile.id);
      if (entry?.interactive) fail('BROWSER_PROFILE_BUSY', 'Finish interactive sign-in before opening a tab.');
      if (entry && !this.options.allowMixedProfileNetwork && entry.mode !== options.mode) {
        if (entry.leases.size)
          fail(
            'BROWSER_PROFILE_BUSY',
            'This browser profile has open ' +
              (entry.mode === 'service' ? 'development preview' : 'public web') +
              ' tabs. Close them first, or use another profile.',
          );
        // A restart guarantees nothing from the previous network scope is still running.
        await this.shutdown(entry);
        entry = undefined;
      }
      entry ??= await this.launchProfile(profile.id, profile.user_data_dir, proxy, options);
      const current = entry;
      clearTimeout(current.idleTimer);
      current.mode = options.mode;
      const lease: Lease = { mode: options.mode, origin, onBlocked: options.onBlocked };
      current.leases.add(lease);
      try {
        this.applyPolicy(current);
        const page = await current.context.newPage();
        lease.page = page;
        await page.setViewportSize(options.viewport);
        if (options.colorScheme) await page.emulateMedia({ colorScheme: options.colorScheme });
        this.assertOpen();
        profiles.touch(profile.id);
        let released: Promise<void> | undefined;
        const release = () =>
          (released ??= this.serial(profile.id, () => this.releaseLease(current, lease)));
        page.once('close', () => void release().catch(() => {}));
        return {
          daemonId: current.daemonId,
          profileId: profile.id,
          browser: current.context.browser(),
          context: current.context,
          page,
          network: current.network,
          release,
        };
      } catch (error) {
        await this.releaseLease(current, lease);
        throw error;
      }
    });
  }

  /** Only the Owner sees this context. It is never leased to a streamed tab or an Agent.
   * Hold the profile queue through launch, never while waiting for the human. */
  async openInteractiveLogin(profileId: string, url: string, channel?: Channel, signal?: AbortSignal) {
    const target = publicBrowserTarget(url);
    const { profiles, proxy } = this.options;
    if (!profiles || !proxy) fail('INVALID_REQUEST', 'Interactive sign-in requires a persistent profile.');
    return this.serial(profileId, async () => {
      this.assertOpen();
      signal?.throwIfAborted();
      const profile = profiles.get(profileId);
      if (!profile || profile.archived_at) fail('NOT_FOUND', 'Browser profile was not found.');
      const previous = this.persistent.get(profileId);
      if (previous?.interactive || previous?.leases.size)
        fail('BROWSER_PROFILE_BUSY', 'The profile still has active browser pages.');
      if (previous) await this.shutdown(previous);
      const entry = await this.launchProfile(profileId, profile.user_data_dir, proxy, {
        mode: 'public_web', channel, signal, viewport: null,
      });
      try {
        this.assertOpen();
        signal?.throwIfAborted();
        const closed = new Promise<void>(resolve => entry.context.once('close', () => resolve()));
        entry.network.updatePolicy({ mode: 'public_web', allowPublicWeb: true });
        await entry.network.resolve(target.hostname);
        signal?.throwIfAborted();
        await entry.anchor!.goto(target.href, { waitUntil: 'commit', timeout: 15_000 });
        profiles.touch(profileId);
        return { closed };
      } catch (error) {
        await this.shutdown(entry);
        throw error;
      }
    });
  }

  /** Closes a profile's browser now, for example before archiving it. */
  closeProfile(profileId: string): Promise<void> {
    return this.serial(profileId, async () => {
      const entry = this.persistent.get(profileId);
      if (entry) await this.shutdown(entry);
    });
  }

  stats(): {
    ephemeralRunning: boolean;
    ephemeralContexts: number;
    persistentProfiles: number;
    totalActivePages: number;
  } {
    const ephemeralContexts = [...this.running].reduce((total, daemon) => total + daemon.contexts.size, 0);
    const persistentPages = [...this.persistent.values()].reduce(
      (total, entry) => total + [...entry.leases].filter((lease) => lease.page).length,
      0,
    );
    return {
      ephemeralRunning: [...this.running].some((daemon) => daemon.browser.isConnected()),
      ephemeralContexts,
      persistentProfiles: this.persistent.size,
      totalActivePages: ephemeralContexts + persistentPages,
    };
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.shutdownSignal.abort(new CrossnodeError('BROWSER_CLOSED', 'The browser daemon is closed.'));
    return (this.closing = (async () => {
      const results = await Promise.allSettled([
        // Queued behind any launch in progress, so that launch cannot outlive the pool.
        ...[...new Set([...this.queues.keys(), ...this.persistent.keys()])].map((id) => this.closeProfile(id)),
        ...[...this.daemons.values()].map(async (pending) => {
          const daemon = await pending.catch(() => undefined);
          if (daemon) await daemon.browser.close();
        }),
      ]);
      this.daemons.clear();
      this.running.clear();
      const failed = results.find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
    })());
  }

  private assertOpen() {
    if (this.closed) fail('BROWSER_CLOSED', 'The browser daemon is closed.');
  }

  private serial<T>(key: string, task: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(key) ?? Promise.resolve()).then(task, task);
    const settled = run.then(
      () => {},
      () => {},
    );
    this.queues.set(key, settled);
    void settled.then(() => {
      if (this.queues.get(key) === settled) this.queues.delete(key);
    });
    return run;
  }

  private async launcher() {
    return this.options.launcher ?? (await import('playwright-core')).chromium;
  }

  private get effectiveStateDir(): string | undefined {
    return this.options.stateDir ?? this.options.profiles?.stateDir;
  }

  private async executable(channel?: Channel, visible = false): Promise<BrowserExecutableResolution> {
    if (this.options.resolveExecutable) return this.options.resolveExecutable(channel);
    const stateDir = this.effectiveStateDir;
    return stateDir
      ? ensureManagedChromium({
          stateDir,
          preferredChannel: channel,
          visible,
          signal: this.shutdownSignal.signal,
        })
      : resolveBrowserExecutable({ preferredChannel: channel, visible });
  }

  private launchOptions(resolution: BrowserExecutableResolution) {
    return {
      ...(resolution.executablePath
        ? { executablePath: resolution.executablePath }
        : { channel: resolution.channel }),
      headless: true,
      timeout: this.options.launchTimeoutMs ?? 15_000,
      ignoreDefaultArgs: ['--hide-scrollbars'],
      args: [...CHROMIUM_ARGS],
    };
  }

  private launchError(error: unknown): unknown {
    const diagnosis = diagnoseBrowserLaunchFailure(error);
    if (diagnosis.category === 'unknown') return error;
    const wrapped = new CrossnodeError(
      diagnosis.category === 'missing_browser' ? 'BROWSER_NOT_INSTALLED' : 'BROWSER_LAUNCH_FAILED',
      diagnosis.summary + ' ' + diagnosis.remediation.join(' '),
    );
    wrapped.cause = error;
    return wrapped;
  }

  /** One browser per distinct executable; concurrent callers share the launch. */
  private async daemon(channel?: Channel, signal?: AbortSignal): Promise<Daemon> {
    signal?.throwIfAborted();
    const resolution = await this.executable(channel);
    this.assertOpen();
    signal?.throwIfAborted();
    const key = resolution.executablePath ?? 'channel:' + resolution.channel;
    const existing = this.daemons.get(key);
    if (existing) {
      const daemon = await existing;
      if (daemon.browser.isConnected()) return daemon;
      this.running.delete(daemon);
      if (this.daemons.get(key) === existing) this.daemons.delete(key);
      return this.daemon(channel, signal);
    }
    const launched = (async (): Promise<Daemon> => {
      let browser: Browser;
      try {
        const launcher = await this.launcher();
        this.assertOpen();
        signal?.throwIfAborted();
        browser = await launcher.launch({
          ...this.launchOptions(resolution),
          proxy: FAIL_CLOSED_PROXY,
        });
      } catch (error) {
        throw this.launchError(error);
      }
      const daemon: Daemon = { id: 'daemon_' + randomBytes(8).toString('hex'), browser, contexts: new Set() };
      this.running.add(daemon);
      browser.on('disconnected', () => {
        this.running.delete(daemon);
        daemon.contexts.clear();
        if (this.daemons.get(key) === launched) this.daemons.delete(key);
      });
      return daemon;
    })();
    this.daemons.set(key, launched);
    launched.catch(() => {
      if (this.daemons.get(key) === launched) this.daemons.delete(key);
    });
    return launched;
  }

  private async launchProfile(
    profileId: string,
    directory: string,
    proxy: SharedBrowserProxy,
    options: Pick<PersistentPageOptions, 'mode' | 'channel' | 'signal'> & { viewport: BrowserViewportSize | null },
  ): Promise<PersistentEntry> {
    const interactive = options.viewport === null;
    const initial = await this.executable(options.channel, interactive);
    this.assertOpen();
    options.signal?.throwIfAborted();
    // Some system browsers (e.g. policy-managed Edge/Chrome) ignore --proxy-server for
    // persistent contexts. Require an authenticated denial from our own proxy before allowing
    // any user navigation; if a system browser ignores it, fall back to managed Chromium.
    let verified = false;
    const network = proxy.registerContext({
      mode: 'public_web', allowPublicWeb: false,
      onBlocked: ({ target }) => { if (target === network.settings.server) verified = true; },
    });
    let context: BrowserContext | undefined;
    try {
      const launcher = await this.launcher();
      const launchAndVerify = async (resolution: BrowserExecutableResolution) => {
        this.assertOpen();
        options.signal?.throwIfAborted();
        verified = false;
        const candidate = await launcher.launchPersistentContext(directory, {
          ...this.launchOptions(resolution),
          headless: !interactive,
          proxy: network.settings,
          viewport: options.viewport,
          acceptDownloads: !interactive && Boolean(this.options.acceptDownloads),
          serviceWorkers: 'block',
        });
        context = candidate;
        if (!interactive && this.options.acceptDownloads) guardUnobservedDownloads(candidate);
        const anchor = candidate.pages()[0] ?? await candidate.newPage();
        await anchor.goto(network.settings.server, { timeout: 5000 }).catch(() => {});
        return verified;
      };
      let ok = await launchAndVerify(initial);
      const fallbackStateDir = this.effectiveStateDir;
      if (
        !ok &&
        (initial.source === 'system' || initial.source === 'playwright_channel') &&
        fallbackStateDir &&
        !this.options.resolveExecutable &&
        process.env.CROSSNODE_BROWSER_AUTO_DOWNLOAD !== '0'
      ) {
        await context?.close().catch(() => {});
        context = undefined;
        const managed = await ensureManagedChromium({
          stateDir: fallbackStateDir,
          preferredChannel: options.channel,
          signal: this.shutdownSignal.signal,
          skipSystemBrowsers: true,
          visible: interactive,
        });
        if (managed.executablePath && managed.executablePath !== initial.executablePath) {
          ok = await launchAndVerify(managed);
        }
      }
      if (!ok || !context) {
        fail('BROWSER_NETWORK_UNAVAILABLE',
          'The browser did not apply the required profile proxy. Use a compatible Chromium runtime.');
      }
    } catch (error) {
      await context?.close().catch(() => {});
      network.unregister();
      throw this.launchError(error);
    }
    const verifiedContext = context;
    const entry: PersistentEntry = {
      daemonId: 'profile_daemon_' + randomBytes(8).toString('hex'),
      profileId,
      context: verifiedContext,
      network,
      anchor: verifiedContext.pages()[0],
      interactive,
      leases: new Set(),
      mode: options.mode,
    };
    this.persistent.set(profileId, entry);
    verifiedContext.on('close', () => {
      clearTimeout(entry.idleTimer);
      entry.leases.clear();
      entry.network.unregister();
      if (this.persistent.get(profileId) === entry) this.persistent.delete(profileId);
    });
    return entry;
  }

  /** The network scope is the union of the tabs that are open right now. */
  private applyPolicy(entry: PersistentEntry) {
    const leases = [...entry.leases];
    const allowPublicWeb = leases.some((lease) => lease.mode === 'public_web');
    const serviceOrigins = new Set(leases.flatMap((lease) => (lease.origin ? [lease.origin] : [])));
    entry.network.updatePolicy({
      mode: serviceOrigins.size && !allowPublicWeb ? 'service' : 'public_web',
      serviceOrigins,
      allowPublicWeb,
      onBlocked: (info) => {
        for (const lease of entry.leases) lease.onBlocked?.(info);
      },
    });
  }

  private async releaseLease(entry: PersistentEntry, lease: Lease) {
    if (!entry.leases.has(lease)) return;
    if (lease.page && !lease.page.isClosed()) await lease.page.close().catch(() => {});
    entry.leases.delete(lease);
    if (this.persistent.get(entry.profileId) !== entry) return;
    this.applyPolicy(entry);
    if (entry.leases.size) return;
    // Popups must not keep running once no tab owns the profile.
    await Promise.all(
      entry.context
        .pages()
        .filter((page) => page !== entry.anchor)
        .map((page) => page.close().catch(() => {})),
    );
    clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      void this.serial(entry.profileId, async () => {
        if (this.persistent.get(entry.profileId) === entry && !entry.leases.size) await this.shutdown(entry);
      }).catch(() => {});
    }, this.options.idleTtlMs ?? 10 * 60 * 1000);
    entry.idleTimer.unref();
  }

  /** Graceful close flushes cookies and storage to the profile directory. */
  private async shutdown(entry: PersistentEntry) {
    clearTimeout(entry.idleTimer);
    if (this.persistent.get(entry.profileId) === entry) this.persistent.delete(entry.profileId);
    entry.leases.clear();
    try {
      await entry.context.close();
    } finally {
      entry.network.unregister();
    }
  }
}
