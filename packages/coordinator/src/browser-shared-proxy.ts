/** One authenticated loopback proxy for every browser context of a Coordinator.
 *
 * Each registered context is routed to private, never-listening `PublicBrowserProxy` engines,
 * so DNS pinning, the SSRF policy, upstream HTTP/SOCKS routing and service-origin matching
 * are the same code the per-tab proxy runs. This file only owns authentication, tenant
 * policy selection, socket limits and revocation.
 */
import http from 'node:http';
import { createServer, type Socket } from 'node:net';
import { lookup } from 'node:dns/promises';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { fail } from '../../contracts/src/index.ts';
import {
  PublicBrowserProxy,
  discoverBrowserUpstream,
  publicBrowserTarget,
  serviceBrowserTarget,
  type BrowserNavigationMode,
  type BrowserResolver,
  type BrowserUpstream,
} from './browser-network.ts';

export interface SharedProxyContextPolicy {
  mode: BrowserNavigationMode;
  /** Exact development origin of a `service` context. */
  serviceOrigin?: string;
  /** Additional exact origins, for one context that serves several service tabs. */
  serviceOrigins?: Iterable<string>;
  /** Defaults to `mode === 'public_web'`. A proxy cannot tell tabs of one context apart:
   * allowing public web together with service origins lets public pages reach those origins. */
  allowPublicWeb?: boolean;
  onBlocked?: (info: { target: string; reason: string }) => void;
}

export interface SharedProxyRegistration {
  token: string;
  /** `bypass` keeps Chromium from sending loopback traffic around the proxy. */
  settings: { server: string; username: string; password: string; bypass: string };
  readonly policy: SharedProxyContextPolicy;
  readonly routeSource: BrowserUpstream['source'];
  /** Pre-navigation DNS and policy check, equivalent to `PublicBrowserProxy.resolve`. */
  resolve(hostname: string): Promise<Array<{ address: string; family: number }>>;
  failure(): { code: string; message: string } | null;
  /** Replaces the policy and drops connections it no longer permits. */
  updatePolicy(policy: SharedProxyContextPolicy): void;
  allowServiceOrigin(origin: string): void;
  unregister: () => void;
}

export interface SharedBrowserProxyOptions {
  resolver?: BrowserResolver;
  /** Fixed upstream route. By default the system route is discovered per context. */
  upstream?: BrowserUpstream;
  /** Test-only transport injection, after the address policy has been applied. */
  dial?: (address: string, port: number, signal: AbortSignal) => Promise<Socket>;
  maxSockets?: number;
  maxSocketsPerContext?: number;
}

const PUBLIC = 'public_web';
const DNS_TTL_MS = 30_000;
const DNS_CACHE_LIMIT = 512;

type Failure = { code: string; message: string };
/** The two `PublicBrowserProxy` members used to run a request through an engine that never listens. */
type EngineInternals = { server: http.Server; failed(error: unknown): void };
interface Engine {
  proxy: PublicBrowserProxy;
  server: http.Server;
  authorization: string;
}
interface Policy {
  mode: BrowserNavigationMode;
  serviceOrigin?: string;
  origins: Set<string>;
  allowPublicWeb: boolean;
  onBlocked?: SharedProxyContextPolicy['onBlocked'];
}
interface ContextEntry {
  password: Buffer;
  policy: Policy;
  engines: Map<string, Promise<Engine>>;
  /** Client sockets of this context with the destination of their latest request. */
  sockets: Map<Socket, string | null>;
  routeSource: BrowserUpstream['source'];
  lastFailure: Failure | null;
  closed: boolean;
}
interface Destination {
  key: string;
  target: URL;
}

function exactOrigin(value: string): string {
  let origin: string;
  try {
    origin = new URL(value).origin;
  } catch {
    fail('INVALID_REQUEST', 'Invalid development service URL.');
  }
  serviceBrowserTarget(value, origin);
  return origin;
}

function normalizePolicy(policy: SharedProxyContextPolicy): Policy {
  if (policy.mode !== 'service' && policy.mode !== 'public_web')
    fail('INVALID_REQUEST', 'Unknown browser navigation mode.');
  const origins = new Set<string>();
  const serviceOrigin =
    policy.mode === 'service' && policy.serviceOrigin
      ? exactOrigin(policy.serviceOrigin)
      : undefined;
  if (serviceOrigin) origins.add(serviceOrigin);
  for (const origin of policy.serviceOrigins ?? []) origins.add(exactOrigin(origin));
  const allowPublicWeb = policy.allowPublicWeb ?? policy.mode === 'public_web';
  if (policy.mode === 'service' && !origins.size && policy.allowPublicWeb === undefined && !policy.serviceOrigins)
    fail('INVALID_REQUEST', 'A development preview context requires its service origin.');
  return { mode: policy.mode, serviceOrigin, origins, allowPublicWeb, onBlocked: policy.onBlocked };
}

/** Chooses the engine that may carry `value`, or throws the policy rejection. */
function destination(policy: Policy, value: string, kind: 'http' | 'upgrade' | 'connect'): Destination {
  if (kind === 'connect' && (!value || /[/?#@\\]/.test(value)))
    fail('SCOPE_DENIED', 'Invalid browser tunnel authority.');
  const websocket = kind === 'upgrade';
  let rejection: unknown;
  for (const origin of policy.origins) {
    // Chromium also tunnels plain ws:// through CONNECT, so a tunnel takes the service scheme.
    const url = kind === 'connect' ? new URL(origin).protocol + '//' + value : value;
    try {
      return { key: origin, target: serviceBrowserTarget(url, origin, websocket) };
    } catch (error) {
      rejection = error;
    }
  }
  if (policy.allowPublicWeb) {
    const url = kind === 'connect' ? 'https://' + value : value;
    return { key: PUBLIC, target: publicBrowserTarget(url, undefined, websocket) };
  }
  if (rejection) throw rejection;
  fail('SCOPE_DENIED', 'This browser context has no permitted network destination.');
}

function describeTarget(value: string, kind: 'http' | 'upgrade' | 'connect'): string {
  if (kind === 'connect') return value.slice(0, 300);
  try {
    const url = new URL(value);
    return url.protocol + '//' + url.host;
  } catch {
    return 'invalid';
  }
}

const isPolicyRejection = (error: unknown) =>
  ['SCOPE_DENIED', 'INVALID_REQUEST', 'BROWSER_PROXY_DNS_UNSUPPORTED'].includes(
    (error as { code?: string })?.code ?? '',
  );

export class SharedBrowserProxy {
  private server: http.Server;
  private contexts = new Map<string, ContextEntry>();
  private sockets = new Set<Socket>();
  private nativeProbes = new Map<ContextEntry, { url: string; seen: boolean }>();
  private nativeSockets = new WeakMap<Socket, ContextEntry>();
  private nativeListeners = new Map<string, ReturnType<typeof createServer>>();
  private owners = new WeakMap<Socket, ContextEntry>();
  private dns = new Map<string, { until: number; addresses: Array<{ address: string; family: number }> }>();
  private options: SharedBrowserProxyOptions;
  private port = 0;
  private closed = false;
  private closing?: Promise<void>;

  private constructor(options: SharedBrowserProxyOptions) {
    this.options = options;
    this.server = http.createServer({ maxHeaderSize: 16384 }, (req, res) => {
      void this.dispatch('http', req, req.socket, (engine) => engine.server.emit('request', req, res), (status) => {
        if (res.destroyed) return;
        if (!res.headersSent)
          res.writeHead(status, {
            Connection: 'close',
            ...(status === 407 ? { 'Proxy-Authenticate': 'Basic realm="Crossnode browser"' } : {}),
          });
        res.end();
      });
    });
    for (const [event, kind] of [['connect', 'connect'], ['upgrade', 'upgrade']] as const)
      this.server.on(event, (req: http.IncomingMessage, client: Socket, head: Buffer) => {
        void this.dispatch(kind, req, client, (engine) => engine.server.emit(event, req, client, head), (status) => {
          if (client.destroyed) return;
          client.end(
            'HTTP/1.1 ' + status + ' ' + http.STATUS_CODES[status] + '\r\n' +
              (status === 407 ? 'Proxy-Authenticate: Basic realm="Crossnode browser"\r\n' : '') +
              'Content-Length: 0\r\nConnection: close\r\n\r\n',
          );
        });
      });
    this.server.on('connection', (socket) => {
      if (this.closed || this.sockets.size >= (this.options.maxSockets ?? 256)) {
        socket.destroy();
        return;
      }
      this.sockets.add(socket);
      socket.on('error', () => {});
      socket.setTimeout(120_000, () => socket.destroy());
      socket.once('close', () => {
        this.sockets.delete(socket);
        this.owners.get(socket)?.sockets.delete(socket);
      });
    });
    this.server.on('clientError', (_error, socket) => socket.destroy());
  }

  static async open(options: SharedBrowserProxyOptions = {}): Promise<SharedBrowserProxy> {
    const proxy = new SharedBrowserProxy(options);
    await new Promise<void>((resolve, reject) => {
      proxy.server.once('error', reject);
      proxy.server.listen(0, '127.0.0.1', () => {
        proxy.server.off('error', reject);
        resolve();
      });
    });
    proxy.port = (proxy.server.address() as { port: number }).port;
    proxy.server.unref();
    return proxy;
  }

  // WebView2 cannot pass per-context proxy credentials through --proxy-server.
  // Bind the accepted socket to a public-only tenant before HTTP parsing. This
  // listener cannot select a service tenant, even with a Proxy-Authorization header.
  async registerNative() {
    const network = this.registerContext({ mode: 'public_web' });
    const entry = this.contexts.get(network.token)!;
    const probe = { url: 'http://' + randomBytes(16).toString('hex') + '.invalid/', seen: false };
    this.nativeProbes.set(entry, probe);
    const listener = createServer(socket => {
      if (entry.closed) return socket.destroy();
      this.nativeSockets.set(socket, entry);
      this.server.emit('connection', socket);
    });
    this.nativeListeners.set(network.token, listener);
    try {
      await new Promise<void>((resolve, reject) => {
        listener.once('error', reject);
        listener.listen(0, '127.0.0.1', () => resolve());
      });
      listener.unref();
      const address = listener.address();
      if (!address || typeof address === 'string' || entry.closed)
        fail('BROWSER_CLOSED', 'Native proxy unavailable.');
      return { network, proxy_url: 'http://127.0.0.1:' + address.port, probe };
    } catch (error) {
      network.unregister();
      throw error;
    }
  }

  registerContext(policy: SharedProxyContextPolicy): SharedProxyRegistration {
    if (this.closed) fail('BROWSER_CLOSED', 'The shared browser network is closed.');
    const token = 'ctx_' + randomBytes(8).toString('hex');
    const password = randomBytes(24).toString('hex');
    const entry: ContextEntry = {
      password: Buffer.from(password),
      policy: normalizePolicy(policy),
      engines: new Map(),
      sockets: new Map(),
      routeSource: 'direct',
      lastFailure: null,
      closed: false,
    };
    this.contexts.set(token, entry);
    const active = () => {
      if (entry.closed) fail('BROWSER_CLOSED', 'The browser network context is closed.');
    };
    return {
      token,
      settings: {
        server: 'http://127.0.0.1:' + this.port,
        username: token,
        password,
        bypass: '<-loopback>',
      },
      get policy(): SharedProxyContextPolicy {
        const { mode, serviceOrigin, origins, allowPublicWeb, onBlocked } = entry.policy;
        return { mode, serviceOrigin, serviceOrigins: new Set(origins), allowPublicWeb, onBlocked };
      },
      get routeSource() {
        return entry.routeSource;
      },
      resolve: async (hostname) => {
        active();
        const name = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
        const bare = (origin: string) =>
          new URL(origin).hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
        const service = [...entry.policy.origins].find((origin) => bare(origin) === name);
        if (!service && !entry.policy.allowPublicWeb)
          fail('SCOPE_DENIED', 'Development preview DNS is bound to its selected host.');
        const engine = await this.engine(entry, service ?? PUBLIC);
        return engine.proxy.resolve(hostname);
      },
      failure: () => entry.lastFailure,
      updatePolicy: (next) => {
        active();
        const wasClosed = !entry.policy.allowPublicWeb && !entry.policy.origins.size;
        entry.policy = normalizePolicy(next);
        // The initial proxy check is expected to be denied before the first lease.
        if (wasClosed) entry.lastFailure = null;
        this.revoke(entry);
      },
      allowServiceOrigin: (origin) => {
        active();
        entry.policy.origins.add(exactOrigin(origin));
      },
      unregister: () => this.unregister(token),
    };
  }

  stats(): { port: number; activeContexts: number; activeSockets: number } {
    return { port: this.port, activeContexts: this.contexts.size, activeSockets: this.sockets.size };
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    for (const token of [...this.contexts.keys()]) this.unregister(token);
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.dns.clear();
    return (this.closing = new Promise((resolve) => {
      this.server.close(() => resolve());
    }));
  }

  private unregister(token: string) {
    const entry = this.contexts.get(token);
    if (!entry) return;
    this.nativeProbes.delete(entry);
    this.nativeListeners.get(token)?.close();
    this.nativeListeners.delete(token);
    this.contexts.delete(token);
    entry.closed = true;
    for (const socket of entry.sockets.keys()) socket.destroy();
    entry.sockets.clear();
    for (const engine of entry.engines.values()) this.dispose(engine);
    entry.engines.clear();
  }

  private dispose(engine: Promise<Engine>) {
    void engine.then(({ proxy }) => proxy.close()).catch(() => {});
  }

  /** An established tunnel is never re-checked per request, so narrowing must cut it. */
  private revoke(entry: ContextEntry) {
    for (const [socket, url] of entry.sockets) {
      if (url === null) continue;
      try {
        // The upgrade form accepts both the HTTP and the WebSocket spelling of an origin.
        destination(entry.policy, url, 'upgrade');
      } catch {
        socket.destroy();
        entry.sockets.delete(socket);
      }
    }
    for (const [key, engine] of entry.engines)
      if (key === PUBLIC ? !entry.policy.allowPublicWeb : !entry.policy.origins.has(key)) {
        entry.engines.delete(key);
        this.dispose(engine);
      }
  }

  private resolver: BrowserResolver = async (hostname) => {
    const cached = this.dns.get(hostname);
    if (cached && cached.until > Date.now()) return cached.addresses;
    const addresses = await (this.options.resolver
      ? this.options.resolver(hostname)
      : lookup(hostname, { all: true, verbatim: true }));
    this.dns.delete(hostname);
    if (this.dns.size >= DNS_CACHE_LIMIT) this.dns.delete(this.dns.keys().next().value!);
    this.dns.set(hostname, { until: Date.now() + DNS_TTL_MS, addresses });
    return addresses;
  };

  private engine(entry: ContextEntry, key: string): Promise<Engine> {
    const existing = entry.engines.get(key);
    if (existing) return existing;
    const created = (async (): Promise<Engine> => {
      const upstream: BrowserUpstream =
        key === PUBLIC
          ? (this.options.upstream ?? (await discoverBrowserUpstream()))
          : { source: 'direct', forTarget: () => null };
      const proxy = new PublicBrowserProxy(
        upstream,
        { resolver: this.resolver, dial: this.options.dial },
        key === PUBLIC ? undefined : key,
      );
      const internals = proxy as unknown as EngineInternals;
      const record = internals.failed.bind(proxy);
      internals.failed = (error) => {
        record(error);
        entry.lastFailure = proxy.failure();
      };
      if (key === PUBLIC) entry.routeSource = proxy.routeSource;
      const { username, password } = proxy.settings();
      return {
        proxy,
        server: internals.server,
        authorization: 'Basic ' + Buffer.from(username + ':' + password).toString('base64'),
      };
    })();
    entry.engines.set(key, created);
    created.catch(() => {
      if (entry.engines.get(key) === created) entry.engines.delete(key);
    });
    return created;
  }

  private authenticate(header: string | undefined): ContextEntry | undefined {
    const encoded = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(header ?? '')?.[1];
    if (!encoded) return;
    const decoded = Buffer.from(encoded, 'base64').toString();
    const separator = decoded.indexOf(':');
    if (separator < 0) return;
    const entry = this.contexts.get(decoded.slice(0, separator));
    const password = Buffer.from(decoded.slice(separator + 1));
    if (!entry || password.length !== entry.password.length || !timingSafeEqual(password, entry.password))
      return;
    return entry;
  }

  private async dispatch(
    kind: 'http' | 'upgrade' | 'connect',
    req: http.IncomingMessage,
    client: Socket,
    forward: (engine: Engine) => void,
    reject: (status: number) => void,
  ) {
    const entry = this.nativeSockets.get(client) ?? this.authenticate(req.headers['proxy-authorization']);
    if (!entry || entry.closed) return reject(407);
    const owner = this.owners.get(client);
    // A connection belongs to one tenant for its whole life.
    if (owner && owner !== entry) return void client.destroy();
    if (!owner) {
      if (entry.sockets.size >= (this.options.maxSocketsPerContext ?? 64)) return reject(503);
      this.owners.set(client, entry);
      entry.sockets.set(client, null);
    }
    const value = req.url ?? '';
    const probe = this.nativeProbes.get(entry);
    if (kind === 'http' && probe && value === probe.url) {
      probe.seen = true;
      return reject(204);
    }
    const blocked = (error: unknown) => {
      if (!isPolicyRejection(error)) return;
      try {
        entry.policy.onBlocked?.({
          target: describeTarget(value, kind),
          reason: (error as Error).message,
        });
      } catch {
        // Observers must not change the network decision.
      }
    };
    try {
      let selected: Destination;
      try {
        selected = destination(entry.policy, value, kind);
        if (kind === 'http' && selected.target.protocol !== 'http:')
          fail('SCOPE_DENIED', 'HTTPS requires an authenticated CONNECT tunnel.');
      } catch (error) {
        entry.lastFailure = {
          code: 'SCOPE_DENIED',
          message: entry.policy.allowPublicWeb
            ? 'A public browser request targeted a local, private or reserved address.'
            : 'A development preview request was outside its selected service origin.',
        };
        blocked(error);
        return reject(502);
      }
      // Recorded before any await so that a concurrent policy change can cut this socket.
      entry.sockets.set(client, selected.target.href);
      const engine = await this.engine(entry, selected.key);
      // Only reports DNS-level rejections; the engine below enforces them again itself.
      await engine.proxy.resolve(selected.target.hostname, selected.target).catch(blocked);
      if (entry.closed || client.destroyed || destination(entry.policy, value, kind).key !== selected.key)
        return void client.destroy();
      // The tenant credential ends here; the engine strips this header before forwarding.
      req.headers['proxy-authorization'] = engine.authorization;
      forward(engine);
    } catch (error) {
      const code = (error as { code?: string }).code;
      entry.lastFailure = {
        code: code?.startsWith('BROWSER_') ? code : 'BROWSER_NETWORK_UNAVAILABLE',
        message: code?.startsWith('BROWSER_')
          ? (error as Error).message
          : 'The browser could not reach its destination through the current network route.',
      };
      reject(502);
    }
  }
}
