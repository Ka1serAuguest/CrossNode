import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createFixture } from '../scripts/fixture.ts';
import { Host } from '../packages/p0-host/src/host.ts';
import { Artifacts } from '../packages/coordinator/src/artifacts.ts';
import { Browsers } from '../packages/coordinator/src/browsers.ts';
import { nativeCdpPort } from '../packages/coordinator/src/browser-embedded.ts';
import { SharedBrowserProxy } from '../packages/coordinator/src/browser-shared-proxy.ts';
import {
  nativePlacement, nativeOccluded, nativeViewport, syncNativeSlot, type EmbeddedBrowser,
} from '../packages/workbench/src/lib-browser-native.ts';

test('CDP accepts only an explicit local HTTP origin', () => {
  for (const host of ['127.0.0.1', 'localhost']) assert.equal(nativeCdpPort('http://' + host + ':9222'), 9222);
  for (const value of ['https://localhost:9222', 'http://localhost', 'http://127.1:9222', 'http://localhost:0',
    'http://localhost:65536', 'http://localhost:9222/redirect', 'http://localhost:9222@example.org',
    'ws://127.0.0.1:9222', 'http://example.org:9222', 'http://localhost.example.org:9222', 'http://[::1]:9222'])
    assert.throws(() => nativeCdpPort(value), { code: 'SCOPE_DENIED' });
});

test('native slot follows fractional CSS geometry, coalesces updates and hides for overlays', () => {
  const calls: unknown[] = [];
  const sync = syncNativeSlot({
    setBounds: async (...args: unknown[]) => { calls.push(args); },
    setVisible: async (...args: unknown[]) => { calls.push(args); },
  } as EmbeddedBrowser, 'tab', () => assert.fail());
  const rect = nativePlacement({ x: 375.5, y: 45, width: 640, height: 800 }, 1000, 700);
  assert.deepEqual(rect, { x: 375.5, y: 45, width: 624.5, height: 655 });
  let menu = false;
  const doc = {
    hidden: false,
    querySelectorAll(selector: string) {
      for (const token of ['dialog', 'modal-backdrop', 'browser-settings-popover', 'data-native-browser-occluded'])
        assert.ok(selector.includes(token));
      return [{ getClientRects: () => [rect], checkVisibility: () => menu }];
    },
  };
  const update = () => sync(nativeOccluded(doc as unknown as Document) ? null : rect);
  update(); update();
  menu = true; update(); update();
  menu = false; update();
  doc.hidden = true; update();
  const split = { ...rect, width: 360 };
  sync(split);
  sync(null);
  assert.deepEqual(calls, [['tab', rect, true], ['tab', false], ['tab', true], ['tab', false], ['tab', split, true], ['tab', false]]);
});

test('native presets scale and center inside the panel, including zoom-only changes', () => {
  const slot = { x: 10, y: 20, width: 720, height: 450 };
  const desktop = nativeViewport(slot, 'desktop');
  assert.deepEqual(desktop, { ...slot, zoom: 0.5 });
  assert.deepEqual(nativeViewport({ ...slot, height: 900 }, 'mobile'),
    { x: 175, y: 48, width: 390, height: 844, zoom: 1 });
  const calls: unknown[] = [];
  const sync = syncNativeSlot({
    setBounds: async (...args: unknown[]) => { calls.push(args); },
  } as EmbeddedBrowser, 'tab', () => assert.fail());
  sync(desktop);
  sync(nativeViewport(slot, 'fit'));
  assert.deepEqual(calls, [['tab', desktop, true], ['tab', slot, true]]);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((accept, decline) => { resolve = accept; reject = decline; });
  return { promise, resolve, reject };
}

async function targetId(page: Page) {
  const session = await page.context().newCDPSession(page);
  try { return (await session.send('Target.getTargetInfo')).targetInfo.targetId; }
  finally { await session.detach(); }
}

test('native proxy rejects loopback and cannot switch to a service tenant', async t => {
  const proxy = await SharedBrowserProxy.open();
  t.after(() => proxy.close());
  const { proxy_url, network } = await proxy.registerNative();
  const service = proxy.registerContext({ mode: 'service', serviceOrigin: 'http://127.0.0.1:8080' });
  const credentials = Buffer.from(service.settings.username + ':' + service.settings.password).toString('base64');
  const status = await new Promise<number | undefined>((resolve, reject) => {
    request(proxy_url, { path: 'http://127.0.0.1:8080/', headers: { 'Proxy-Authorization': 'Basic ' + credentials } },
      res => { res.resume(); resolve(res.statusCode); }).on('error', reject).end();
  });
  assert.equal(status, 502);
  assert.equal(network.failure()?.code, 'SCOPE_DENIED');
  network.unregister();
  assert.equal(proxy.stats().activeContexts, 1);
});

const desktop = path.resolve(process.env.CARGO_TARGET_DIR ?? 'native/desktop/target', 'release', 'crossnode-desktop.exe');

test('real Edge CDP binds two existing targets, preserves workers and popups and serves Agent tools',
  { skip: process.platform !== 'win32' || !existsSync(desktop), timeout: 60000 }, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'embedded-browser-'));
    const oldRoot = process.env.CROSSNODE_EMBEDDED_BROWSER_ROOT;
    await mkdir('.crossnode', { recursive: true });
    const stage = await mkdtemp(path.resolve('.crossnode', 'embedded-test-'));
    const fixture = await createFixture(path.join(root, 'fixture'));
    const host = await Host.open(fixture.config);
    const db = new DatabaseSync(':memory:');
    const browsers = new Browsers(new Artifacts(db), db, root);
    let loopbackRequests = 0;
    const server = createServer((req, res) => {
      if (req.url === '/blocked') loopbackRequests++;
      if (req.url === '/login') {
        res.setHeader('Content-Type', 'text/html');
        return res.end('<script>window.opener.postMessage("login-ok", "*"); onmessage=()=>{ window.opener.postMessage("ack", "*"); window.close() }</script>');
      }
      res.setHeader('Content-Type', 'text/html');
      res.end('<title>Embedded</title><h1>Native fixture</h1><button onclick="document.title=\'Clicked\'">Go</button>');
    });
    server.on('upgrade', (req, socket) => {
      if (req.url === '/blocked') loopbackRequests++;
      socket.destroy();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    const proxy = await SharedBrowserProxy.open({
      upstream: { source: 'direct', forTarget: () => null },
      resolver: async () => [{ address: '93.184.216.34', family: 4 }],
      dial: async address => {
        assert.equal(address, '93.184.216.34');
        return new Promise<net.Socket>((resolve, reject) => {
          const socket = net.connect(port, '127.0.0.1', () => resolve(socket));
          socket.once('error', reject);
        });
      },
    });
    t.mock.method(SharedBrowserProxy, 'open', async () => proxy);
    const project_id = host.config.workspace.id;
    const target = { kind: 'conversation' as const, id: 'native-chat' };
    const profile_id = browsers.profiles.ensureProjectProfile(project_id).id;
    type Attachment = { cdp_url: string; target_hint: string };
    const ready = deferred<Attachment[]>();
    const finish = deferred<void>();
    const popupClosed = deferred<void>();
    let popupSeen = false;
    const nonce = randomUUID();
    const shell = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      if (req.url === '/' + nonce) {
        res.setHeader('Content-Type', 'text/html');
        res.end('<script>(' + (async function() {
          const bridge = (window as unknown as { crossnodeDesktop: {
            embeddedBrowser: EmbeddedBrowser; windowControls: { close(): Promise<void> };
          } }).crossnodeDesktop;
          try {
            bridge.embeddedBrowser.onPopup(event => {
              void fetch(location.pathname + '/popup', { method: 'POST', body: JSON.stringify(event) });
            });
            const inputs = await (await fetch(location.pathname + '/prepare')).json();
            const tabs = [];
            for (const input of inputs) {
              const bounds = { x: input.browser_id === 'tab-a' ? 5 : 415, y: 50, width: 400, height: 380 };
              tabs.push(await bridge.embeddedBrowser.ensure({ ...input, bounds }));
              await bridge.embeddedBrowser.setBounds(input.browser_id, bounds, input.browser_id === 'tab-a');
            }
            await fetch(location.pathname + '/ready', { method: 'POST', body: JSON.stringify(tabs) });
          } catch (error) {
            await fetch(location.pathname + '/error', { method: 'POST', body: String(error) });
          } finally {
            await bridge.windowControls.close();
          }
        }).toString() + ')()</script>');
        return;
      }
      if (req.url === '/' + nonce + '/root') {
        process.env.CROSSNODE_EMBEDDED_BROWSER_ROOT = body;
      } else if (req.url === '/' + nonce + '/prepare') {
        const a = await browsers.prepareNative(host, target, 'tab-a', profile_id);
        const b = await browsers.prepareNative(host, target, 'tab-b', profile_id);
        assert.equal(a.user_data_dir, b.user_data_dir);
        assert.equal(a.proxy_url, b.proxy_url);
        res.end(JSON.stringify([a, b]));
        return;
      } else if (req.url === '/' + nonce + '/popup') {
        const event = JSON.parse(body);
        if (event.browser_id === 'tab-a') {
          if (event.open && event.url.endsWith('/login')) popupSeen = true;
          if (!event.open) popupClosed.resolve();
        }
      } else if (req.url === '/' + nonce + '/ready') {
        ready.resolve(JSON.parse(body));
        await finish.promise;
      } else if (req.url === '/' + nonce + '/error') ready.reject(new Error(body));
      res.end();
    });
    await new Promise<void>(resolve => shell.listen(0, '127.0.0.1', resolve));
    const endpoint = 'http://127.0.0.1:' + (shell.address() as net.AddressInfo).port + '/' + nonce;
    const entry = path.join(stage, 'fixture.mjs');
    await writeFile(entry, [
      'const desktop_launch = ' + JSON.stringify(endpoint),
      'await fetch(desktop_launch + "/root", { method: "POST", body: process.env.CROSSNODE_EMBEDDED_BROWSER_ROOT })',
      'console.log(JSON.stringify({ desktop_launch }))',
      'process.stdin.on("data", () => process.exit(0))',
      'process.stdin.on("end", () => process.exit(0))',
    ].join('\n'));
    const child = spawn(desktop, ['--native-browser-test', '--config', entry, '--host-entry', entry], { windowsHide: true });
    const exited = once(child, 'exit');
    void exited.then(() => ready.reject(new Error('Desktop fixture exited before binding.')));
    t.after(async () => {
      const profileRoot = process.env.CROSSNODE_EMBEDDED_BROWSER_ROOT;
      if (oldRoot === undefined) delete process.env.CROSSNODE_EMBEDDED_BROWSER_ROOT;
      else process.env.CROSSNODE_EMBEDDED_BROWSER_ROOT = oldRoot;
      await browsers.closeAll();
      finish.resolve();
      const timer = setTimeout(() => child.kill(), 5000);
      await exited;
      clearTimeout(timer);
      shell.close();
      server.closeAllConnections();
      server.close();
      await host.close();
      db.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
      await rm(stage, { recursive: true, force: true });
      if (profileRoot && path.dirname(path.dirname(profileRoot)) === path.resolve('.crossnode') &&
          /^native-browser-test-[a-f0-9]{32}$/.test(path.basename(path.dirname(profileRoot))))
        await rm(path.dirname(profileRoot), { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
    });
    const [first, second] = await ready.promise;
    assert.equal(first.cdp_url, second.cdp_url);
    assert.notEqual(first.target_hint, second.target_hint);
    const options = { channel: 'msedge' as const, url: 'http://fixture.example.test/', navigation_mode: 'public_web' as const,
      profile_id, width: 800, height: 600, native_target: { project_id, target }, initial_snapshot: false };
    const attach = (id: string, native: Attachment) => browsers.create(host, { ...options, id, native });
    await assert.rejects(attach('tab-a', { ...first, cdp_url: 'http://example.org:9222' }), { code: 'SCOPE_DENIED' });
    await attach('tab-a', first);
    await attach('tab-b', second);
    const surface = browsers.live.get('tab-a')!;
    assert.equal(await targetId(surface.page), first.target_hint);
    assert.equal(await surface.page.evaluate(() => '__TAURI_INTERNALS__' in window), false);
    assert.equal(surface.context, browsers.live.get('tab-b')!.context);
    assert.equal(surface.context, surface.browser.contexts()[0]);
    assert.equal(surface.browser.contexts().length, 1);
    assert.equal(surface.context.pages().length, 2);
    assert.equal(browsers.list(host)[0]?.presentation, 'native');
    const unsubscribe = await browsers.subscribeFrames(host, 'tab-a', () => assert.fail('unexpected frame'));
    assert.equal(browsers.liveState(host, 'tab-a').streaming, false);
    await unsubscribe();
    const actor = { session_id: 'fixture-agent' };
    const snapshot = await browsers.snapshot(host, 'tab-a', {}, actor);
    assert.match(snapshot.text, /Native fixture/);
    assert.equal((await browsers.evaluate(host, 'tab-a', { expression: 'document.title' }, actor)).value, 'Embedded');
    await browsers.action(host, 'tab-a', { action: 'click', selector: 'button' }, {}, actor);
    assert.equal(await surface.page.title(), 'Clicked');
    const shot = await browsers.screenshot(host, 'tab-a', actor);
    assert.ok(shot.bytes > 0);
    await surface.page.evaluate(() => {
      window.addEventListener('message', event => {
        document.title = event.data;
        if (event.data === 'login-ok') (event.source as Window).postMessage('finish', event.origin);
      });
      window.open('http://fixture.example.test/login');
    });
    await surface.page.waitForFunction(() => document.title === 'ack', undefined, { timeout: 5000, polling: 50 });
    await popupClosed.promise;
    assert.equal(popupSeen, true);
    await surface.page.evaluate(async origin => {
      await fetch(origin, { mode: 'no-cors' }).catch(() => {});
      await new Promise<void>(resolve => {
        const socket = new WebSocket(origin.replace('http:', 'ws:'));
        socket.onerror = () => resolve();
        socket.onclose = () => resolve();
        setTimeout(() => { socket.close(); resolve(); }, 1000);
      });
    }, 'http://127.0.0.1:' + port + '/blocked');
    assert.equal(loopbackRequests, 0);
    const secure = 'https://fixture.example.test/worker-test';
    await surface.page.route(secure, route => route.fulfill({ contentType: 'text/html', body: '<title>Worker test</title>' }));
    await surface.page.goto(secure);
    assert.equal(await surface.page.evaluate(() =>
      typeof navigator.serviceWorker?.register === 'function' &&
      navigator.serviceWorker.register.toString().includes('[native code]')), true);
    const next = await browsers.navigate(host, 'tab-a', 'http://fixture.example.test/next', {}, actor);
    assert.equal(next.title, 'Embedded');
    assert.equal((await browsers.releaseAgent(host, 'tab-a', actor.session_id)).controller_session_id, null);
    const owner = await browsers.takeControl(host, 'tab-a', 'viewer', true);
    await assert.rejects(browsers.evaluate(host, 'tab-a', { expression: 'document.title' }, actor), {code:'BROWSER_OWNER_CONTROLLED'});
    assert.equal((await browsers.returnControl(host, 'tab-a', 'viewer', owner.control_epoch)).mode, 'agent');
    await browsers.close(host, 'tab-a');
    assert.equal(surface.browser.isConnected(), true);
    assert.match((await browsers.snapshot(host, 'tab-b', {}, actor)).text, /Native fixture/);
    assert.equal(await browsers.live.get('tab-b')!.page.title(), 'Embedded');
    assert.equal(proxy.stats().activeContexts, 1);
    await browsers.close(host, 'tab-b');
    assert.equal(proxy.stats().activeContexts, 0);
  });

test('non-overlapping inline listboxes (e.g. turn-nav-bar-list) do not occlude the native browser slot', () => {
  const slot = { x: 800, y: 80, width: 520, height: 640 };
  const makeDoc = (el: Record<string, unknown>) => ({
    hidden: false,
    querySelectorAll: () => [el] as unknown as NodeListOf<Element>,
  });
  // Always-visible turn navigator listbox on chat edge must never hide the browser
  assert.equal(nativeOccluded(makeDoc({
    classList: { contains: (c: string) => c === 'turn-nav-bar-list' },
    matches: () => false,
    getClientRects: () => [{ width: 24, height: 400 }],
    checkVisibility: () => true,
    getBoundingClientRect: () => ({ left: 760, top: 100, width: 24, height: 400 }),
  }), slot), false);
  // Far-away listbox on left sidebar does not overlap slot
  assert.equal(nativeOccluded(makeDoc({
    matches: () => false,
    getClientRects: () => [{ width: 220, height: 300 }],
    checkVisibility: () => true,
    getBoundingClientRect: () => ({ left: 20, top: 80, width: 220, height: 300 }),
  }), slot), false);
  // Overlapping popover/menu DOES occlude
  assert.equal(nativeOccluded(makeDoc({
    matches: () => false,
    getClientRects: () => [{ width: 220, height: 180 }],
    checkVisibility: () => true,
    getBoundingClientRect: () => ({ left: 900, top: 90, width: 220, height: 180 }),
  }), slot), true);
  // Global modal backdrop or data-native-browser-occluded ALWAYS occludes
  assert.equal(nativeOccluded(makeDoc({
    matches: () => true,
    getClientRects: () => [{ width: 100, height: 100 }],
    checkVisibility: () => true,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
  }), slot), true);
});

test('real Edge native_com bridge navigates, reloads, evaluates, screenshots and manages cookies without CDP',
  { skip: process.platform !== 'win32' || !existsSync(desktop), timeout: 60000 }, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'embedded-native-com-'));
    const oldRoot = process.env.CROSSNODE_EMBEDDED_BROWSER_ROOT;
    await mkdir('.crossnode', { recursive: true });
    const stage = await mkdtemp(path.resolve('.crossnode', 'embedded-native-com-test-'));
    const fixture = await createFixture(path.join(root, 'fixture'));
    const host = await Host.open(fixture.config);
    const db = new DatabaseSync(':memory:');
    const browsers = new Browsers(new Artifacts(db), db, root);
    const project_id = host.config.workspace.id;
    const target = { kind: 'conversation' as const, id: 'native-com-chat' };
    const profile_id = browsers.profiles.ensureProjectProfile(project_id).id;
    type NativeComReady = { bridge_mode: 'native_com'; native_url: string; target_hint: string };
    const ready = deferred<NativeComReady>();
    const hide = deferred<void>();
    const hidden = deferred<void>();
    const restore = deferred<void>();
    const restored = deferred<void>();
    const runCookies = deferred<void>();
    const cookieResult = deferred<{
      imp: { imported: number; skipped: number; domains: string[] };
      listed: { total_cookies: number; domains: Array<{ domain: string; count: number }> };
      cleared: { deleted: number };
    }>();
    const finish = deferred<void>();
    const nonce = randomUUID();
    const shell = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      if (req.url === '/' + nonce) {
        res.setHeader('Content-Type', 'text/html');
        res.end('<script>(' + (async function() {
          const bridge = (window as unknown as { crossnodeDesktop: {
            embeddedBrowser: EmbeddedBrowser; windowControls: { close(): Promise<void> };
          } }).crossnodeDesktop;
          try {
            const prepared = await (await fetch(location.pathname + '/prepare')).json();
            const bounds = { x: 10, y: 10, width: 640, height: 420 };
            const ensured = await bridge.embeddedBrowser.ensure({ ...prepared, bounds });
            await bridge.embeddedBrowser.setBounds(prepared.browser_id, { ...bounds, zoom: 0.5 }, true);
            await fetch(location.pathname + '/ready', { method: 'POST', body: JSON.stringify(ensured) });
            await bridge.embeddedBrowser.setVisible(prepared.browser_id, false);
            await fetch(location.pathname + '/hidden');
            await bridge.embeddedBrowser.setBounds(prepared.browser_id, bounds, true);
            await fetch(location.pathname + '/restored');
            const imp = await bridge.embeddedBrowser.importCookies!(prepared.browser_id, [
              { name: 'cn_test', value: 'v1', domain: '.fixture.invalid', path: '/', secure: true, same_site: 'lax' },
            ]);
            const listed = await bridge.embeddedBrowser.listCookies!(prepared.browser_id);
            const cleared = await bridge.embeddedBrowser.clearCookies!(prepared.browser_id, 'fixture.invalid');
            await fetch(location.pathname + '/cookies', { method: 'POST', body: JSON.stringify({ imp, listed, cleared }) });
          } catch (error) {
            await fetch(location.pathname + '/error', { method: 'POST', body: String(error) });
          } finally {
            await bridge.windowControls.close();
          }
        }).toString() + ')()</script>');
        return;
      }
      if (req.url === '/' + nonce + '/root') {
        process.env.CROSSNODE_EMBEDDED_BROWSER_ROOT = body;
      } else if (req.url === '/' + nonce + '/prepare') {
        const prepared = await browsers.prepareNative(host, target, 'native-tab-1', profile_id, 'native_com');
        assert.equal(prepared.bridge_mode, 'native_com');
        assert.equal(prepared.proxy_url, null);
        res.end(JSON.stringify(prepared));
        return;
      } else if (req.url === '/' + nonce + '/ready') {
        ready.resolve(JSON.parse(body));
        await hide.promise;
      } else if (req.url === '/' + nonce + '/hidden') {
        hidden.resolve();
        await restore.promise;
      } else if (req.url === '/' + nonce + '/restored') {
        restored.resolve();
        await runCookies.promise;
      } else if (req.url === '/' + nonce + '/cookies') {
        cookieResult.resolve(JSON.parse(body));
        await finish.promise;
      } else if (req.url === '/' + nonce + '/error') {
        ready.reject(new Error(body));
      }
      res.end();
    });
    await new Promise<void>(resolve => shell.listen(0, '127.0.0.1', resolve));
    const endpoint = 'http://127.0.0.1:' + (shell.address() as net.AddressInfo).port + '/' + nonce;
    const entry = path.join(stage, 'fixture-native-com.mjs');
    await writeFile(entry, [
      'const desktop_launch = ' + JSON.stringify(endpoint),
      'await fetch(desktop_launch + "/root", { method: "POST", body: process.env.CROSSNODE_EMBEDDED_BROWSER_ROOT })',
      'console.log(JSON.stringify({ desktop_launch }))',
      'process.stdin.on("data", () => process.exit(0))',
      'process.stdin.on("end", () => process.exit(0))',
    ].join('\n'));
    const child = spawn(desktop, ['--native-browser-test', '--config', entry, '--host-entry', entry], { windowsHide: true });
    const exited = once(child, 'exit');
    void exited.then(() => ready.reject(new Error('Desktop native_com fixture exited before binding.')));
    t.after(async () => {
      const profileRoot = process.env.CROSSNODE_EMBEDDED_BROWSER_ROOT;
      if (oldRoot === undefined) delete process.env.CROSSNODE_EMBEDDED_BROWSER_ROOT;
      else process.env.CROSSNODE_EMBEDDED_BROWSER_ROOT = oldRoot;
      await browsers.closeAll().catch(() => {});
      hide.resolve();
      restore.resolve();
      runCookies.resolve();
      finish.resolve();
      const timer = setTimeout(() => child.kill(), 5000);
      await exited.catch(() => {});
      clearTimeout(timer);
      shell.close();
      await host.close();
      db.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
      await rm(stage, { recursive: true, force: true });
      if (profileRoot && path.dirname(path.dirname(profileRoot)) === path.resolve('.crossnode') &&
          /^native-browser-test-[a-f0-9]{32}$/.test(path.basename(path.dirname(profileRoot))))
        await rm(path.dirname(profileRoot), { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
    });

    const ensured = await ready.promise;
    assert.equal(ensured.bridge_mode, 'native_com');
    assert.match(ensured.native_url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(ensured.target_hint, 'native-tab-1');

    // Exercises /v1/state + /v1/navigate (wait_with_timeout inside Tokio runtime) end-to-end.
    await browsers.create(host, {
      id: 'native-tab-1',
      url: 'https://fixture.invalid/',
      channel: 'msedge',
      width: 640,
      height: 420,
      navigation_mode: 'public_web',
      profile_id,
      native: ensured,
      native_target: { project_id, target },
      initial_snapshot: false,
    });
    assert.equal(browsers.list(host)[0]?.presentation, 'native');
    assert.equal(await browsers.embedded.isNativeComAvailable(), true);
    // Agent path creates its own parked controller without a UI prepare/ensure round trip.
    await browsers.create(host, {
      id: 'agent-hidden', url: 'https://fixture.invalid/', channel: 'msedge',
      width: 800, height: 600, navigation_mode: 'public_web', profile_id,
      createNativeCom: true, native_target: { project_id, target }, initial_snapshot: false,
    });
    const agentDriver = browsers.live.get('agent-hidden')?.nativeCom;
    assert.ok(agentDriver);
    assert.equal(agentDriver.state().presentation, 'native');
    await browsers.close(host, 'agent-hidden');
    const actor = { session_id: 'native-com-agent' };
    const evalRes = await browsers.evaluate(host, 'native-tab-1', {
      expression: '({ webdriver: navigator.webdriver, tauri: "__TAURI_INTERNALS__" in window })',
    }, actor);
    assert.deepEqual(evalRes.value, { webdriver: false, tauri: false });

    const shot = await browsers.screenshot(host, 'native-tab-1', actor, { format: 'auto' });
    assert.ok(shot.bytes > 0);
    assert.ok(shot.mime_type === 'image/png' || shot.mime_type === 'image/jpeg');

    // Exercises /v1/nav reload (wait_with_timeout inside Tokio runtime) end-to-end.
    await browsers.navigate(host, 'native-tab-1', 'reload', {}, actor);

    // Mount a real interactive DOM on about:blank (preserving public_url security policy)
    // to verify genuine browser-level isTrusted === true input via POST /v1/input.
    const nativeDriver = browsers.live.get('native-tab-1')!.nativeCom!;
    await nativeDriver.navigateRaw('about:blank', 10_000);
    const viewport = async () => (await browsers.evaluate(host, 'native-tab-1', {
      expression: '[innerWidth, innerHeight]',
    }, actor)).value;
    assert.deepEqual(await viewport(), [1280, 840], 'scaled controller exposes the requested CSS viewport');
    await browsers.evaluate(host, 'native-tab-1', {
      expression: `(() => {
        document.title = 'Trusted Input E2E';
        document.body.innerHTML = [
          '<main style="padding:20px;font-family:sans-serif">',
          '  <button id="trusted-btn" type="button" style="width:180px;height:44px;margin-bottom:16px">Trusted Action</button>',
          '  <div id="rich-editor" contenteditable="true" role="textbox" aria-label="Rich Prompt" style="width:420px;min-height:64px;border:1px solid #888;padding:8px">stale text</div>',
          '</main>',
        ].join('');
        window.__trustedClicks = 0;
        window.__untrustedClicks = 0;
        window.__trustedEnters = 0;
        window.__lastEnterKey = null;
        window.__lastEnterTrusted = false;
        const btn = document.getElementById('trusted-btn');
        btn.addEventListener('click', (ev) => {
          if (ev.isTrusted === true) window.__trustedClicks += 1;
          else window.__untrustedClicks += 1;
        });
        const ed = document.getElementById('rich-editor');
        ed.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') {
            ev.preventDefault();
            window.__lastEnterKey = ev.key;
            window.__lastEnterTrusted = ev.isTrusted === true;
            if (ev.isTrusted === true) window.__trustedEnters += 1;
          }
        });
        return true;
      })()`,
    }, actor);

    const snapBefore = await browsers.snapshot(host, 'native-tab-1', { detail: 'full' }, actor);
    const btnEl = snapBefore.elements.find(el => el.id === 'trusted-btn');
    const editorEl = snapBefore.elements.find(el => el.id === 'rich-editor');
    assert.ok(btnEl?.ref, 'Expected trusted-btn ref in snapshot');
    assert.ok(editorEl?.ref, 'Expected rich-editor ref in snapshot');

    // Bidirectional sanity check: synthetic DOM .click() is NOT trusted and does NOT increment __trustedClicks.
    const syntheticCheck = await browsers.evaluate(host, 'native-tab-1', {
      expression: `(() => {
        document.getElementById('trusted-btn').click();
        return { trusted: window.__trustedClicks, untrusted: window.__untrustedClicks };
      })()`,
    }, actor);
    assert.deepEqual(syntheticCheck.value, { trusted: 0, untrusted: 1 });

    // 1. CrossNode action(click) -> POST /v1/input -> genuine event.isTrusted === true!
    await browsers.action(host, 'native-tab-1', { action: 'click', ref: btnEl.ref }, {}, actor);
    const afterClick = await browsers.evaluate(host, 'native-tab-1', {
      expression: '({ trusted: window.__trustedClicks, untrusted: window.__untrustedClicks })',
    }, actor);
    assert.deepEqual(afterClick.value, { trusted: 1, untrusted: 1 });

    // 2. CrossNode fill (Chinese + ASCII) on contenteditable textbox + press("Enter") -> isTrusted === true!
    await browsers.action(host, 'native-tab-1', {
      action: 'fill',
      ref: editorEl.ref,
      value: '蓝猫测试 Flow 0.4.5-k',
    }, {}, actor);
    await browsers.action(host, 'native-tab-1', { action: 'press', value: 'Enter' }, {}, actor);
    const afterFillAndEnter = await browsers.evaluate(host, 'native-tab-1', {
      expression: `({
        editorText: (document.getElementById('rich-editor').textContent || '').trim(),
        trustedEnters: window.__trustedEnters,
        lastEnterKey: window.__lastEnterKey,
        lastEnterTrusted: window.__lastEnterTrusted,
        cursorPresent: Boolean(document.querySelector('[data-crossnode-agent-cursor="1"]')),
      })`,
    }, actor);
    assert.deepEqual(afterFillAndEnter.value, {
      editorText: '蓝猫测试 Flow 0.4.5-k',
      trustedEnters: 1,
      lastEnterKey: 'Enter',
      lastEnterTrusted: true,
      cursorPresent: true,
    });

    // 3. Confirm navigator.webdriver === false and __TAURI_INTERNALS__ === false STILL hold after /v1/input!
    const stealthAfterInput = await browsers.evaluate(host, 'native-tab-1', {
      expression: '({ webdriver: navigator.webdriver, tauri: "__TAURI_INTERNALS__" in window })',
    }, actor);
    assert.deepEqual(stealthAfterInput.value, { webdriver: false, tauri: false });

    // 4. Confirm the visual cursor element NEVER leaks into accessibility snapshot elements/tree/text!
    const snapAfter = await browsers.snapshot(host, 'native-tab-1', { detail: 'full', include_hidden: true }, actor);
    assert.equal(snapAfter.elements.some(el => /点击|双击|悬停|输入|拖拽|滚动/.test(el.text || el.name || '')), false);
    assert.equal(/点击|双击|悬停|输入|拖拽|滚动/.test(snapAfter.tree), false);
    assert.equal(/点击|双击|悬停|输入|拖拽|滚动/.test(snapAfter.text), false);

    // 5. Screenshot hides the visual cursor before CapturePreview, and releaseAgent dismisses it cleanly!
    const shotAfterInput = await browsers.screenshot(host, 'native-tab-1', actor, { format: 'auto' });
    assert.ok(shotAfterInput.bytes > 0);
    const cursorHiddenForShot = await browsers.evaluate(host, 'native-tab-1', {
      expression: `(() => {
        const el = document.querySelector('[data-crossnode-agent-cursor="1"]');
        return el ? el.style.display : null;
      })()`,
    }, actor);
    assert.equal(cursorHiddenForShot.value, 'none');

    // A real shell hide (including its IPC acknowledgement), not just the host's focus flag.
    hide.resolve();
    await hidden.promise;
    const timed = async <T>(operation: string, work: () => Promise<T>) => {
      const start = performance.now();
      const result = await work();
      const elapsed = Math.round(performance.now() - start);
      t.diagnostic('Background ' + operation + ' took ' + elapsed + ' ms');
      assert.ok(elapsed < 2000, operation + ' exceeded the 2s background budget');
      return result;
    };
    const action = (step: Parameters<Browsers['action']>[2]) =>
      browsers.action(host, 'native-tab-1', step, {}, actor);
    await timed('click', () => action({ action: 'click', selector: '#trusted-btn' }));
    await timed('fill + Enter', async () => {
      await action({ action: 'fill', selector: '#rich-editor', value: '背景输入 42' });
      await action({ action: 'press', value: 'Enter' });
    });
    const background = await browsers.evaluate(host, 'native-tab-1', {
      expression: `[window.__trustedClicks, window.__untrustedClicks, window.__trustedEnters,
        window.__lastEnterTrusted, document.querySelector('#rich-editor').textContent]`,
    }, actor);
    assert.deepEqual(background.value, [2, 1, 2, true, '背景输入 42']);
    const preview = await timed('CapturePreview', () => browsers.screenshot(host, 'native-tab-1', actor));
    assert.ok(preview.bytes > 0);
    restore.resolve();
    await restored.promise;
    assert.deepEqual(await viewport(), [640, 420], 'Fit restores unscaled CSS geometry');
    await timed('restored click', () => action({ action: 'click', selector: '#trusted-btn' }));
    assert.equal((await browsers.evaluate(host, 'native-tab-1', { expression: 'window.__trustedClicks' }, actor)).value, 3);

    await browsers.releaseAgent(host, 'native-tab-1', actor.session_id);
    const cursorAfterRelease = await browsers.evaluate(host, 'native-tab-1', {
      expression: 'Boolean(document.querySelector(\'[data-crossnode-agent-cursor="1"]\'))',
    }, actor);
    assert.equal(cursorAfterRelease.value, false);

    runCookies.resolve();
    const cookies = await cookieResult.promise;
    assert.equal(cookies.imp.imported, 1);
    assert.ok(cookies.listed.domains.some(d => d.domain === 'fixture.invalid' && d.count >= 1));
    assert.ok(cookies.cleared.deleted >= 1);

    await browsers.close(host, 'native-tab-1');
  });
