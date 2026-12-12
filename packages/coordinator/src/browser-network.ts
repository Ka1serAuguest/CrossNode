import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { lookup } from 'node:dns/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Socket } from 'node:net';
import { fail } from '../../contracts/src/index.ts';

export type BrowserNavigationMode = 'service' | 'public_web';

/** WebSockets use the selected service's HTTP(S) origin, including its exact host and port. */
export function serviceBrowserTarget(value: string, origin: string, websocket = false): URL {
  let target: URL;
  try { target = new URL(value); } catch { fail('INVALID_REQUEST', 'Invalid development service URL.'); }
  if (!(websocket ? ['http:', 'https:', 'ws:', 'wss:'] : ['http:', 'https:']).includes(target.protocol) ||
      target.username || target.password)
    fail('SCOPE_DENIED', 'Development previews require an HTTP or HTTPS service without embedded credentials.');
  const comparable = new URL(target.href);
  if (comparable.protocol === 'ws:') comparable.protocol = 'http:';
  if (comparable.protocol === 'wss:') comparable.protocol = 'https:';
  if (comparable.origin !== origin)
    fail('SCOPE_DENIED', 'Development preview requests are limited to the selected service origin.');
  return target;
}
export type BrowserResolver = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;
type ProxyAddress = {
  protocol: 'http:' | 'https:' | 'socks5:';
  host: string;
  port: number;
  username: string;
  password: string;
};
export interface BrowserUpstream {
  source: 'direct' | 'environment' | 'windows_static' | 'macos_static';
  forTarget(target: URL): ProxyAddress | null;
}
type ProxyOptions = {
  resolver?: BrowserResolver;
  upstream?: BrowserUpstream;
  /** Test-only transport injection, after the public-IP policy has been applied. */
  dial?: (address: string, port: number, signal: AbortSignal) => Promise<Socket>;
};

export function publicBrowserTarget(value: string, base?: string, websocket = false): URL {
  let target: URL;
  try {
    target = new URL(value, base);
  } catch {
    fail('INVALID_REQUEST', 'Enter a valid public HTTP or HTTPS address.');
  }
  const allowed = websocket ? ['http:', 'https:', 'ws:', 'wss:'] : ['http:', 'https:'];
  if (!allowed.includes(target.protocol) || target.username || target.password || !target.hostname)
    fail(
      'SCOPE_DENIED',
      'Web browsing requires an HTTP or HTTPS URL without embedded credentials.',
    );
  const hostname = target.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase();
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') || hostname.endsWith('.internal') ||
    (!net.isIP(hostname) && (!hostname.includes('.') || hostname.endsWith('.'))) ||
    (net.isIP(hostname) && !publicBrowserAddress(hostname))
  )
    fail(
      'SCOPE_DENIED',
      'Public browser pages cannot access local, private or reserved network addresses.',
    );
  return target;
}

/** Conservative global-unicast policy, including mapped IP and transition ranges. */
export function publicBrowserAddress(address: string): boolean {
  if (net.isIP(address) === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 168)) ||
      (a === 192 && b === 88 && c === 99) ||
      (a === 198 && [18, 19].includes(b)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113)
    );
  }
  if (net.isIP(address) !== 6 || address.includes('%') || address.includes('.')) return false;
  const sides = address.toLowerCase().split('::');
  const left = sides[0] ? sides[0].split(':') : [];
  const right = sides[1] ? sides[1].split(':') : [];
  const words = (
    sides.length === 2
      ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]
      : left
  ).map((s) => Number.parseInt(s, 16));
  if (words.length !== 8 || words[0] < 0x2000 || words[0] > 0x3fff) return false;
  if (words[0] === 0x2001 && (words[1] < 0x0200 || words[1] === 0x0db8)) return false;
  return words[0] !== 0x2002 && words[0] !== 0x3fff;
}

async function deadline<T>(pending: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    pending,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
      timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
}

function proxyAddress(value: string, defaultProtocol = 'http:'): ProxyAddress {
  let url: URL;
  try {
    url = new URL(value.includes('://') ? value : defaultProtocol + '//' + value);
  } catch {
    fail('BROWSER_PROXY_UNSUPPORTED', 'The configured browser proxy address is invalid.');
  }
  const protocol = ['socks:', 'socks5:', 'socks5h:'].includes(url.protocol)
    ? 'socks5:'
    : url.protocol;
  if (
    !['http:', 'https:', 'socks5:'].includes(protocol) ||
    !url.hostname ||
    url.search ||
    url.hash ||
    (url.pathname && url.pathname !== '/')
  )
    fail(
      'BROWSER_PROXY_UNSUPPORTED',
      'The configured proxy protocol is not supported by public browsing.',
    );
  return {
    protocol: protocol as ProxyAddress['protocol'],
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: Number(url.port || (protocol === 'socks5:' ? 1080 : protocol === 'https:' ? 443 : 80)),
    username: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  };
}

function noProxy(hostname: string, port: string, rules: string) {
  return rules.split(',').some((raw) => {
    const rule = raw.trim().toLowerCase();
    if (!rule) return false;
    if (rule === '*') return true;
    const parsed = rule.split(':');
    if (parsed.length === 2 && parsed[1] !== port) return false;
    const name = parsed[0].replace(/^\*?\./, '');
    return hostname === name || hostname.endsWith('.' + name);
  });
}

/** scutil's effective static proxy dictionary, with no Keychain/password lookup. */
export function macBrowserUpstream(settings: string): BrowserUpstream {
  const value = (key: string) => new RegExp('^\\s*' + key + '\\s*:\\s*(.*?)\\s*$', 'm').exec(settings)?.[1] ?? '';
  if (value('ProxyAutoConfigEnable') === '1' || value('ProxyAutoDiscoveryEnable') === '1')
    fail('BROWSER_PROXY_UNSUPPORTED', 'Automatic PAC/WPAD proxy routing is not supported yet. Configure a static HTTP or SOCKS proxy for public browsing.');
  const read = (kind: 'HTTP' | 'HTTPS' | 'SOCKS') => {
    if (value(kind + 'Enable') !== '1') return null;
    const host = value(kind + 'Proxy'), port = Number(value(kind + 'Port'));
    if (!host || /[\s/@?#]/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535)
      fail('BROWSER_PROXY_UNAVAILABLE', 'The macOS system proxy is enabled without a valid server address.');
    const address = net.isIP(host) === 6 ? '[' + host + ']' : host;
    return proxyAddress(address + ':' + port, kind === 'SOCKS' ? 'socks5:' : 'http:');
  };
  const socks = read('SOCKS'), plain = read('HTTP') ?? socks, secure = read('HTTPS') ?? socks;
  if (!plain && !secure) return {source: 'direct', forTarget: () => null};
  const exceptions = /ExceptionsList\s*:\s*<array>\s*{([^}]+)}/m.exec(settings)?.[1] ?? '';
  const bypass = [...exceptions.matchAll(/^\s*\d+\s*:\s*(\S+)\s*$/gm)].map(match => match[1]).join(',');
  return {source: 'macos_static', forTarget: target => noProxy(target.hostname, target.port ||
    (['https:', 'wss:'].includes(target.protocol) ? '443' : '80'), bypass) ? null
    : ['https:', 'wss:'].includes(target.protocol) ? secure : plain};
}

/** Reads proxy routing only. Secrets remain in memory and are not returned to RPC clients. */
export async function discoverBrowserUpstream(): Promise<BrowserUpstream> {
  const env = process.env;
  const environment = {
    http: env.HTTP_PROXY ?? env.http_proxy,
    https: env.HTTPS_PROXY ?? env.https_proxy,
    all: env.ALL_PROXY ?? env.all_proxy,
  };
  const bypass = env.NO_PROXY ?? env.no_proxy ?? '';
  if (environment.http || environment.https || environment.all) {
    const httpProxy = environment.http || environment.all;
    const httpsProxy = environment.https || environment.http || environment.all;
    const plain = httpProxy ? proxyAddress(httpProxy) : null,
      secure = httpsProxy ? proxyAddress(httpsProxy) : null;
    return {
      source: 'environment',
      forTarget: (target) =>
        noProxy(
          target.hostname,
          target.port || (['https:', 'wss:'].includes(target.protocol) ? '443' : '80'),
          bypass,
        )
          ? null
          : ['https:', 'wss:'].includes(target.protocol)
            ? secure
            : plain,
    };
  }
  if (process.platform === 'darwin') {
    let settings: string;
    try { settings = (await promisify(execFile)('/usr/sbin/scutil', ['--proxy'],
      {timeout: 5000, maxBuffer: 65536, encoding: 'utf8'})).stdout; }
    catch { fail('BROWSER_PROXY_UNAVAILABLE', 'macOS system proxy routing could not be read. Check the system proxy settings and retry.'); }
    return macBrowserUpstream(settings);
  }
  if (process.platform !== 'win32') return { source: 'direct', forTarget: () => null };
  const reg = path.join(env.SystemRoot || 'C:/Windows', 'System32', 'reg.exe');
  let stdout: string;
  try {
    ({ stdout } = await promisify(execFile)(
      reg,
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { windowsHide: true, timeout: 5000, maxBuffer: 65536 },
    ));
  } catch {
    fail(
      'BROWSER_PROXY_UNAVAILABLE',
      'Windows proxy routing could not be read. Retry after checking the system proxy settings.',
    );
  }
  return windowsBrowserUpstream(stdout);
}

export function windowsBrowserUpstream(stdout: string): BrowserUpstream {
  const value = (name: string) =>
    new RegExp('^\\s*' + name + '\\s+REG_\\w+\\s+(.+)$', 'mi').exec(stdout)?.[1].trim() ?? '';
  const enabled = /^(?:0x)?1$/i.test(value('ProxyEnable'));
  if (value('AutoConfigURL') || (!enabled && /^(?:0x)?1$/i.test(value('AutoDetect'))))
    fail(
      'BROWSER_PROXY_UNSUPPORTED',
      'Automatic PAC/WPAD proxy routing is not supported yet. Configure a static HTTP or SOCKS proxy for public browsing.',
    );
  if (!enabled) return { source: 'direct', forTarget: () => null };
  const setting = value('ProxyServer');
  if (!setting)
    fail('BROWSER_PROXY_UNAVAILABLE', 'Windows proxy is enabled without a server address.');
  const entries = new Map(
    setting.split(';').map((item) => item.split('=').map((part) => part.trim())) as [
      string,
      string,
    ][],
  );
  let plain: ProxyAddress | null, secure: ProxyAddress | null;
  if (setting.includes('=')) {
    const fallback = entries.get('socks');
    plain = entries.get('http')
      ? proxyAddress(entries.get('http')!)
      : fallback
        ? proxyAddress(fallback, 'socks5:')
        : null;
    secure = entries.get('https')
      ? proxyAddress(entries.get('https')!)
      : fallback
        ? proxyAddress(fallback, 'socks5:')
        : null;
  } else plain = secure = proxyAddress(setting);
  const rules = value('ProxyOverride').toLowerCase().split(';').map(rule => rule.trim()).filter(Boolean);
  return {
    source: 'windows_static',
    forTarget: (target) => {
      const host = target.hostname.toLowerCase().replace(/\.$/, '');
      const tls = ['https:', 'wss:'].includes(target.protocol);
      const port = target.port || (tls ? '443' : '80');
      for (const rule of rules) {
        if (rule === '<local>' && !host.includes('.')) return null;
        const pattern = rule.split('*').map(part => part.replace(/[.*+?^$()|[\]\\]/g, '\\$&')).join('.*');
        if (new RegExp('^' + pattern + '$').test(rule.includes(':') ? host + ':' + port : host)) return null;
      }
      return tls ? secure : plain;
    },
  };
}

const stripHeaders = new Set([
  'proxy-authorization',
  'proxy-connection',
  'keep-alive',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'connection',
]);
function requestHeaders(headers: http.IncomingHttpHeaders, target: URL, upgrade = false) {
  const result: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headers))
    if (value !== undefined && !stripHeaders.has(key)) result[key] = value;
  result.host = target.host;
  if (upgrade) {
    result.connection = 'Upgrade';
    result.upgrade = headers.upgrade || 'websocket';
  } else result.connection = 'close';
  return result;
}

function readBytes(socket: Socket, count: number, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const finish = (error?: Error) => {
      socket.pause();
      socket.off('data', data);
      socket.off('error', failed);
      socket.off('end', ended);
      socket.off('close', ended);
      signal.removeEventListener('abort', aborted);
      clearTimeout(timer);
      if (error) reject(error);
      else {
        if (buffer.length > count) socket.unshift(buffer.subarray(count));
        resolve(buffer.subarray(0, count));
      }
    };
    const data = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length >= count) finish();
    };
    const failed = (error: Error) => finish(error),
      ended = () => finish(new Error('Upstream proxy closed during handshake.'));
    const aborted = () => finish(new Error('Browser network was closed.'));
    const timer = setTimeout(() => finish(new Error('Upstream proxy handshake timed out.')), 10000);
    timer.unref();
    socket.on('data', data);
    socket.once('error', failed);
    socket.once('end', ended);
    socket.once('close', ended);
    signal.addEventListener('abort', aborted, { once: true });
    if (signal.aborted) aborted();
    else socket.resume();
  });
}

async function readHeader(socket: Socket, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const finish = (error?: Error, end = 0) => {
      socket.pause();
      socket.off('data', data);
      socket.off('error', failed);
      socket.off('end', ended);
      socket.off('close', ended);
      signal.removeEventListener('abort', aborted);
      clearTimeout(timer);
      if (error) reject(error);
      else {
        if (buffer.length > end) socket.unshift(buffer.subarray(end));
        resolve(buffer.subarray(0, end).toString('latin1'));
      }
    };
    const data = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf('\r\n\r\n');
      if (end >= 0 && end < 16384) finish(undefined, end + 4);
      else if (buffer.length > 16384)
        finish(new Error('Upstream proxy returned oversized headers.'));
    };
    const failed = (error: Error) => finish(error),
      ended = () => finish(new Error('Upstream proxy closed during handshake.'));
    const aborted = () => finish(new Error('Browser network was closed.'));
    const timer = setTimeout(() => finish(new Error('Upstream proxy handshake timed out.')), 10000);
    timer.unref();
    socket.on('data', data);
    socket.once('error', failed);
    socket.once('end', ended);
    socket.once('close', ended);
    signal.addEventListener('abort', aborted, { once: true });
    if (signal.aborted) aborted();
    else socket.resume();
  });
}

/** Per-browser network policy: public addresses, or one explicitly selected service origin. */
export class PublicBrowserProxy {
  readonly routeSource: BrowserUpstream['source'];
  private server: http.Server;
  private sockets = new Set<Socket>();
  private closed = false;
  private closing?: Promise<void>;
  private controller = new AbortController();
  private options: ProxyOptions;
  private upstream: BrowserUpstream;
  private authorization =
    'Basic ' + Buffer.from('crossnode:' + randomBytes(24).toString('base64url')).toString('base64');
  private endpoint = '';
  private cache = new Map<
    string,
    { until: number; addresses: Array<{ address: string; family: number }> }
  >();
  private lastFailure: { code: string; message: string } | null = null;
  private readonly serviceOrigin?: string;

  constructor(upstream: BrowserUpstream, options: ProxyOptions = {}, serviceOrigin?: string) {
    this.upstream = upstream;
    this.routeSource = upstream.source;
    this.options = options;
    this.serviceOrigin = serviceOrigin;
    this.server = http.createServer({ maxHeaderSize: 16384 }, (req, res) => {
      void this.httpRequest(req, res);
    });
    this.server.on('connect', (req, client, head) => {
      void this.connectRequest(req, client as Socket, head);
    });
    this.server.on('upgrade', (req, client, head) => {
      void this.upgradeRequest(req, client as Socket, head);
    });
    this.server.on('connection', (socket) => {
      if (this.closed || this.sockets.size >= 128) {
        socket.destroy();
        return;
      }
      this.track(socket);
    });
    this.server.on('clientError', (_error, socket) => socket.destroy());
  }

  static async open(options: ProxyOptions = {}) {
    const proxy = new PublicBrowserProxy(
      options.upstream ?? (await discoverBrowserUpstream()),
      options,
    );
    return proxy.listen();
  }

  static async openService(url: string, options: Pick<ProxyOptions, 'resolver' | 'dial'> = {}) {
    let origin: string;
    try { origin = new URL(url).origin; } catch { fail('INVALID_REQUEST', 'Invalid development service URL.'); }
    serviceBrowserTarget(url, origin);
    return new PublicBrowserProxy({ source: 'direct', forTarget: () => null }, options, origin).listen();
  }

  private async listen() {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    this.endpoint = 'http://127.0.0.1:' + String((this.server.address() as net.AddressInfo).port);
    return this;
  }

  settings() {
    return {
      server: this.endpoint,
      username: 'crossnode',
      password: Buffer.from(this.authorization.slice(6), 'base64')
        .toString()
        .slice('crossnode:'.length),
      bypass: '<-loopback>',
    };
  }
  failure() {
    return this.lastFailure;
  }
  private failed(error: unknown) {
    const candidate = error as { code?: string };
    if (candidate.code === 'BROWSER_PROXY_DNS_UNSUPPORTED')
      this.lastFailure = {
        code: candidate.code,
        message:
          'The VPN returned synthetic DNS addresses (198.18.0.0/15). Use a non-fake-IP DNS mode before public browsing; no direct-network fallback was attempted.',
      };
    else if (candidate.code === 'SCOPE_DENIED')
      this.lastFailure = {
        code: 'SCOPE_DENIED',
        message: this.serviceOrigin ? 'A development preview request was outside its selected service origin.' :
          'A public browser request resolved to a local, private or reserved address.',
      };
    else
      this.lastFailure = {
        code: 'BROWSER_NETWORK_UNAVAILABLE',
        message:
          this.serviceOrigin ? 'The development preview could not reach its selected service.' :
          'The public browser could not reach its destination through the current network route.',
      };
  }
  private track(socket: Socket) {
    if (this.sockets.has(socket)) return;
    this.sockets.add(socket);
    socket.once('close', () => this.sockets.delete(socket));
    socket.on('error', () => {});
    socket.setTimeout(120000, () => socket.destroy());
  }
  private authenticate(req: http.IncomingMessage) {
    const provided = Buffer.from(String(req.headers['proxy-authorization'] ?? ''));
    const expected = Buffer.from(this.authorization);
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  }
  private challenge(client: Socket) {
    client.end(
      'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Crossnode browser"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
    );
  }
  private checkOpen() {
    if (this.closed) fail('BROWSER_CLOSED', 'The public browser network is closed.');
  }

  async resolve(hostname: string, target?: URL) {
    this.checkOpen();
    hostname = hostname
      .replace(/^\[|\]$/g, '')
      .replace(/\.$/, '')
      .toLowerCase();
    if (this.serviceOrigin) {
      const selected = new URL(this.serviceOrigin).hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
      if (hostname !== selected) fail('SCOPE_DENIED', 'Development preview DNS is bound to its selected host.');
    } else publicBrowserTarget('https://' + (net.isIP(hostname) === 6 ? '[' + hostname + ']' : hostname));
    if (!this.serviceOrigin && !net.isIP(hostname) &&
        this.upstream.forTarget(target ?? new URL('https://' + hostname))) {
      return [{ address: hostname, family: 0 }];
    }
    const cached = this.cache.get(hostname);
    if (cached && cached.until > Date.now()) return cached.addresses;
    const addresses = net.isIP(hostname)
      ? [{ address: hostname, family: net.isIP(hostname) }]
      : await deadline(
          (this.options.resolver ?? ((host) => lookup(host, { all: true, verbatim: true })))(
            hostname,
          ),
          8000,
          'Public browser DNS timed out.',
        );
    this.checkOpen();
    if (!this.serviceOrigin && addresses.some(({ address }) => /^198\.(18|19)\./.test(address)))
      fail('BROWSER_PROXY_DNS_UNSUPPORTED', 'The VPN returned synthetic private DNS addresses.');
    if (
      !addresses.length ||
      addresses.length > 32 ||
      addresses.some(({ address }) => this.serviceOrigin
        ? !net.isIP(address) || hostname === 'localhost' && !(address === '::1' || /^127\./.test(address))
        : !publicBrowserAddress(address))
    )
      fail('SCOPE_DENIED', this.serviceOrigin ? 'The selected development host returned an invalid address.' :
        'Public browser DNS must resolve only to public addresses.');
    const sorted = [...addresses].sort((a, b) => a.family - b.family);
    if (this.cache.size >= 256) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(hostname, { until: Date.now() + 30000, addresses: sorted });
    return sorted;
  }

  private async socket(host: string, port: number, secure = false): Promise<Socket> {
    this.checkOpen();
    if (!secure && this.options.dial) return this.options.dial(host, port, this.controller.signal);
    return new Promise((resolve, reject) => {
      const socket = secure
        ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host })
        : net.connect({ host, port });
      const stop = () => {
        socket.destroy();
        finish(new Error('Browser network was closed.'));
      };
      const timer = setTimeout(() => {
        socket.destroy();
        finish(new Error('Browser network connect timed out.'));
      }, 12000);
      timer.unref();
      const finish = (error?: Error) => {
        clearTimeout(timer);
        this.controller.signal.removeEventListener('abort', stop);
        socket.off('error', onError);
        if (error) reject(error);
        else resolve(socket);
      };
      const onError = (error: Error) => finish(error);
      socket.once('error', onError);
      socket.once(secure ? 'secureConnect' : 'connect', () => finish());
      this.controller.signal.addEventListener('abort', stop, { once: true });
      this.track(socket);
      if (this.closed) stop();
    });
  }

  private async connectTarget(target: URL): Promise<Socket> {
    const addresses = await this.resolve(target.hostname, target);
    const port = Number(target.port || (['https:', 'wss:'].includes(target.protocol) ? 443 : 80));
    const upstream = this.upstream.forTarget(target);
    let lastError: unknown;
    for (const { address } of addresses.slice(0, 3)) {
      let socket: Socket | undefined;
      try {
        this.checkOpen();
        if (!upstream) socket = await this.socket(address, port);
        else {
          socket = await this.socket(upstream.host, upstream.port, upstream.protocol === 'https:');
          if (upstream.protocol === 'socks5:')
            await this.socksConnect(socket, upstream, address, port);
          else {
            const authority =
              (net.isIP(address) === 6 ? '[' + address + ']' : address) + ':' + port;
            const authentication =
              upstream.username || upstream.password
                ? 'Proxy-Authorization: Basic ' +
                  Buffer.from(upstream.username + ':' + upstream.password).toString('base64') +
                  '\r\n'
                : '';
            socket.write(
              'CONNECT ' +
                authority +
                ' HTTP/1.1\r\nHost: ' +
                authority +
                '\r\n' +
                authentication +
                'Connection: keep-alive\r\n\r\n',
            );
            const header = await readHeader(socket, this.controller.signal);
            if (!/^HTTP\/1\.[01] 200(?:\s|\r)/.test(header))
              throw new Error('Upstream proxy did not accept the destination.');
          }
        }
        this.checkOpen();
        this.track(socket);
        return socket;
      } catch (error) {
        socket?.destroy();
        lastError = error;
      }
    }
    throw lastError ?? new Error('No usable public browser destination.');
  }

  private target(value: string, websocket = false) {
    return this.serviceOrigin ? serviceBrowserTarget(value, this.serviceOrigin, websocket) :
      publicBrowserTarget(value, undefined, websocket);
  }

  private async socksConnect(socket: Socket, proxy: ProxyAddress, address: string, port: number) {
    const auth = Boolean(proxy.username || proxy.password);
    socket.write(Buffer.from(auth ? [5, 2, 0, 2] : [5, 1, 0]));
    const greeting = await readBytes(socket, 2, this.controller.signal);
    if (greeting[0] !== 5 || ![0, 2].includes(greeting[1]))
      throw new Error('Upstream SOCKS proxy rejected authentication.');
    if (greeting[1] === 2) {
      const user = Buffer.from(proxy.username),
        password = Buffer.from(proxy.password);
      if (!auth || user.length > 255 || password.length > 255)
        throw new Error('Unsupported SOCKS credentials.');
      socket.write(
        Buffer.concat([
          Buffer.from([1, user.length]),
          user,
          Buffer.from([password.length]),
          password,
        ]),
      );
      const accepted = await readBytes(socket, 2, this.controller.signal);
      if (accepted[0] !== 1 || accepted[1] !== 0)
        throw new Error('Upstream SOCKS authentication failed.');
    }
    let host: Buffer, addressType: number;
    if (!net.isIP(address)) {
      const domain = Buffer.from(address, 'ascii');
      if (domain.length > 255) fail('INVALID_REQUEST', 'Invalid proxy hostname.');
      addressType = 3;
      host = Buffer.concat([Buffer.from([domain.length]), domain]);
    } else if (net.isIP(address) === 4) {
      host = Buffer.from(address.split('.').map(Number));
      addressType = 1;
    } else {
      const [left = '', right = ''] = address.split('::');
      const start = left ? left.split(':') : [],
        end = right ? right.split(':') : [];
      const words = address.includes('::')
        ? [...start, ...Array(8 - start.length - end.length).fill('0'), ...end]
        : start;
      host = Buffer.alloc(16);
      words.forEach((word, index) => host.writeUInt16BE(Number.parseInt(word, 16), index * 2));
      addressType = 4;
    }
    socket.write(
      Buffer.concat([
        Buffer.from([5, 1, 0, addressType]),
        host,
        Buffer.from([port >> 8, port & 255]),
      ]),
    );
    const response = await readBytes(socket, 4, this.controller.signal);
    if (response[0] !== 5 || response[1] !== 0)
      throw new Error('Upstream SOCKS connection failed.');
    const length =
      response[3] === 1
        ? 4
        : response[3] === 4
          ? 16
          : response[3] === 3
            ? (await readBytes(socket, 1, this.controller.signal))[0]
            : -1;
    if (length < 0) throw new Error('Invalid SOCKS address.');
    await readBytes(socket, length + 2, this.controller.signal);
  }

  private async connectRequest(req: http.IncomingMessage, client: Socket, head: Buffer) {
    if (!this.authenticate(req)) {
      this.challenge(client);
      return;
    }
    try {
      if (!req.url || /[/?#@\\]/.test(req.url))
        fail('SCOPE_DENIED', 'Invalid browser tunnel authority.');
      // Chromium also tunnels plain ws:// through CONNECT. The service's selected
      // scheme supplies its default port; the tunnel still reaches only that exact authority.
      const scheme = this.serviceOrigin ? new URL(this.serviceOrigin).protocol : 'https:';
      const target = this.target(scheme + '//' + req.url);
      const upstream = await this.connectTarget(target);
      if (client.destroyed) {
        upstream.destroy();
        return;
      }
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      client.pipe(upstream);
      upstream.pipe(client);
      client.once('close', () => upstream.destroy());
      upstream.once('close', () => client.destroy());
    } catch (error) {
      this.failed(error);
      if (!client.destroyed)
        client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    }
  }
  private async httpRequest(req: http.IncomingMessage, res: http.ServerResponse) {
    if (!this.authenticate(req)) {
      res.writeHead(407, {
        'Proxy-Authenticate': 'Basic realm="Crossnode browser"',
        Connection: 'close',
      });
      res.end();
      return;
    }
    let upstream: Socket | undefined;
    try {
      const target = this.target(req.url ?? '');
      if (target.protocol !== 'http:')
        fail('SCOPE_DENIED', 'HTTPS requires an authenticated CONNECT tunnel.');
      upstream = await this.connectTarget(target);
      if (req.destroyed || res.destroyed) {
        upstream.destroy();
        return;
      }
      const agent = new http.Agent({ keepAlive: false });
      agent.createConnection = () => upstream!;
      const outbound = http.request(
        {
          hostname: target.hostname,
          port: target.port || 80,
          path: target.pathname + target.search,
          method: req.method,
          headers: requestHeaders(req.headers, target),
          agent,
        },
        (response) => {
          res.writeHead(response.statusCode ?? 502, response.headers);
          response.pipe(res);
          response.on('error', () => res.destroy());
        },
      );
      outbound.once('socket', (socket) => socket.resume());
      outbound.once('error', (error) => {
        this.failed(error);
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      res.once('close', () => {
        outbound.destroy();
        agent.destroy();
      });
      req.pipe(outbound);
    } catch (error) {
      upstream?.destroy();
      this.failed(error);
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  }
  private async upgradeRequest(req: http.IncomingMessage, client: Socket, head: Buffer) {
    if (!this.authenticate(req)) {
      this.challenge(client);
      return;
    }
    let upstream: Socket | undefined;
    try {
      const target = this.target(req.url ?? '', true);
      if (!['http:', 'ws:'].includes(target.protocol))
        fail('SCOPE_DENIED', 'Secure WebSockets require a CONNECT tunnel.');
      upstream = await this.connectTarget(target);
      if (client.destroyed) {
        upstream.destroy();
        return;
      }
      const headers = requestHeaders(req.headers, target, true);
      upstream.write(
        (req.method ?? 'GET') +
          ' ' +
          target.pathname +
          target.search +
          ' HTTP/1.1\r\n' +
          Object.entries(headers)
            .map(([key, value]) => key + ': ' + (Array.isArray(value) ? value.join(', ') : value))
            .join('\r\n') +
          '\r\n\r\n',
      );
      if (head.length) upstream.write(head);
      client.pipe(upstream);
      upstream.pipe(client);
      const peer = upstream;
      client.once('close', () => peer.destroy());
      upstream.once('close', () => client.destroy());
    } catch (error) {
      upstream?.destroy();
      this.failed(error);
      client.destroy();
    }
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.controller.abort();
    this.cache.clear();
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    return (this.closing = new Promise((resolve) => {
      this.server.close(() => resolve());
    }));
  }
}
