/** Shared proxy, managed runtime, profile store and daemon pool.
 * Tests named "real Chromium" launch a browser process; all others run in one Node process:
 *   node --test-skip-pattern="real Chromium" tests/browser-daemon-infra.test.ts
 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { crc32, deflateRawSync } from 'node:zlib';
import { SharedBrowserProxy, type SharedProxyRegistration } from '../packages/coordinator/src/browser-shared-proxy.ts';
import {
  MANAGED_CHROMIUM_REVISION,
  diagnoseBrowserLaunchFailure,
  ensureManagedChromium,
  resolveBrowserExecutable,
  resolvePlatformKey,
} from '../packages/coordinator/src/browser-runtime-installer.ts';
import { procedures } from '../packages/coordinator/src/contracts.ts';
import { dispatchManagementProcedure } from '../packages/coordinator/src/backend-dispatch.ts';
import { dispatchProjectProcedure } from '../packages/coordinator/src/backend-dispatch-project.ts';
import { Browsers } from '../packages/coordinator/src/browsers.ts';
import { Artifacts } from '../packages/coordinator/src/artifacts.ts';
import type { Host } from '../packages/p0-host/src/host.ts';
import { BrowserDaemonPool, BrowserProfileStore } from '../packages/coordinator/src/browser-daemon.ts';
import type { BrowserUpstream } from '../packages/coordinator/src/browser-network.ts';

const direct: BrowserUpstream = { source: 'direct', forTarget: () => null };
const viewport = { width: 640, height: 480 };

const cleanups = new WeakMap<TestContext, Array<() => unknown>>();
/** Last registered, first run: browsers and databases must release a directory before it is removed. */
function defer(t: TestContext, cleanup: () => unknown) {
  let stack = cleanups.get(t);
  if (!stack) {
    const created: Array<() => unknown> = (stack = []);
    cleanups.set(t, created);
    t.after(async () => {
      for (const run of created.reverse()) await run();
    });
  }
  stack.push(cleanup);
}

async function temporary(t: TestContext) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'crossnode-daemon-'));
  defer(t, () => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return directory;
}

async function site(t: TestContext, handler?: http.RequestListener) {
  const seen: http.IncomingMessage[] = [];
  const server = http.createServer((req, res) => {
    seen.push(req);
    if (handler) return handler(req, res);
    res.writeHead(200, { 'content-type': 'text/html', connection: 'close' });
    res.end('<h1>site ' + req.url + '</h1>');
  });
  const sockets = new Set<net.Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  defer(t, () => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  const port = (server.address() as net.AddressInfo).port;
  return { server, seen, port, origin: 'http://127.0.0.1:' + port };
}

async function sharedProxy(t: TestContext, options: Parameters<typeof SharedBrowserProxy.open>[0] = {}) {
  const proxy = await SharedBrowserProxy.open({ upstream: direct, ...options });
  defer(t, () => proxy.close());
  return proxy;
}

const basic = (username: string, password: string) =>
  'Basic ' + Buffer.from(username + ':' + password).toString('base64');
const authorizationOf = (registration: SharedProxyRegistration) =>
  basic(registration.settings.username, registration.settings.password);

function get(proxy: SharedBrowserProxy, url: string, authorization?: string) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port: proxy.stats().port,
        path: url,
        agent: false,
        headers: { host: new URL(url).host, ...(authorization ? { 'proxy-authorization': authorization } : {}) },
      },
      (response) => {
        let body = '';
        response.on('data', (chunk) => (body += chunk));
        response.on('end', () => resolve({ status: response.statusCode!, body }));
      },
    );
    request.on('error', reject);
    request.end();
  });
}

/** Sends a raw request head and resolves with the first response head. */
async function raw(t: TestContext, proxy: SharedBrowserProxy, head: string[]) {
  const socket = net.connect(proxy.stats().port, '127.0.0.1');
  socket.on('error', () => {});
  defer(t, () => socket.destroy());
  await once(socket, 'connect');
  socket.write(head.join('\r\n') + '\r\n\r\n');
  const [chunk] = await once(socket, 'data');
  return { socket, status: Number(String(chunk).split(' ')[1]) };
}
const tunnel = (t: TestContext, proxy: SharedBrowserProxy, authority: string, authorization: string) =>
  raw(t, proxy, ['CONNECT ' + authority + ' HTTP/1.1', 'Host: ' + authority, 'Proxy-Authorization: ' + authorization]);

test('shared proxy isolates a public context from a service context on one port', async (t) => {
  const local = await site(t);
  const other = await site(t);
  const proxy = await sharedProxy(t);
  const blocked: string[] = [];
  const web = proxy.registerContext({ mode: 'public_web', onBlocked: (info) => blocked.push(info.target) });
  const service = proxy.registerContext({ mode: 'service', serviceOrigin: local.origin });
  assert.notEqual(web.token, service.token);
  assert.match(web.token, /^ctx_[0-9a-f]{16}$/);
  assert.equal(web.settings.server, service.settings.server);
  assert.equal(web.settings.bypass, '<-loopback>');

  const [denied, allowed] = await Promise.all([
    get(proxy, local.origin + '/a', authorizationOf(web)),
    get(proxy, local.origin + '/b', authorizationOf(service)),
  ]);
  assert.equal(denied.status, 502);
  assert.equal(allowed.status, 200);
  assert.match(allowed.body, /site \/b/);
  assert.deepEqual(local.seen.map((req) => req.url), ['/b']);
  assert.equal(local.seen[0].headers['proxy-authorization'], undefined, 'tenant credentials stay at the proxy');
  assert.equal(web.failure()?.code, 'SCOPE_DENIED');
  assert.deepEqual(blocked, [local.origin]);
  assert.equal(service.failure(), null);

  assert.equal((await get(proxy, other.origin + '/', authorizationOf(service))).status, 502);
  assert.equal(other.seen.length, 0);
  assert.equal(service.failure()?.code, 'SCOPE_DENIED');
  assert.equal((await tunnel(t, proxy, '127.0.0.1:' + other.port, authorizationOf(service))).status, 502);
  assert.equal((await tunnel(t, proxy, '127.0.0.1:' + local.port, authorizationOf(service))).status, 200);
  assert.equal((await tunnel(t, proxy, '127.0.0.1:' + local.port, authorizationOf(web))).status, 502);
  assert.equal(proxy.stats().activeContexts, 2);
});

test('shared proxy answers 407 without valid credentials', async (t) => {
  const local = await site(t);
  const proxy = await sharedProxy(t);
  const first = proxy.registerContext({ mode: 'service', serviceOrigin: local.origin });
  const second = proxy.registerContext({ mode: 'service', serviceOrigin: local.origin });
  for (const authorization of [
    undefined,
    basic(first.token, 'wrong'),
    basic(first.token, second.settings.password),
    basic('ctx_0000000000000000', first.settings.password),
    'Bearer token',
  ]) {
    assert.equal((await get(proxy, local.origin + '/', authorization)).status, 407);
    assert.equal((await tunnel(t, proxy, '127.0.0.1:' + local.port, authorization ?? '')).status, 407);
  }
  first.unregister();
  assert.equal((await get(proxy, local.origin + '/', authorizationOf(first))).status, 407);
  assert.equal((await get(proxy, local.origin + '/', authorizationOf(second))).status, 200);
  assert.equal(local.seen.length, 1);
});

test('public contexts dial only the pinned public address', async (t) => {
  const local = await site(t);
  const dialled: string[] = [];
  const answers: Record<string, string> = {
    'site.example': '93.184.216.34',
    'private.example': '10.0.0.5',
    'fake.example': '198.18.0.7',
  };
  let lookups = 0;
  const proxy = await sharedProxy(t, {
    resolver: async (host) => {
      lookups++;
      return [{ address: answers[host], family: 4 }];
    },
    dial: async (address, port) => {
      dialled.push(address + ':' + port);
      const socket = net.connect(local.port, '127.0.0.1');
      await once(socket, 'connect');
      return socket;
    },
  });
  const first = proxy.registerContext({ mode: 'public_web' });
  const second = proxy.registerContext({ mode: 'public_web' });
  assert.equal((await get(proxy, 'http://site.example/one', authorizationOf(first))).status, 200);
  assert.equal((await get(proxy, 'http://site.example/two', authorizationOf(second))).status, 200);
  assert.deepEqual(dialled, ['93.184.216.34:80', '93.184.216.34:80']);
  assert.equal(lookups, 1, 'contexts share the DNS cache');
  assert.equal(first.routeSource, 'direct');

  assert.equal((await get(proxy, 'http://private.example/', authorizationOf(first))).status, 502);
  assert.equal(first.failure()?.code, 'SCOPE_DENIED');
  assert.equal((await get(proxy, 'http://fake.example/', authorizationOf(first))).status, 502);
  assert.equal(first.failure()?.code, 'BROWSER_PROXY_DNS_UNSUPPORTED');
  await assert.rejects(first.resolve('private.example'), { code: 'SCOPE_DENIED' });
  await assert.rejects(first.resolve('localhost'), { code: 'SCOPE_DENIED' });
  for (const url of ['http://localhost/', 'http://[::1]/', 'http://169.254.169.254/', 'http://192.168.1.1/'])
    assert.equal((await get(proxy, url, authorizationOf(first))).status, 502, url);
  assert.equal(dialled.length, 2);
});

test('narrowing a context policy cuts tunnels that are no longer permitted', async (t) => {
  const local = await site(t);
  const proxy = await sharedProxy(t);
  const context = proxy.registerContext({ mode: 'public_web', allowPublicWeb: false });
  const authority = '127.0.0.1:' + local.port;
  assert.equal((await tunnel(t, proxy, authority, authorizationOf(context))).status, 502);
  context.allowServiceOrigin(local.origin);
  const open = await tunnel(t, proxy, authority, authorizationOf(context));
  assert.equal(open.status, 200);
  const cut = once(open.socket, 'close');
  context.updatePolicy({ mode: 'public_web' });
  await cut;
  assert.deepEqual([...context.policy.serviceOrigins!], []);
  assert.equal((await tunnel(t, proxy, authority, authorizationOf(context))).status, 502);
  assert.throws(() => proxy.registerContext({ mode: 'service' }), { code: 'INVALID_REQUEST' });
  assert.throws(() => context.allowServiceOrigin('file:///etc/passwd'), { code: 'SCOPE_DENIED' });
});

test('shared proxy forwards WebSocket upgrades to the service only', async (t) => {
  const local = await site(t);
  local.server.on('upgrade', (_req, socket) => {
    socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  });
  const proxy = await sharedProxy(t);
  const context = proxy.registerContext({ mode: 'service', serviceOrigin: local.origin });
  const response = await raw(t, proxy, [
    'GET ' + local.origin + '/socket HTTP/1.1',
    'Host: 127.0.0.1:' + local.port,
    'Connection: Upgrade',
    'Upgrade: websocket',
    'Proxy-Authorization: ' + authorizationOf(context),
  ]);
  assert.equal(response.status, 101);
});

test('shared proxy bounds sockets per context and releases everything on close', async (t) => {
  const local = await site(t);
  const proxy = await sharedProxy(t, { maxSocketsPerContext: 1 });
  const first = proxy.registerContext({ mode: 'service', serviceOrigin: local.origin });
  const second = proxy.registerContext({ mode: 'service', serviceOrigin: local.origin });
  const authority = '127.0.0.1:' + local.port;
  const open = await tunnel(t, proxy, authority, authorizationOf(first));
  assert.equal(open.status, 200);
  assert.equal((await tunnel(t, proxy, authority, authorizationOf(first))).status, 503);
  assert.equal((await tunnel(t, proxy, authority, authorizationOf(second))).status, 200);
  const closed = once(open.socket, 'close');
  await proxy.close();
  await closed;
  assert.deepEqual([proxy.stats().activeContexts, proxy.stats().activeSockets], [0, 0]);
  assert.throws(() => proxy.registerContext({ mode: 'public_web' }), { code: 'BROWSER_CLOSED' });
});

test('platform keys cover the published Chrome for Testing builds', () => {
  assert.equal(resolvePlatformKey('win32', 'x64'), 'win64');
  assert.equal(resolvePlatformKey('darwin', 'arm64'), 'mac-arm64');
  assert.equal(resolvePlatformKey('darwin', 'x64'), 'mac-x64');
  assert.equal(resolvePlatformKey('linux', 'x64'), 'linux64');
  assert.equal(resolvePlatformKey('linux', 'arm64'), 'linux-arm64');
  assert.equal(resolvePlatformKey('win32', 'arm64'), null);
  assert.equal(resolvePlatformKey('freebsd', 'x64'), null);
  for (const [key, build] of Object.entries(MANAGED_CHROMIUM_REVISION.platforms)) {
    assert.match(build.sha256, /^[0-9a-f]{64}$/, key);
    assert.ok(build.url.includes('/' + MANAGED_CHROMIUM_REVISION.revision + '/' + key + '/'), key);
  }
});

test('executable resolution prefers env, managed cache, bundled, then system', () => {
  const stateDir = path.resolve('state');
  const managed = path.join(
    stateDir, 'runtime', 'chromium', MANAGED_CHROMIUM_REVISION.revision, 'mac-arm64',
    MANAGED_CHROMIUM_REVISION.platforms['mac-arm64'].executable,
  );
  const system = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const present = new Set(['/custom/chrome', managed, '/bundle/shell', system]);
  const resolve = () =>
    resolveBrowserExecutable({
      stateDir, platform: 'darwin', arch: 'arm64', preferredChannel: 'chrome',
      env: { CROSSNODE_BROWSER_EXECUTABLE: '/custom/chrome', HOME: '/home/u' },
      bundledMacosPath: '/bundle/shell', exists: (file) => present.has(file),
    });
  for (const [source, file] of [
    ['env', '/custom/chrome'], ['managed_cache', managed], ['bundled', '/bundle/shell'], ['system', system],
  ] as const) {
    assert.deepEqual(resolve(), { executablePath: file, source, platformKey: 'mac-arm64' });
    present.delete(file);
  }
  assert.deepEqual(resolve(), { channel: 'chrome', source: 'playwright_channel', platformKey: 'mac-arm64' });

  const windows = resolveBrowserExecutable({
    platform: 'win32', arch: 'x64', env: { PROGRAMFILES: 'C:\\PF', LOCALAPPDATA: 'C:\\Local' },
    exists: (file) => file.startsWith('C:\\Local'),
  });
  assert.equal(windows.executablePath, 'C:\\Local\\Microsoft\\Edge\\Application\\msedge.exe');
  const none = { env: {}, exists: () => false, arch: 'x64' };
  assert.equal(resolveBrowserExecutable({ ...none, platform: 'win32' }).channel, 'msedge');
  assert.equal(resolveBrowserExecutable({ ...none, platform: 'linux' }).source, 'playwright_channel');
  assert.throws(
    () => resolveBrowserExecutable({ ...none, platform: 'linux', env: { CROSSNODE_BROWSER_AUTO_DOWNLOAD: '0' } }),
    { code: 'BROWSER_NOT_INSTALLED' },
  );
});

function zip(entries: Array<{ name: string; data: string; deflate?: boolean; mode?: number }>) {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const { name, data, deflate, mode = 0o100644 } of entries) {
    const content = Buffer.from(data);
    const stored = deflate ? deflateRawSync(content) : content;
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(deflate ? 8 : 0, 4);
    common.writeUInt32LE(crc32(content), 10);
    common.writeUInt32LE(stored.length, 14);
    common.writeUInt32LE(content.length, 18);
    common.writeUInt16LE(Buffer.byteLength(name), 22);
    const local = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), common, Buffer.from(name), stored]);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE((3 << 8) | 20, 4);
    common.copy(header, 6, 0, 26);
    header.writeUInt32LE((mode << 16) >>> 0, 38);
    header.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([header, Buffer.from(name)]));
    locals.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
const integrityOf = (bytes: Buffer) => ({ size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });

test('managed Chromium honours opt-out, downloads once and reuses the cache', async (t) => {
  const stateDir = await temporary(t);
  const base = {
    stateDir, platform: 'linux' as const, arch: 'x64',
    // Ignore browsers installed on the machine running the test.
    exists: (file: string) => file.startsWith(stateDir) && existsSync(file),
  };
  let fetches = 0;
  const archive = zip([
    { name: 'chrome-headless-shell-linux64/chrome-headless-shell', data: 'binary'.repeat(2000), deflate: true, mode: 0o100755 },
    { name: 'chrome-headless-shell-linux64/resources/data.pak', data: 'pak' },
    { name: 'chrome-headless-shell-linux64/empty', data: '' },
  ]);
  const fetchImpl = (async (url: string) => {
    fetches++;
    assert.equal(url, MANAGED_CHROMIUM_REVISION.platforms.linux64.url);
    return new Response(new Uint8Array(archive));
  }) as unknown as typeof fetch;

  await assert.rejects(
    ensureManagedChromium({ ...base, env: { CROSSNODE_BROWSER_AUTO_DOWNLOAD: '0' }, fetchImpl }),
    { code: 'BROWSER_NOT_INSTALLED' },
  );
  const windows = await ensureManagedChromium({
    ...base, platform: 'win32', env: { CROSSNODE_BROWSER_AUTO_DOWNLOAD: '0' }, fetchImpl,
  });
  assert.equal(windows.source, 'playwright_channel');
  assert.equal(fetches, 0);

  const options = { ...base, env: {}, fetchImpl, integrity: integrityOf(archive) };
  const [first, second] = await Promise.all([ensureManagedChromium(options), ensureManagedChromium(options)]);
  assert.equal(fetches, 1);
  assert.equal(first.source, 'managed_cache');
  assert.deepEqual(first, second);
  assert.equal(await readFile(first.executablePath!, 'utf8'), 'binary'.repeat(2000));
  assert.equal(await readFile(path.join(path.dirname(first.executablePath!), 'resources', 'data.pak'), 'utf8'), 'pak');
  assert.deepEqual(await ensureManagedChromium(options), first);
  assert.equal(fetches, 1);
  assert.deepEqual(await readdir(path.join(stateDir, 'runtime', 'chromium', MANAGED_CHROMIUM_REVISION.revision)), ['linux64']);
});

test('managed Chromium rejects bad archives without leaving a cache', async (t) => {
  const cases = {
    checksum: { bytes: zip([{ name: 'chrome-headless-shell-linux64/chrome-headless-shell', data: 'x' }]), pinned: true },
    traversal: { bytes: zip([{ name: '../escape', data: 'x' }]) },
    symlink: { bytes: zip([{ name: 'link', data: '/etc', mode: 0o120777 }]) },
    layout: { bytes: zip([{ name: 'other', data: 'x' }]) },
    empty: { bytes: Buffer.alloc(0) },
  };
  for (const [name, item] of Object.entries(cases)) {
    const stateDir = await temporary(t);
    await assert.rejects(
      ensureManagedChromium({
        stateDir, platform: 'linux', arch: 'x64', env: {}, exists: () => false,
        fetchImpl: (async () => new Response(new Uint8Array(item.bytes))) as unknown as typeof fetch,
        // Without the override the production pin applies.
        ...('pinned' in item ? {} : { integrity: integrityOf(item.bytes) }),
      }),
      { code: 'BROWSER_DOWNLOAD_FAILED' },
      name,
    );
    assert.deepEqual(
      await readdir(path.join(stateDir, 'runtime', 'chromium', MANAGED_CHROMIUM_REVISION.revision)),
      [],
      name,
    );
  }
});

test('a cancelled caller stops waiting for the managed download', async (t) => {
  const stateDir = await temporary(t);
  const abort = new AbortController();
  let cancelled = false;
  const pending = ensureManagedChromium({
    stateDir, platform: 'linux', arch: 'x64', env: {}, exists: () => false, signal: abort.signal,
    fetchImpl: ((_url: string, init: RequestInit) =>
      new Promise((_, reject) => {
        init.signal!.addEventListener('abort', () => {
          cancelled = true;
          reject(init.signal!.reason);
        });
      })) as unknown as typeof fetch,
  });
  setTimeout(() => abort.abort(new Error('stop')), 50);
  await assert.rejects(pending, /stop/);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(cancelled, true);
});

test('launch failures are diagnosed with remediation', () => {
  const cases: Array<[string, string, RegExp]> = [
    ['linux_apparmor_sandbox', '<launching> /opt/shell/chrome --headless\nFATAL: No usable sandbox! If you are running on Ubuntu 23.10+', /apparmor_parser[\s\S]*|userns/],
    ['linux_root_sandbox', 'Running as root without --no-sandbox is not supported.', /unprivileged user/],
    ['linux_missing_libs', 'chrome: error while loading shared libraries: libnss3.so: cannot open shared object file', /apt-get install -y libnss3/],
    ['linux_missing_libs', 'chrome: error while loading shared libraries: libgbm.so.1: cannot open', /libgbm1/],
    ['linux_missing_libs', 'chrome: error while loading shared libraries: libasound.so.2: cannot open', /libasound2t64/],
    ['linux_missing_libs', 'chrome: error while loading shared libraries: libatk-1.0.so.0: cannot open', /libatk1\.0-0/],
    ['linux_missing_fonts', 'Fontconfig error: Cannot load default config file', /fonts-liberation/],
    ['missing_browser', "browserType.launch: Executable doesn't exist at /root/.cache/ms-playwright", /CROSSNODE_BROWSER_EXECUTABLE/],
    ['unknown', 'browserType.launch: Timeout 15000ms exceeded', /originalError/],
  ];
  for (const [category, message, remedy] of cases) {
    const diagnosis = diagnoseBrowserLaunchFailure(new Error(message), 'linux');
    assert.equal(diagnosis.category, category, message);
    assert.match(diagnosis.remediation.join('\n'), remedy);
    assert.equal(diagnosis.originalError, message);
  }
  assert.match(
    diagnoseBrowserLaunchFailure(new Error(cases[0][1]), 'linux').remediation[0],
    /profile crossnode-chromium \/opt\/shell\/chrome flags=\(unconfined\)[\s\S]*userns/,
  );
  assert.equal(
    diagnoseBrowserLaunchFailure({ code: 'BROWSER_NOT_INSTALLED' }, 'darwin').category,
    'missing_browser',
  );
});

function profileStore(t: TestContext, stateDir: string) {
  const db = new DatabaseSync(path.join(stateDir, 'state.sqlite'));
  defer(t, () => db.close());
  return new BrowserProfileStore(db, stateDir);
}

test('profile store keeps one project profile and separates look-alike projects', async (t) => {
  const stateDir = await temporary(t);
  const db = new DatabaseSync(':memory:');
  defer(t, () => db.close());
  const store = new BrowserProfileStore(db, stateDir);
  const first = store.ensureProjectProfile('project-1');
  assert.equal(first.id, 'project_project-1');
  assert.equal(first.user_data_dir, path.join(stateDir, 'browser-profiles', first.id));
  assert.ok(existsSync(first.user_data_dir));
  assert.deepEqual(store.ensureProjectProfile('project-1'), first);
  const ids = ['a.b', 'a_b', 'A_B', '../x'].map((project) => store.ensureProjectProfile(project).id);
  assert.equal(new Set(ids.map((id) => id.toLowerCase())).size, 4);
  for (const id of ids) assert.match(id, /^project_[a-z0-9_-]+$/);

  const named = store.createNamedProfile({ name: '  Work login ', projectId: 'project-1' });
  assert.deepEqual([named.scope, named.name, named.project_id], ['named', 'Work login', 'project-1']);
  assert.equal(store.createNamedProfile({ name: 'Global' }).project_id, null);
  assert.throws(() => store.createNamedProfile({ name: ' ' }), { code: 'INVALID_REQUEST' });
  store.touch(named.id);
  assert.ok(store.get(named.id)!.last_used_at);
  assert.equal(store.list('project-1').length, 2);
  assert.equal(store.archive(first.id), true);
  assert.equal(store.archive(first.id), false);
  assert.equal(store.list('project-1').length, 1);
  assert.equal(store.list('project-1', true).length, 2);
  assert.notEqual(store.ensureProjectProfile('project-1').id, first.id, 'archived logins are not revived');
  assert.equal(store.get('missing'), null);
});

class FakePage extends EventEmitter {
  closed = false;
  context: FakeContext;
  constructor(context: FakeContext) {
    super();
    this.context = context;
  }
  isClosed() { return this.closed; }
  url = '';
  async goto(url: string) {
    this.url = url;
    const { server, username, password } = this.context.options.proxy;
    if (url !== server) return;
    // Exercise the real authenticated deny-all probe before any user navigation.
    await new Promise<void>((resolve, reject) => {
      const request = http.get(server, {
        path: url, headers: { 'proxy-authorization': basic(username, password) },
      }, response => {
        response.resume();
        response.once('end', resolve);
      });
      request.on('error', reject);
    });
  }
  async setViewportSize() {}
  async emulateMedia() {}
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.context.open.delete(this);
    this.emit('close');
  }
}
class FakeContext extends EventEmitter {
  closed = false;
  open = new Set<FakePage>();
  options: any;
  constructor(options: any) {
    super();
    this.options = options;
  }
  async newPage() {
    const page = new FakePage(this);
    this.open.add(page);
    return page;
  }
  pages() { return [...this.open]; }
  browser() { return null; }
  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const page of this.pages()) await page.close();
    this.emit('close');
  }
}
class FakeBrowser extends EventEmitter {
  connected = true;
  contexts: FakeContext[] = [];
  isConnected() { return this.connected; }
  async newContext(options: any) {
    const context = new FakeContext(options);
    this.contexts.push(context);
    return context;
  }
  async close() {
    if (!this.connected) return;
    this.connected = false;
    for (const context of this.contexts) await context.close();
    this.emit('disconnected');
  }
}
function fakeLauncher() {
  const browsers: Array<FakeBrowser & { options?: any }> = [];
  const profiles: Array<{ directory: string; context: FakeContext }> = [];
  return {
    browsers,
    profiles,
    failures: 0,
    async launch(options: any) {
      await new Promise((resolve) => setImmediate(resolve));
      if (this.failures) {
        this.failures--;
        throw new Error("Executable doesn't exist");
      }
      const browser = Object.assign(new FakeBrowser(), { options });
      browsers.push(browser);
      return browser;
    },
    async launchPersistentContext(directory: string, options: any) {
      const context = new FakeContext(options);
      await context.newPage();
      profiles.push({ directory, context });
      return context;
    },
  };
}
const resolveExecutable = () => ({ executablePath: '/fake/chrome', source: 'env' as const, platformKey: 'linux64' });
const fakeProxy = { server: 'http://127.0.0.1:1', username: 'u', password: 'p' };

test('ephemeral pool coalesces launches, isolates contexts and respawns', async (t) => {
  const launcher = fakeLauncher();
  const pool = new BrowserDaemonPool({ launcher: launcher as any, resolveExecutable });
  defer(t, () => pool.close());
  launcher.failures = 1;
  await assert.rejects(pool.acquireEphemeralPage({ proxy: fakeProxy, viewport }), { code: 'BROWSER_NOT_INSTALLED' });

  const leases = await Promise.all(
    Array.from({ length: 4 }, () => pool.acquireEphemeralPage({ proxy: fakeProxy, viewport, colorScheme: 'dark' })),
  );
  assert.equal(launcher.browsers.length, 1);
  assert.equal(new Set(leases.map((lease) => lease.daemonId)).size, 1);
  assert.equal(new Set(leases.map((lease) => lease.context)).size, 4);
  const [browser] = launcher.browsers;
  assert.equal(browser.options.proxy.server, 'http://127.0.0.1:9', 'unproxied traffic fails closed');
  assert.deepEqual(browser.options.args, ['--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp']);
  assert.deepEqual(browser.contexts[0].options.proxy, { ...fakeProxy, bypass: '<-loopback>' });
  assert.equal(browser.contexts[0].options.acceptDownloads, false);
  assert.equal(browser.contexts[0].options.serviceWorkers, 'block');
  assert.deepEqual(pool.stats(), { ephemeralRunning: true, ephemeralContexts: 4, persistentProfiles: 0, totalActivePages: 4 });

  await leases[0].release();
  await leases[0].release();
  assert.equal(browser.connected, true, 'release closes only its context');
  assert.equal(pool.stats().ephemeralContexts, 3);

  await browser.close();
  assert.deepEqual([pool.stats().ephemeralRunning, pool.stats().ephemeralContexts], [false, 0]);
  const respawned = await pool.acquireEphemeralPage({ proxy: fakeProxy, viewport });
  assert.notEqual(respawned.daemonId, leases[0].daemonId);
  assert.equal(launcher.browsers.length, 2);

  await pool.close();
  assert.equal(launcher.browsers[1].connected, false);
  await assert.rejects(pool.acquireEphemeralPage({ proxy: fakeProxy, viewport }), { code: 'BROWSER_CLOSED' });
});

test('closing the pool during a launch leaves no browser behind', async () => {
  const launcher = fakeLauncher();
  const pool = new BrowserDaemonPool({ launcher: launcher as any, resolveExecutable });
  const pending = pool.acquireEphemeralPage({ proxy: fakeProxy, viewport });
  pending.catch(() => {});
  await Promise.resolve();
  await Promise.resolve();
  await pool.close();
  await assert.rejects(pending, { code: 'BROWSER_CLOSED' });
  assert.ok(launcher.browsers.every((browser) => !browser.connected));
});

test('persistent profiles share one context, scope the network and sleep when idle', async (t) => {
  const stateDir = await temporary(t);
  const profiles = profileStore(t, stateDir);
  const proxy = await sharedProxy(t);
  const launcher = fakeLauncher();
  const pool = new BrowserDaemonPool({ profiles, proxy, launcher: launcher as any, resolveExecutable, idleTtlMs: 60 });
  defer(t, () => pool.close());
  const profile = profiles.ensureProjectProfile('p1');
  const service = (port: number) =>
    pool.acquirePersistentPage({ profileId: profile.id, mode: 'service', serviceOrigin: 'http://localhost:' + port, viewport });
  const web = () => pool.acquirePersistentPage({ profileId: profile.id, mode: 'public_web', viewport });

  const [first, second] = await Promise.all([service(3000), service(4000)]);
  assert.equal(launcher.profiles.length, 1);
  assert.equal(launcher.profiles[0].directory, profile.user_data_dir);
  assert.equal(first.context, second.context);
  assert.notEqual(first.page, second.page);
  assert.equal(proxy.stats().activeContexts, 1);
  assert.deepEqual([...first.network.policy.serviceOrigins!].sort(), ['http://localhost:3000', 'http://localhost:4000']);
  assert.equal(first.network.policy.allowPublicWeb, false);
  assert.ok(profiles.get(profile.id)!.last_used_at);
  await assert.rejects(web(), { code: 'BROWSER_PROFILE_BUSY' });

  await second.release();
  assert.deepEqual([...first.network.policy.serviceOrigins!], ['http://localhost:3000']);
  // A popup left behind by a tab is closed once no tab owns the profile; the launch page stays.
  const popup = await launcher.profiles[0].context.newPage();
  await (first.page as unknown as FakePage).close();
  await first.release();
  assert.equal(popup.closed, true);
  assert.equal(launcher.profiles[0].context.pages().length, 1);
  assert.equal(pool.stats().totalActivePages, 0);

  // Switching network scope restarts the browser on the same directory.
  const open = await web();
  assert.equal(launcher.profiles.length, 2);
  assert.equal(launcher.profiles[0].context.closed, true);
  assert.deepEqual([open.network.policy.allowPublicWeb, open.network.policy.serviceOrigins!], [true, new Set()]);
  await open.release();

  // Re-acquiring before the idle deadline cancels the sleep.
  const again = await web();
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(launcher.profiles[1].context.closed, false);
  await again.release();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(launcher.profiles[1].context.closed, true);
  assert.equal(pool.stats().persistentProfiles, 0);
  assert.equal(proxy.stats().activeContexts, 0);

  const last = await web();
  await pool.close();
  assert.equal(launcher.profiles[2].context.closed, true);
  assert.equal(proxy.stats().activeContexts, 0);
  await last.release();
});

test('interactive sign-in RPC is Owner-scoped and accepts only an existing persistent public tab', async t => {
  const method = 'task_browsers.open_interactive_login';
  const params = { project_id: 'owner', id: 'tab' };
  const schema = procedures[method];
  assert.deepEqual(schema.parse(params), params);
  for (const bad of [{ id: 'tab' }, { project_id: 'owner' }, { ...params, id: '' },
    { ...params, url: 'https://site.example' }, { ...params, profile_id: 'other' }])
    assert.equal(schema.safeParse(bad).success, false);
  const db = new DatabaseSync(':memory:');
  const browsers = new Browsers(new Artifacts(db), db, await temporary(t));
  defer(t, () => db.close());
  const host = { config: { workspace: { id: 'owner' } } } as Host;
  const backend = {
    browsers, updates: { assertAvailable: () => {} }, requireOpen: (id: string) => { assert.equal(id, 'owner'); return host; },
    dispatchProject: () => dispatchProjectProcedure(backend as never, method, params),
  };
  const invoke = () => dispatchManagementProcedure(backend as never, method, params);
  await assert.rejects(invoke(), { code: 'NOT_FOUND' });
  const tab = { project_id: 'other', navigation_mode: 'public_web', profile_id: 'persistent' };
  browsers.live.set(params.id, tab as never);
  await assert.rejects(invoke(), { code: 'NOT_FOUND' });
  tab.project_id = 'owner';
  tab.navigation_mode = 'service';
  await assert.rejects(invoke(), { code: 'INVALID_REQUEST' });
  tab.navigation_mode = 'public_web';
  tab.profile_id = '';
  await assert.rejects(invoke(), { code: 'INVALID_REQUEST' });
  tab.profile_id = browsers.profiles.ensureProjectProfile('other').id;
  await assert.rejects(invoke(), { code: 'SCOPE_DENIED' });
});

test('interactive sign-in exclusively owns the persistent directory until window or pool close', async t => {
  const stateDir = await temporary(t);
  const profiles = profileStore(t, stateDir);
  const proxy = await sharedProxy(t, { resolver: async () => [{ address: '93.184.216.34', family: 4 }] });
  const launcher = fakeLauncher();
  const pool = new BrowserDaemonPool({ profiles, proxy, launcher: launcher as any, resolveExecutable });
  defer(t, () => pool.close());
  const profile = profiles.ensureProjectProfile('project');
  const tab = () => pool.acquirePersistentPage({ profileId: profile.id, mode: 'public_web', viewport });
  const url = 'https://site.example/login';
  const first = await tab();
  await assert.rejects(pool.openInteractiveLogin(profile.id, 'http://localhost/'), { code: 'SCOPE_DENIED' });
  await assert.rejects(pool.openInteractiveLogin(profile.id, url), { code: 'BROWSER_PROFILE_BUSY' });
  await first.release();
  const window = await pool.openInteractiveLogin(profile.id, url);
  const [headless, visible] = launcher.profiles;
  assert.ok(headless.context.closed);
  assert.equal(visible.directory, profile.user_data_dir);
  assert.equal(visible.context.options.headless, false);
  assert.equal(visible.context.options.viewport, null);
  assert.equal(visible.context.options.acceptDownloads, false);
  assert.equal(visible.context.options.proxy.server, headless.context.options.proxy.server);
  assert.equal(visible.context.pages()[0].url, url);
  assert.equal(proxy.stats().activeContexts, 1);
  await assert.rejects(tab(), { code: 'BROWSER_PROFILE_BUSY' });
  await assert.rejects(pool.openInteractiveLogin(profile.id, url), { code: 'BROWSER_PROFILE_BUSY' });
  await visible.context.close();
  await window.closed;
  assert.equal(proxy.stats().activeContexts, 0);
  await (await tab()).release();
  assert.equal(launcher.profiles[2].context.options.headless, true);
  const another = await pool.openInteractiveLogin(profile.id, url);
  await pool.close();
  await another.closed;
  assert.equal(proxy.stats().activeContexts, 0);
});

test('mixed network profiles require an explicit opt-in', async (t) => {
  const stateDir = await temporary(t);
  const profiles = profileStore(t, stateDir);
  const proxy = await sharedProxy(t);
  const launcher = fakeLauncher();
  const pool = new BrowserDaemonPool({
    profiles, proxy, launcher: launcher as any, resolveExecutable, allowMixedProfileNetwork: true,
  });
  defer(t, () => pool.close());
  const { id } = profiles.ensureProjectProfile('p1');
  await pool.acquirePersistentPage({ profileId: id, mode: 'service', serviceOrigin: 'http://localhost:3000', viewport });
  const web = await pool.acquirePersistentPage({ profileId: id, mode: 'public_web', viewport });
  assert.equal(web.network.policy.allowPublicWeb, true);
  assert.equal(web.network.policy.serviceOrigins && [...web.network.policy.serviceOrigins].length, 1);
  assert.equal(launcher.profiles.length, 1);
  await assert.rejects(
    pool.acquirePersistentPage({ profileId: 'missing', mode: 'public_web', viewport }),
    { code: 'NOT_FOUND' },
  );
  await assert.rejects(
    pool.acquirePersistentPage({ profileId: id, mode: 'service', viewport }),
    { code: 'INVALID_REQUEST' },
  );
});

test('real Chromium: four tabs share one daemon with isolated cookies and network scope', { timeout: 90_000 }, async (t) => {
  const local = await site(t);
  const published = await site(t);
  const proxy = await sharedProxy(t, {
    resolver: async () => [{ address: '93.184.216.34', family: 4 }],
    dial: async (address, port) => {
      const socket = net.connect(address === '93.184.216.34' ? published.port : port, '127.0.0.1');
      await once(socket, 'connect');
      return socket;
    },
  });
  const pool = new BrowserDaemonPool();
  defer(t, () => pool.close());
  const services = Array.from({ length: 3 }, () => proxy.registerContext({ mode: 'service', serviceOrigin: local.origin }));
  const web = proxy.registerContext({ mode: 'public_web' });
  const registrations = [...services, web];

  const leases = await Promise.all(
    registrations.map((registration) => pool.acquireEphemeralPage({ proxy: registration.settings, viewport })),
  );
  assert.equal(new Set(leases.map((lease) => lease.daemonId)).size, 1);
  assert.equal(new Set(leases.map((lease) => lease.browser)).size, 1);
  assert.equal(pool.stats().ephemeralContexts, 4);

  for (const [index, lease] of leases.slice(0, 3).entries()) {
    await lease.page.goto(local.origin + '/tab' + index);
    assert.equal(await lease.page.textContent('h1'), 'site /tab' + index);
    await lease.page.evaluate((value) => { document.cookie = 'tab=' + value + '; path=/'; }, index);
  }
  for (const [index, lease] of leases.slice(0, 3).entries())
    assert.equal(await lease.page.evaluate(() => document.cookie), 'tab=' + index);

  const publicPage = leases[3].page;
  await publicPage.goto('http://site.example/public');
  assert.equal(await publicPage.textContent('h1'), 'site /public');
  const before = local.seen.length;
  let ssrfBlocked = false;
  try {
    const response = await publicPage.goto(local.origin + '/ssrf');
    ssrfBlocked = response?.status() === 502 || response?.status() === 403;
  } catch (error) {
    ssrfBlocked = /ERR_HTTP_RESPONSE_CODE_FAILURE|ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY/i.test(
      String(error),
    );
  }
  assert.equal(ssrfBlocked, true, 'Chromium must not bypass the proxy for loopback');
  assert.equal(local.seen.length, before);
  assert.equal(web.failure()?.code, 'SCOPE_DENIED');

  await leases[0].release();
  const started = Date.now();
  const warm = await pool.acquireEphemeralPage({ proxy: services[0].settings, viewport });
  const elapsed = Date.now() - started;
  t.diagnostic('warm ephemeral page: ' + elapsed + ' ms');
  assert.ok(elapsed < 5000);
  assert.equal(warm.daemonId, leases[1].daemonId);
  await warm.page.goto(local.origin + '/warm');
  assert.equal(await warm.page.evaluate(() => document.cookie), '', 'a new tab starts without cookies');
});

test('real Chromium: a project profile keeps cookies and localStorage across pools', { timeout: 90_000 }, async (t) => {
  const local = await site(t);
  const stateDir = await temporary(t);
  const profiles = profileStore(t, stateDir);
  const proxy = await sharedProxy(t);
  const { id } = profiles.ensureProjectProfile('persist');
  const open = async () => {
    const pool = new BrowserDaemonPool({ profiles, proxy });
    defer(t, () => pool.close());
    const lease = await pool.acquirePersistentPage({ profileId: id, mode: 'service', serviceOrigin: local.origin, viewport });
    await lease.page.goto(local.origin + '/');
    return { pool, lease };
  };
  const first = await open();
  await first.lease.page.evaluate(() => {
    document.cookie = 'session=kept; Max-Age=3600; path=/';
    localStorage.setItem('token', 'stored');
  });
  await first.pool.close();

  const second = await open();
  assert.notEqual(second.lease.daemonId, first.lease.daemonId);
  assert.equal(await second.lease.page.evaluate(() => document.cookie), 'session=kept');
  assert.equal(await second.lease.page.evaluate(() => localStorage.getItem('token')), 'stored');
  await second.lease.release();
  await second.pool.close();
});
