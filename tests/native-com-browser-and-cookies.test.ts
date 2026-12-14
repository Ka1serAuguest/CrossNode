import assert from 'node:assert/strict';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createFixture } from '../scripts/fixture.ts';
import { Host } from '../packages/p0-host/src/host.ts';
import { Artifacts } from '../packages/coordinator/src/artifacts.ts';
import { Browsers } from '../packages/coordinator/src/browsers.ts';
import { EmbeddedBrowsers, nativeBridgePort } from '../packages/coordinator/src/browser-embedded.ts';
import {
  NativeComDriver,
  modifiersToBitmask,
  parsePressChordToKeyAction,
  verifyBridgeToken,
} from '../packages/coordinator/src/browser-native-com.ts';
import { TaskBrowsers } from '../packages/coordinator/src/task-browsers.ts';
import { Services } from '../packages/coordinator/src/services.ts';
import { WorkbenchServer } from '../packages/workbench/server.ts';
import { BridgeClient } from '../packages/mcp-bridge/src/client.ts';
import { NATIVE_WEB_PROFILE } from '../packages/contracts/src/browser-target.ts';
import {
  filterCookiesByDomains,
  normalizeCookieDomain,
  parseCookiesText,
} from '../packages/workbench/src/lib-browser-cookies.ts';
import { testPng } from './fixtures/png.ts';

interface MockTabState {
  url: string;
  title: string;
  history: string[];
  historyIndex: number;
  loading: boolean;
  popupOpen: boolean;
  popupUrl: string;
  closed: boolean;
  somInjected: boolean;
  evalHistory: string[];
  inputHistory: Array<Record<string, unknown>>;
  cursorState: 'none' | 'shown' | 'hidden' | 'dismissed';
  cursorEvents: Array<{ kind: 'show' | 'hide' | 'dismiss'; label?: string }>;
  navOps: string[];
  closeCount: number;
  screenshotCalls: Array<{ format: string; cursorStateAtShot: string }>;
  largePng: boolean;
  disableInputEndpoint: boolean;
  asyncPollCount: number;
}

async function startMockNativeComBridge(
  t: TestContext,
  embeddedRoot: string,
  options: { token?: string; largePng?: boolean; disableInputEndpoint?: boolean } = {},
) {
  const token = options.token ?? randomBytes(32).toString('hex');
  const tabs = new Map<string, MockTabState>();
  const profiles = new Map<string, string>();
  const unauthorizedRequests: Array<{ path: string; auth?: string }> = [];

  const ensureTab = (browserId: string): MockTabState => {
    let tab = tabs.get(browserId);
    if (!tab) {
      tab = {
        url: 'about:blank',
        title: '',
        history: ['about:blank'],
        historyIndex: 0,
        loading: false,
        popupOpen: false,
        popupUrl: '',
        closed: false,
        somInjected: false,
        evalHistory: [],
        inputHistory: [],
        cursorState: 'none',
        cursorEvents: [],
        navOps: [],
        closeCount: 0,
        screenshotCalls: [],
        largePng: Boolean(options.largePng),
        disableInputEndpoint: Boolean(options.disableInputEndpoint),
        asyncPollCount: 0,
      };
      tabs.set(browserId, tab);
    }
    return tab;
  };

  const statePayload = (tab: MockTabState) => ({
    url: tab.url,
    title: tab.title,
    can_go_back: tab.historyIndex > 0,
    can_go_forward: tab.historyIndex < tab.history.length - 1,
    loading: tab.loading,
    popup_open: tab.popupOpen,
    popup_url: tab.popupUrl,
  });

  const tinyPng = testPng();
  const tinyJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

  const authMatches = (header: string | undefined) => {
    if (!header || !header.startsWith('Bearer ')) return false;
    const provided = Buffer.from(header.slice('Bearer '.length).trim(), 'utf8');
    const expected = Buffer.from(token, 'utf8');
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  };

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const sendJson = (code: number, data: unknown) => {
      const body = JSON.stringify(data);
      res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
    };

    if (!authMatches(req.headers.authorization)) {
      unauthorizedRequests.push({ path: req.url ?? '', auth: req.headers.authorization });
      sendJson(403, { ok: false, error: 'Forbidden' });
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
    if (req.url === '/v1/health') return sendJson(200, { ok: true });
    const browserId = String(body.browser_id ?? '');
    if (!browserId) {
      sendJson(400, { ok: false, error: 'Missing browser_id' });
      return;
    }

    if (req.url === '/v1/ensure') {
      profiles.set(browserId, String(body.profile_id));
      ensureTab(browserId);
      return sendJson(200, { bridge_mode: 'native_com', native_url: 'http://127.0.0.1:' + port, target_hint: browserId });
    }
    if (req.url === '/v1/close') {
      const tab = tabs.get(browserId);
      if (tab) {
        tab.closed = true;
        tab.closeCount++;
      }
      sendJson(200, { closed: true });
      return;
    }

    const tab = ensureTab(browserId);
    if (tab.closed) {
      sendJson(404, { ok: false, error: 'Tab not found' });
      return;
    }

    if (req.url === '/v1/state') {
      sendJson(200, statePayload(tab));
      return;
    }

    if (req.url === '/v1/navigate') {
      const url = String(body.url ?? '');
      tab.history = tab.history.slice(0, tab.historyIndex + 1);
      tab.history.push(url);
      tab.historyIndex = tab.history.length - 1;
      tab.url = url;
      tab.title = `Mock Page: ${new URL(url).pathname}`;
      sendJson(200, statePayload(tab));
      return;
    }

    if (req.url === '/v1/nav') {
      const op = String(body.op ?? '');
      tab.navOps.push(op);
      if (op === 'back' && tab.historyIndex > 0) {
        tab.historyIndex--;
        tab.url = tab.history[tab.historyIndex]!;
        tab.title = `Mock Page: ${new URL(tab.url).pathname}`;
      } else if (op === 'forward' && tab.historyIndex < tab.history.length - 1) {
        tab.historyIndex++;
        tab.url = tab.history[tab.historyIndex]!;
        tab.title = `Mock Page: ${new URL(tab.url).pathname}`;
      } else if (op === 'reload') {
        tab.title = `${tab.title} (reloaded)`;
      } else if (op === 'stop') {
        tab.loading = false;
      }
      sendJson(200, statePayload(tab));
      return;
    }

    if (req.url === '/v1/eval') {
      const script = String(body.script ?? '');
      tab.evalHistory.push(script);

      // Visual agent cursor overlay (show / hide / dismiss)
      if (script.includes('__crossnodeAgentCursor')) {
        if (script.includes('delete window.__crossnodeAgentCursor')) {
          tab.cursorState = 'dismissed';
          tab.cursorEvents.push({ kind: 'dismiss' });
        } else if (script.includes("visibility = 'hidden'")) {
          tab.cursorState = 'hidden';
          tab.cursorEvents.push({ kind: 'hide' });
        } else {
          const match = /"label":"([^"]*)"/.exec(script);
          tab.cursorState = 'shown';
          tab.cursorEvents.push({ kind: 'show', label: match?.[1] ?? '' });
        }
        if (!script.includes('function viewportCenter(el)') && !script.includes('const from = {')) {
          sendJson(200, { result_json: 'true' });
          return;
        }
      }
      if (script.includes('const from = {')) {
        sendJson(200, { result_json: /const from = (\{[^;]+\});/.exec(script)![1] });
        return;
      }

      // Fast target locator script
      if (script.includes('function viewportCenter(el)')) {
        if (script.includes('"ref":"e1"')) {
          sendJson(200, { result_json: JSON.stringify({ ok: true, x: 120, y: 80, alreadyFocused: false }) });
          return;
        }
        if (script.includes('"ref":"e2"')) {
          sendJson(200, { result_json: JSON.stringify({ ok: true, x: 240, y: 160, alreadyFocused: false }) });
          return;
        }
        if (script.includes('"selector":"#drag-src"')) {
          sendJson(200, { result_json: JSON.stringify({ ok: true, x: 50, y: 60, alreadyFocused: false, to: { x: 350, y: 260 } }) });
          return;
        }
        if (script.includes('"selector":"#drag-dst"')) {
          sendJson(200, { result_json: JSON.stringify({ ok: true, x: 350, y: 260, alreadyFocused: false }) });
          return;
        }
        if (script.includes('"allowActiveElement":true')) {
          sendJson(200, { result_json: JSON.stringify({ ok: true, x: 240, y: 160, alreadyFocused: true }) });
          return;
        }
        sendJson(200, { result_json: JSON.stringify({ ok: true, x: 100, y: 100, alreadyFocused: false }) });
        return;
      }

      // Snapshot walker script
      if (script.includes('window.__crossnodeRefs = { epoch:')) {
        const snap = {
          url: tab.url,
          title: tab.title,
          tree: `- heading ${JSON.stringify(tab.title)}\n- button "Submit" [ref=e1]\n- textbox "Prompt" [ref=e2]`,
          tree_truncated: false,
          elements: [
            { ref: 'e1', tag: 'button', role: 'button', id: 'submit-btn', name: 'Submit', text: 'Submit', type: null },
            { ref: 'e2', tag: 'textarea', role: 'textbox', id: 'prompt-box', name: 'Prompt', text: 'Prompt', type: null },
          ],
          elements_truncated: false,
          text: `${tab.title}\nSubmit\nPrompt`,
          text_truncated: false,
          viewport: { width: 1024, height: 768 },
        };
        sendJson(200, { result_json: JSON.stringify(snap) });
        return;
      }

      // SoM overlay toggle
      if (script.includes("setAttribute('data-crossnode-som', '1')")) {
        tab.somInjected = true;
        sendJson(200, { result_json: JSON.stringify(2) });
        return;
      }
      if (script.includes("querySelectorAll('[data-crossnode-som=\"1\"]')") && !script.includes('attachShadow')) {
        tab.somInjected = false;
        sendJson(200, { result_json: JSON.stringify(true) });
        return;
      }

      // Action runner script
      if (script.includes('function dispatchPointerMouse')) {
        if (script.includes('"action":"click"') && script.includes('"ref":"e1"')) {
          tab.title = 'Clicked Submit';
        }
        if (script.includes('"action":"fill"') && script.includes('"ref":"e2"')) {
          tab.title = 'Filled Prompt';
        }
        sendJson(200, { result_json: JSON.stringify({ ok: true }) });
        return;
      }

      // Async eval polling
      if (script.includes('__crossnodeAsyncEval')) {
        if (script.includes('Promise.resolve(__res)')) {
          if (script.includes('Promise.resolve(42)')) {
            tab.asyncPollCount = 0;
            sendJson(200, { result_json: JSON.stringify({ async: true, token: 'mock_async_tok' }) });
            return;
          }
          if (script.includes('document.title')) {
            sendJson(200, {
              result_json: JSON.stringify({
                async: false,
                ok: true,
                data: { type: 'string', json: JSON.stringify(tab.title), truncated: false },
              }),
            });
            return;
          }
          sendJson(200, {
            result_json: JSON.stringify({
              async: false,
              ok: true,
              data: { type: 'number', json: '123', truncated: false },
            }),
          });
          return;
        }
        if (script.includes('delete store[')) {
          tab.asyncPollCount++;
          if (tab.asyncPollCount < 2) {
            sendJson(200, { result_json: JSON.stringify({ done: false }) });
          } else {
            sendJson(200, {
              result_json: JSON.stringify({
                done: true,
                ok: true,
                data: { type: 'number', json: '42', truncated: false },
              }),
            });
          }
          return;
        }
        sendJson(200, { result_json: 'true' });
        return;
      }

      sendJson(200, { result_json: 'true' });
      return;
    }

    if (req.url === '/v1/input' && !tab.disableInputEndpoint) {
      const { browser_id: _bid, ...payload } = body;
      tab.inputHistory.push(payload);
      const actions = Array.isArray(payload.actions)
        ? (payload.actions as Array<Record<string, unknown>>)
        : [payload];
      for (const act of actions) {
        if (act.kind === 'click' && act.x === 120 && act.y === 80) {
          tab.title = 'Clicked Submit';
        }
        if (act.kind === 'insert_text') {
          tab.title = 'Filled Prompt';
        }
      }
      sendJson(200, { ok: true, state: statePayload(tab) });
      return;
    }

    if (req.url === '/v1/screenshot') {
      const format = String(body.format ?? 'auto');
      tab.screenshotCalls.push({ format, cursorStateAtShot: tab.cursorState });
      if (format === 'jpeg' || (format === 'auto' && tab.largePng)) {
        // Simulates Rust side >384KB PNG -> JPEG fallback returning compact JPEG.
        sendJson(200, {
          base64: tinyJpeg.toString('base64'),
          mime_type: 'image/jpeg',
          bytes: tinyJpeg.byteLength,
        });
      } else {
        sendJson(200, {
          base64: tinyPng.toString('base64'),
          mime_type: 'image/png',
          bytes: tinyPng.byteLength,
        });
      }
      return;
    }

    sendJson(404, { ok: false, error: 'Not found' });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  await fs.mkdir(embeddedRoot, { recursive: true });
  await fs.writeFile(
    path.join(embeddedRoot, '.native-com-bridge.json'),
    JSON.stringify({ port, token, pid: process.pid }),
    'utf8',
  );

  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  return {
    port,
    token,
    nativeUrl: `http://127.0.0.1:${port}`,
    tabs,
    profiles,
    ensureTab,
    unauthorizedRequests,
  };
}

test('lib-browser-cookies parses Cookie-Editor JSON, Playwright storageState, and Netscape cookies.txt with domain filtering', () => {
  // 1. Cookie-Editor / EditThisCookie JSON array
  const editorJson = JSON.stringify([
    {
      name: '__Secure-next-auth.session-token',
      value: 'tok_abc',
      domain: '.chatgpt.com',
      path: '/',
      expirationDate: 1900000000,
      httpOnly: true,
      secure: true,
      sameSite: 'no_restriction',
    },
    {
      name: 'theme',
      value: 'dark',
      domain: 'github.com',
      hostOnly: true,
      path: '/',
      session: true,
      httpOnly: false,
      secure: true,
      sameSite: 'lax',
    },
    {
      name: 'ms_exp',
      value: '1',
      domain: '.chatgpt.com',
      path: '/backend-api',
      expires: 1900000000000, // ms timestamp -> converted to seconds
    },
    { name: '', value: 'bad', domain: 'example.com' },
    { name: 'no_domain', value: 'bad' },
  ]);

  const parsedJson = parseCookiesText(editorJson);
  assert.equal(parsedJson.format, 'json');
  assert.equal(parsedJson.cookies.length, 3);
  assert.equal(parsedJson.skipped, 2);
  assert.equal(parsedJson.warnings.length, 2);
  assert.equal(parsedJson.groups.length, 2);
  assert.equal(parsedJson.groups[0]!.domain, 'chatgpt.com');
  assert.equal(parsedJson.groups[0]!.count, 2);
  assert.equal(parsedJson.groups[0]!.http_only_count, 1);
  assert.equal(parsedJson.cookies[0]!.same_site, 'none');
  assert.equal(parsedJson.cookies[2]!.expires, 1900000000);
  assert.equal(parsedJson.cookies[1]!.expires, undefined);

  const filtered = filterCookiesByDomains(parsedJson.cookies, ['ChatGPT.COM']);
  assert.equal(filtered.length, 2);
  assert.ok(filtered.every((c) => normalizeCookieDomain(c.domain) === 'chatgpt.com'));

  // 2. Playwright storageState ({ cookies: [...] })
  const storageState = JSON.stringify({
    cookies: [
      {
        name: 'SID',
        value: 'xyz',
        url: 'https://gemini.google.com/app',
        path: '/',
        httpOnly: true,
        secure: true,
        sameSite: 'Strict',
      },
    ],
    origins: [],
  });
  const parsedState = parseCookiesText(storageState);
  assert.equal(parsedState.format, 'json');
  assert.equal(parsedState.cookies.length, 1);
  assert.equal(parsedState.cookies[0]!.domain, 'gemini.google.com');
  assert.equal(parsedState.cookies[0]!.same_site, 'strict');

  // 3. Netscape cookies.txt (including #HttpOnly_ prefix)
  const netscape = [
    '# Netscape HTTP Cookie File',
    '# https://curl.se/docs/http-cookies.html',
    '',
    '#HttpOnly_.grok.com\tTRUE\t/\tTRUE\t1900000000\tsso\tsecret=val\twith\ttab',
    'example.org\tFALSE\t/app\tFALSE\t0\tprefs\tcompact',
    'malformed-line-only-two-cols\tfoo',
  ].join('\n');
  const parsedNetscape = parseCookiesText(netscape);
  assert.equal(parsedNetscape.format, 'netscape');
  assert.equal(parsedNetscape.cookies.length, 2);
  assert.equal(parsedNetscape.skipped, 1);
  assert.equal(parsedNetscape.cookies[0]!.http_only, true);
  assert.equal(parsedNetscape.cookies[0]!.domain, '.grok.com');
  assert.equal(parsedNetscape.cookies[0]!.value, 'secret=val\twith\ttab');
  assert.equal(parsedNetscape.cookies[1]!.http_only, false);
  assert.equal(parsedNetscape.cookies[1]!.domain, 'example.org');
  assert.equal(parsedNetscape.cookies[1]!.expires, undefined);
});

test('Native COM bridge token verification and loopback URL checks reject unauthorized requests', async (t) => {
  assert.equal(verifyBridgeToken('a'.repeat(64), 'a'.repeat(64)), true);
  assert.equal(verifyBridgeToken('a'.repeat(64), 'a'.repeat(63) + 'b'), false);
  assert.equal(verifyBridgeToken('a'.repeat(64), 'short'), false);
  assert.equal(verifyBridgeToken('', 'a'.repeat(64)), false);

  assert.equal(nativeBridgePort('http://127.0.0.1:45123'), 45123);
  for (const bad of ['https://127.0.0.1:45123', 'http://example.com:45123', 'http://127.0.0.1:0', 'http://127.0.0.1:45123/v1']) {
    assert.throws(() => nativeBridgePort(bad), { code: 'SCOPE_DENIED' });
  }

  const embeddedRoot = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'crossnode-native-com-auth-'));
  const oldRoot = process.env.CROSSNODE_EMBEDDED_BROWSER_ROOT;
  process.env.CROSSNODE_EMBEDDED_BROWSER_ROOT = embeddedRoot;
  t.after(async () => {
    if (oldRoot === undefined) delete process.env.CROSSNODE_EMBEDDED_BROWSER_ROOT;
    else process.env.CROSSNODE_EMBEDDED_BROWSER_ROOT = oldRoot;
    await fs.rm(embeddedRoot, { recursive: true, force: true });
  });

  const bridge = await startMockNativeComBridge(t, embeddedRoot);

  // Direct call with wrong token -> 403 Forbidden -> SCOPE_DENIED
  const badDriver = new NativeComDriver({
    browserId: 'tab-auth',
    projectId: 'proj-1',
    origin: 'https://example.org',
    nativeUrl: bridge.nativeUrl,
    token: '0'.repeat(64),
    width: 800,
    height: 600,
  });
  await assert.rejects(() => badDriver.refreshState(), { code: 'SCOPE_DENIED' });
  assert.equal(bridge.unauthorizedRequests.length, 1);

  // EmbeddedBrowsers.attachNativeCom rejects mismatched bridge port or target_hint
  const embedded = new EmbeddedBrowsers();
  const prep = await embedded.prepare(null, 'scope-1', 'tab-mismatch', 'named_abc', 'native_com');
  assert.equal(prep.bridge_mode, 'native_com');
  assert.equal(prep.proxy_url, null);
  await assert.rejects(
    () =>
      embedded.attachNativeCom(
        'scope-1',
        'tab-mismatch',
        'named_abc',
        { bridge_mode: 'native_com', native_url: bridge.nativeUrl, target_hint: 'wrong-id' },
        { projectId: 'proj-1', origin: 'https://example.org', width: 800, height: 600 },
      ),
    { code: 'SCOPE_DENIED' },
  );

  // Tampering bridge file token to wrong token -> live auth probe returns 403 -> SCOPE_DENIED
  const prep2 = await embedded.prepare(null, 'scope-1', 'tab-bad-token', 'named_abc2', 'native_com');
  assert.equal(prep2.proxy_url, null);
  await fs.writeFile(
    path.join(embeddedRoot, '.native-com-bridge.json'),
    JSON.stringify({ port: bridge.port, token: 'f'.repeat(64), pid: process.pid }),
    'utf8',
  );
  await assert.rejects(
    () =>
      embedded.attachNativeCom(
        'scope-1',
        'tab-bad-token',
        'named_abc2',
        { bridge_mode: 'native_com', native_url: bridge.nativeUrl, target_hint: 'tab-bad-token' },
        { projectId: 'proj-1', origin: 'https://example.org', width: 800, height: 600 },
      ),
    { code: 'SCOPE_DENIED' },
  );
});

test('Native COM driver delivers full Agent tool parity, 384KB JPEG fallback, persistent named profile, auto-grant screenshot, and clean close', async (t) => {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'crossnode-native-com-e2e-'));
  const embeddedRoot = path.join(dir, 'embedded-profiles');
  const oldRoot = process.env.CROSSNODE_EMBEDDED_BROWSER_ROOT;
  process.env.CROSSNODE_EMBEDDED_BROWSER_ROOT = embeddedRoot;

  const fixture = await createFixture(path.join(dir, 'fixture'));
  const host = await Host.open(fixture.config);
  await host.listen();
  const owner = new WorkbenchServer(host, {
    connectionServiceDirectory: path.join(dir, 'no-connections'),
  });
  owner.backend.teamService.scheduler.ports.availableSlots = () => 0;
  owner.backend.teamService.scheduler.tick = async () => {};

  t.after(async () => {
    if (oldRoot === undefined) delete process.env.CROSSNODE_EMBEDDED_BROWSER_ROOT;
    else process.env.CROSSNODE_EMBEDDED_BROWSER_ROOT = oldRoot;
    await owner.close();
    await host.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 6 });
  });

  const bridge = await startMockNativeComBridge(t, embeddedRoot, { largePng: true });
  const { launch_url } = await owner.listen();
  const login = await fetch(launch_url, { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0];
  await login.body?.cancel();

  const rpc = async (method: string, params: Record<string, unknown>) => {
    const res = await fetch(owner.endpoint + '/api/v1/rpc', {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: owner.endpoint,
        'Content-Type': 'application/json',
        'X-Crossnode-Control': '1',
      },
      body: JSON.stringify({ api_version: '1', request_id: randomUUID(), method, params }),
    });
    const body = (await res.json()) as { ok: boolean; data?: any; error?: { code: string; message: string } };
    if (!body.ok) throw Object.assign(new Error(body.error?.message), { code: body.error?.code });
    return body.data;
  };

  const projectId = host.config.workspace.id;
  await rpc('agent_profiles.create', {
    id: 'meta-profile',
    name: 'Metadata only',
    provider: 'claude',
    node_id: 'local',
    executable: process.execPath,
    web_search: 'disabled',
  });
  await rpc('conversations.create', {
    id: 'native-conv',
    project_id: projectId,
    agent_profile_id: 'meta-profile',
    expected_profile_revision: 1,
  });
  const scope = { project_id: projectId, target: { kind: 'conversation' as const, id: 'native-conv' } };

  // 1. prepare_native defaults to native_com, proxy_url: null, and persistent isolated named profile
  const prepared = await rpc('task_browsers.prepare_native', {
    ...scope,
    id: 'tab-native-1',
    url: 'https://example.org/start',
  });
  assert.equal(prepared.bridge_mode, 'native_com');
  assert.equal(prepared.proxy_url, null);
  assert.ok(prepared.profile_id.startsWith('named_'));
  assert.equal(owner.backend.browsers.daemonStats().proxy, null, 'native_com must not spin up SharedBrowserProxy');

  // Verify the persistent named profile name is NATIVE_WEB_PROFILE and reused across prepares
  const profileRec = owner.backend.browsers.profiles.get(prepared.profile_id);
  assert.equal(profileRec?.name, NATIVE_WEB_PROFILE);
  const preparedSecond = await rpc('task_browsers.prepare_native', {
    ...scope,
    id: 'tab-native-2',
    url: 'https://example.org/second',
  });
  assert.equal(preparedSecond.profile_id, prepared.profile_id);
  owner.backend.browsers.embedded.cancel('tab-native-2');

  // 2. Open tab with Native COM attachment (ZERO Playwright!)
  const opened = await rpc('task_browsers.open', {
    ...scope,
    id: 'tab-native-1',
    url: 'https://example.org/start',
    native: {
      bridge_mode: 'native_com',
      native_url: bridge.nativeUrl,
      target_hint: 'tab-native-1',
    },
    initial_snapshot: false,
  });
  assert.equal(opened.active, true);
  assert.equal(opened.persistent, true);
  assert.equal(opened.profile_name, NATIVE_WEB_PROFILE);
  assert.equal(opened.state.presentation, 'native');
  assert.equal(opened.state.streaming, false);

  // subscribeFrames returns clean no-op unsubscribe
  const unsub = await owner.backend.browsers.subscribeFrames(host, 'tab-native-1', () => {
    assert.fail('native_com must not stream frames');
  });
  await unsub();

  // 3. Issue an Agent grant bound to this conversation to test full Agent MCP tool parity & screenshot auto-grant!
  const sessionId = randomUUID();
  const grant = await rpc('grants.issue', {
    project_id: projectId,
    session_id: sessionId,
    permission_mode: 'full_access',
    full_access_confirmed: true,
    modes: ['read', 'execute'],
    command_profiles: [],
    visual_origins: [],
    approval_tools: [],
  });
  const now = new Date().toISOString();
  owner.backend.db
    .prepare(
      `INSERT INTO conversation_turns(id,conversation_id,key,request_hash,text,status,grant_id,created_at,updated_at)
       VALUES(?,?,?,?,?,'succeeded',?,?,?)`,
    )
    .run(sessionId, 'native-conv', sessionId, 'native-fixture', 'No model', grant.id, now, now);
  const bridgeConfig = JSON.parse(await fs.readFile(grant.bridge_config_file, 'utf8'));
  const agentClient = new BridgeClient(bridgeConfig);
  const callAgent = async (tool: string, args: Record<string, unknown> = {}) =>
    ((await agentClient.call(tool as any, args)) as { data: any }).data;

  await t.test('Agent browser_open uses the desktop profiles and honors explicit isolation', async () => {
    for (const [key, url, name] of [
      ['flow', 'https://labs.google/fx/tools/flow', 'web-ai-hub'],
      ['gemini', 'https://gemini.google.com/app', 'web-ai-hub'],
      ['grok', 'https://grok.com/', 'web-ai-hub'],
      ['general', 'https://example.org/page', 'native-web'],
      ['isolated', 'https://grok.com/', null],
    ] as const) {
      const opened = await callAgent('browser_open', {
        url, idempotency_key: key, ...(name ? {} : { profile_mode: 'ephemeral' }),
      });
      assert.equal(opened.status, 'succeeded', JSON.stringify(opened.error));
      const tab = opened.result;
      assert.equal(tab.state.presentation, 'native');
      assert.equal(tab.profile_name, name);
      const profile = bridge.profiles.get(tab.browser_id);
      if (name) assert.equal(profile, tab.profile_id);
      else assert.match(profile!, /^temporary_/);
      if (name === 'native-web') assert.equal(profile, prepared.profile_id);
      await rpc('task_browsers.close', { ...scope, browser_id: tab.browser_id });
    }
    assert.equal(owner.backend.browsers.daemonStats().proxy, null);
  });

  // Snapshot
  const snap1 = await callAgent('browser_snapshot', { browser_id: 'tab-native-1' });
  assert.equal(snap1.url, 'https://example.org/start');
  assert.equal(snap1.elements.length, 2);
  assert.equal(snap1.elements[0].ref, 'e1');
  assert.match(snap1.tree, /\[ref=e1\]/);

  // Navigate to second page, then history back / forward / reload
  const navNext = await callAgent('browser_navigate', {
    browser_id: 'tab-native-1',
    url: 'https://example.org/dashboard',
    expected_revision: snap1.page_revision,
    idempotency_key: 'nav-dashboard',
  });
  assert.equal(navNext.status, 'succeeded');
  assert.equal(navNext.result.url, 'https://example.org/dashboard');

  const navBack = await owner.backend.browsers.navigate(host, 'tab-native-1', 'back');
  assert.equal(navBack.url, 'https://example.org/start');
  const navFwd = await owner.backend.browsers.navigate(host, 'tab-native-1', 'forward');
  assert.equal(navFwd.url, 'https://example.org/dashboard');
  const navReload = await owner.backend.browsers.navigate(host, 'tab-native-1', 'reload');
  assert.match(navReload.title, /\(reloaded\)/);
  assert.deepEqual(bridge.tabs.get('tab-native-1')!.navOps, ['back', 'forward', 'reload']);

  // Action (click by ref) & Batch (fill + click) -> structured POST /v1/input!
  const actRes = await callAgent('browser_action', {
    browser_id: 'tab-native-1',
    action: 'click',
    ref: 'e1',
    idempotency_key: 'act-click',
  });
  assert.equal(actRes.status, 'succeeded');
  assert.equal(actRes.result.title, 'Clicked Submit');

  const batchRes = await callAgent('browser_batch', {
    browser_id: 'tab-native-1',
    steps: [
      { action: 'fill', ref: 'e2', value: 'Hello Native COM' },
      { action: 'click', ref: 'e1' },
    ],
    idempotency_key: 'act-batch',
  });
  assert.equal(batchRes.status, 'succeeded');
  assert.equal(batchRes.result.batch.succeeded_steps, 2);
  assert.equal(batchRes.result.batch.failed_steps, 0);

  const mockTab = bridge.tabs.get('tab-native-1')!;
  assert.equal(mockTab.inputHistory.length, 3);
  assert.deepEqual(mockTab.inputHistory[0], {
    kind: 'click',
    x: 120,
    y: 80,
    button: 'left',
    click_count: 1,
  });
  assert.deepEqual(mockTab.inputHistory[1], {
    actions: [
      { kind: 'click', x: 240, y: 160, button: 'left', click_count: 1 },
      { kind: 'key', key: 'a', code: 'KeyA', windows_virtual_key_code: 65, modifiers: 2 },
      { kind: 'key', key: 'Backspace', code: 'Backspace', windows_virtual_key_code: 8 },
      { kind: 'insert_text', text: 'Hello Native COM' },
    ],
  });
  assert.deepEqual(mockTab.inputHistory[2], {
    kind: 'click',
    x: 120,
    y: 80,
    button: 'left',
    click_count: 1,
  });
  assert.equal(mockTab.cursorState, 'shown');
  assert.ok(mockTab.cursorEvents.some((e) => e.kind === 'show' && e.label === '点击'));
  assert.ok(mockTab.cursorEvents.some((e) => e.kind === 'show' && e.label === '正在输入…'));

  // Evaluate (sync + async Promise polling!)
  const evalSync = await callAgent('browser_eval', {
    browser_id: 'tab-native-1',
    expression: 'document.title',
    idempotency_key: 'eval-sync',
  });
  assert.equal(evalSync.status, 'succeeded');
  assert.equal(evalSync.result.value, 'Clicked Submit');

  const evalAsync = await callAgent('browser_eval', {
    browser_id: 'tab-native-1',
    expression: 'Promise.resolve(42)',
    await_promise: true,
    idempotency_key: 'eval-async',
  });
  assert.equal(evalAsync.status, 'succeeded');
  assert.equal(evalAsync.result.value, 42);

  // Screenshot with 384KB JPEG fallback + SoM overlay + auto-grant artifact!
  const shot = await callAgent('browser_screenshot', {
    browser_id: 'tab-native-1',
    format: 'auto',
    annotate_refs: true,
  });
  assert.equal(shot.mime_type, 'image/jpeg');
  assert.equal(shot.compressed, true);
  assert.equal(shot.annotate_refs, true);
  assert.equal(bridge.tabs.get('tab-native-1')!.somInjected, false, 'SoM overlay must be cleaned up after screenshot');
  assert.equal(
    bridge.tabs.get('tab-native-1')!.screenshotCalls[0]?.cursorStateAtShot,
    'hidden',
    'Visual agent cursor must be hidden right before CapturePreview screenshot',
  );
  assert.ok(shot.id, 'screenshot must create an artifact');

  // Verify the screenshot artifact was auto-granted to the calling Agent session!
  const readArtifact = await callAgent('artifacts_read', {
    artifact_id: shot.id,
    offset: 0,
    limit: 1024,
    encoding: 'base64',
  });
  assert.ok(Buffer.from(readArtifact.content, 'base64').byteLength > 0);

  // Also verify small PNG format returns image/png
  bridge.tabs.get('tab-native-1')!.largePng = false;
  const pngShot = await callAgent('browser_screenshot', {
    browser_id: 'tab-native-1',
    format: 'auto',
  });
  assert.equal(pngShot.mime_type, 'image/png');
  assert.equal(pngShot.compressed, false);

  // Owner takeover blocks agent eval, returnControl restores agent access, releaseAgent clears session lease
  const ownerTake = await rpc('task_browsers.control', {
    ...scope,
    browser_id: 'tab-native-1',
    owner_id: 'viewer-1',
    action: 'take',
  });
  assert.equal(ownerTake.mode, 'owner');
  assert.equal(
    bridge.tabs.get('tab-native-1')!.cursorState,
    'dismissed',
    'Visual agent cursor must be dismissed on owner takeover',
  );
  const blockedEval = await callAgent('browser_eval', {
    browser_id: 'tab-native-1',
    expression: '1 + 1',
    idempotency_key: 'eval-blocked',
  });
  assert.equal(blockedEval.status, 'failed');
  assert.equal(blockedEval.result.error.code, 'BROWSER_OWNER_CONTROLLED');

  const returned = await rpc('task_browsers.control', {
    ...scope,
    browser_id: 'tab-native-1',
    owner_id: 'viewer-1',
    action: 'return',
    control_epoch: ownerTake.control_epoch,
  });
  assert.equal(returned.mode, 'agent');

  // Re-trigger cursor before browser_release to assert releaseAgent dismisses it cleanly.
  await callAgent('browser_action', {
    browser_id: 'tab-native-1',
    action: 'hover',
    ref: 'e1',
    idempotency_key: 'act-hover-before-release',
  });
  assert.equal(bridge.tabs.get('tab-native-1')!.cursorState, 'shown');
  const released = await callAgent('browser_release', { browser_id: 'tab-native-1' });
  assert.equal(released.controller_session_id, null);
  assert.equal(
    bridge.tabs.get('tab-native-1')!.cursorState,
    'dismissed',
    'Visual agent cursor must be dismissed on browser_release',
  );

  // Clean close calls /v1/close once and NEVER respawns
  const closed = await rpc('task_browsers.close', { ...scope, browser_id: 'tab-native-1' });
  assert.equal(closed.closed, true);
  assert.equal(owner.backend.browsers.live.has('tab-native-1'), false);
  assert.equal(bridge.tabs.get('tab-native-1')!.closed, true);
  assert.equal(bridge.tabs.get('tab-native-1')!.closeCount, 1);
  // Idempotent second close does not respawn or fail
  const closedAgain = await rpc('task_browsers.close', { ...scope, browser_id: 'tab-native-1' });
  assert.equal(closedAgain.closed, true);
  assert.equal(bridge.tabs.get('tab-native-1')!.closeCount, 1);

  // Standalone DatabaseSync + TaskBrowsers unit check: prepareNative with explicit ephemeral stays ephemeral
  const memDb = new DatabaseSync(':memory:');
  t.after(() => memDb.close());
  memDb.exec(`CREATE TABLE conversations(id, project_id, deleted_at);
    INSERT INTO conversations VALUES('c1', '${projectId}', NULL);`);
  const standaloneBrowsers = new Browsers(new Artifacts(memDb), memDb, path.join(dir, 'standalone'));
  const standaloneTasks = new TaskBrowsers(memDb, standaloneBrowsers, new Services(memDb));
  const ephPrep = await standaloneTasks.prepareNative(host, { kind: 'conversation', id: 'c1' }, {
    id: 'eph-tab',
    url: 'https://example.org/',
    profile_mode: 'ephemeral',
  });
  assert.ok(ephPrep.profile_id.startsWith('temporary_'));
  assert.equal(ephPrep.bridge_mode, 'native_com');
  assert.equal(ephPrep.proxy_url, null);
  standaloneBrowsers.embedded.cancel('eph-tab');
  await standaloneBrowsers.closeAll();
});


test('NativeComDriver handles empty initial Source URL without Invalid base URL', async (t) => {
  const { NativeComDriver } = await import('../packages/coordinator/src/browser-native-com.ts');
  const token = 'a'.repeat(64);
  let stateUrl = '';
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/v1/state') {
        res.end(JSON.stringify({ url: stateUrl, title: '', can_go_back: false, can_go_forward: false, loading: false, popup_open: false, popup_url: '' }));
      } else if (req.url === '/v1/navigate') {
        stateUrl = body.url;
        res.end(JSON.stringify({ url: stateUrl, title: 'Loaded', can_go_back: false, can_go_forward: false, loading: false, popup_open: false, popup_url: '' }));
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'not found' }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  const driver = new NativeComDriver({
    browserId: 'tab-empty-url',
    projectId: 'proj-test',
    origin: 'https://example.com',
    nativeUrl: `http://127.0.0.1:${port}`,
    token,
    width: 900,
    height: 700,
  });
  await driver.refreshState();
  assert.equal(driver.currentUrl(), 'about:blank');
  const next = await driver.navigateRaw('https://example.com/login', 5000);
  assert.equal(next.url, 'https://example.com/login');
});

test('NativeComDriver maps press chords and sends structured /v1/input actions for click, dblclick, hover, drag, wheel, fill, type, press with clean 404 fallback', async (t) => {
  // 1. Key chord parsing & modifier bitmask checks
  assert.equal(modifiersToBitmask(['Alt', 'Control', 'Meta', 'Shift']), 15);
  assert.deepEqual(parsePressChordToKeyAction('Enter'), {
    kind: 'key',
    key: 'Enter',
    code: 'Enter',
    windows_virtual_key_code: 13,
    text: '\r',
  });
  assert.deepEqual(parsePressChordToKeyAction('Control+a'), {
    kind: 'key',
    key: 'a',
    code: 'KeyA',
    windows_virtual_key_code: 65,
    modifiers: 2,
  });
  assert.deepEqual(parsePressChordToKeyAction('Ctrl+Shift+Enter'), {
    kind: 'key',
    key: 'Enter',
    code: 'Enter',
    windows_virtual_key_code: 13,
    modifiers: 10,
  });
  assert.deepEqual(parsePressChordToKeyAction('Space'), {
    kind: 'key',
    key: ' ',
    code: 'Space',
    windows_virtual_key_code: 32,
    text: ' ',
  });
  assert.deepEqual(parsePressChordToKeyAction('Alt+ArrowLeft'), {
    kind: 'key',
    key: 'ArrowLeft',
    code: 'ArrowLeft',
    windows_virtual_key_code: 37,
    modifiers: 1,
  });
  assert.deepEqual(parsePressChordToKeyAction('Tab'), {
    kind: 'key',
    key: 'Tab',
    code: 'Tab',
    windows_virtual_key_code: 9,
  });
  assert.deepEqual(parsePressChordToKeyAction('Escape'), {
    kind: 'key',
    key: 'Escape',
    code: 'Escape',
    windows_virtual_key_code: 27,
  });
  assert.deepEqual(parsePressChordToKeyAction('Delete'), {
    kind: 'key',
    key: 'Delete',
    code: 'Delete',
    windows_virtual_key_code: 46,
  });
  assert.deepEqual(parsePressChordToKeyAction('7'), {
    kind: 'key',
    key: '7',
    code: 'Digit7',
    windows_virtual_key_code: 55,
    text: '7',
  });

  // 2. Structured /v1/input calls across all interactive actions
  const embeddedRoot = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'crossnode-native-com-input-'));
  t.after(async () => {
    await fs.rm(embeddedRoot, { recursive: true, force: true });
  });
  const bridge = await startMockNativeComBridge(t, embeddedRoot);
  const driver = new NativeComDriver({
    browserId: 'tab-input',
    projectId: 'proj-input',
    origin: 'https://example.org',
    nativeUrl: bridge.nativeUrl,
    token: bridge.token,
    width: 1000,
    height: 800,
  });
  const noop = () => {};
  driver.observe({ session_id: 'agent-input' });

  await driver.executeStep({ action: 'click', ref: 'e1', button: 'right' }, noop);
  await driver.executeStep({ action: 'dblclick', point: { x: 75, y: 95 } }, noop);
  await driver.executeStep({ action: 'hover', ref: 'e1' }, noop);
  await driver.executeStep({ action: 'drag', selector: '#drag-src', target_selector: '#drag-dst' }, noop);
  await driver.executeStep({ action: 'scroll', delta_x: 10, delta_y: 360 }, noop);
  await driver.executeStep({ action: 'fill', ref: 'e2', value: '蓝猫测试 Flow 0.4.5-k' }, noop);
  await driver.executeStep({ action: 'type', ref: 'e2', value: ' tail' }, noop);
  await driver.executeStep({ action: 'press', value: 'Enter' }, noop);
  await driver.executeStep({ action: 'press', value: 'Control+a' }, noop);

  const tab = bridge.tabs.get('tab-input')!;
  assert.equal(tab.evalHistory.length, 10, 'One evaluation per action plus the drag end cursor');
  for (const script of tab.evalHistory.filter(script => script.includes('function viewportCenter(el)'))) {
    assert.ok(script.includes('__crossnodeAgentCursor'), 'Location and cursor must share one evaluation');
  }
  assert.deepEqual(tab.inputHistory, [
    { kind: 'click', x: 120, y: 80, button: 'right', click_count: 1 },
    { kind: 'click', x: 75, y: 95, button: 'left', click_count: 2 },
    { kind: 'hover', x: 120, y: 80 },
    { kind: 'drag', from_x: 50, from_y: 60, to_x: 350, to_y: 260, steps: 8 },
    { kind: 'wheel', x: 500, y: 400, delta_x: 10, delta_y: 360 },
    {
      actions: [
        { kind: 'click', x: 240, y: 160, button: 'left', click_count: 1 },
        { kind: 'key', key: 'a', code: 'KeyA', windows_virtual_key_code: 65, modifiers: 2 },
        { kind: 'key', key: 'Backspace', code: 'Backspace', windows_virtual_key_code: 8 },
        { kind: 'insert_text', text: '蓝猫测试 Flow 0.4.5-k' },
      ],
    },
    {
      actions: [
        { kind: 'click', x: 240, y: 160, button: 'left', click_count: 1 },
        { kind: 'insert_text', text: ' tail' },
      ],
    },
    { kind: 'key', key: 'Enter', code: 'Enter', windows_virtual_key_code: 13, text: '\r' },
    { kind: 'key', key: 'a', code: 'KeyA', windows_virtual_key_code: 65, modifiers: 2 },
  ]);

  const labels = tab.cursorEvents.filter((e) => e.kind === 'show').map((e) => e.label);
  for (const expectedLabel of ['点击', '双击', '悬停', '拖拽中…', '向下滚动', '正在输入…', '按键']) {
    assert.ok(labels.includes(expectedLabel), `Expected visual cursor label "${expectedLabel}"`);
  }

  // 3. Clean 404 fallback ONLY when /v1/input endpoint itself returns 404 (older mock bridge)
  const legacyBridge = await startMockNativeComBridge(t, embeddedRoot, { disableInputEndpoint: true });
  const legacyDriver = new NativeComDriver({
    browserId: 'tab-legacy',
    projectId: 'proj-legacy',
    origin: 'https://example.org',
    nativeUrl: legacyBridge.nativeUrl,
    token: legacyBridge.token,
    width: 800,
    height: 600,
  });
  await legacyDriver.executeStep({ action: 'click', ref: 'e1' }, noop);
  const legacyTab = legacyBridge.tabs.get('tab-legacy')!;
  assert.equal(legacyTab.inputHistory.length, 0);
  assert.equal(legacyTab.title, 'Clicked Submit', '404 on /v1/input must fall back to legacy DOM action');

  // 4. Closed tab returning 404 "Tab not found" must still reject with BROWSER_CLOSED (not fall back)
  tab.closed = true;
  await assert.rejects(() => driver.executeStep({ action: 'press', value: 'Enter' }, noop), {
    code: 'BROWSER_CLOSED',
  });
});
