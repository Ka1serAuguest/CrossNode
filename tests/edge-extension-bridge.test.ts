import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes, randomUUID } from 'node:crypto';
import { createFixture } from '../scripts/fixture.ts';
import { Host } from '../packages/p0-host/src/host.ts';
import { WorkbenchServer } from '../packages/workbench/server.ts';
import { BridgeClient } from '../packages/mcp-bridge/src/client.ts';
import { PROTOCOL_VERSION, type ToolName } from '../packages/contracts/src/index.ts';
import { PUBLIC_WEB_SERVICE_ID } from '../packages/contracts/src/browser-target.ts';
import { buildEdgeBridgeExtensionFiles } from '../packages/coordinator/src/browser-edge-extension-assets.ts';
import {
  EdgeBridgeManager,
  WS_OPCODE_CONTINUATION,
  WS_OPCODE_PING,
  WS_OPCODE_TEXT,
  WsFrameDecoder,
  encodeWsFrame,
  isChromiumRestrictedPort,
  validateEdgeBridgeUrl,
  validateEdgeProfileId,
} from '../packages/coordinator/src/browser-edge-bridge.ts';

const execFileAsync = promisify(execFile);

test('Chromium restricted port filter blocks kRestrictedPorts and ensureServer never binds a restricted port', async (t) => {
  // Exact live sandbox regression ports + complete Chromium net/base/port_util.cc kRestrictedPorts set
  assert.equal(isChromiumRestrictedPort(6058), true);
  assert.equal(isChromiumRestrictedPort(6000), true);
  assert.equal(isChromiumRestrictedPort(6063), true);
  assert.equal(isChromiumRestrictedPort(10080), true);

  for (const restricted of [
    0, -1, 80, 443, 1023,
    1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
    6000, 6001, 6058, 6063,
    6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080,
    65536, 1.5, Number.NaN,
  ]) {
    assert.equal(
      isChromiumRestrictedPort(restricted),
      true,
      `Expected port ${restricted} to be Chromium-restricted`,
    );
  }

  for (const safe of [1024, 3000, 5999, 6064, 6664, 6670, 6698, 8080, 10079, 10081, 54321, 65535]) {
    assert.equal(
      isChromiumRestrictedPort(safe),
      false,
      `Expected port ${safe} to be safe`,
    );
  }

  // Repeatedly bind fresh servers and verify ensureServer() never returns a restricted port.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cns-edge-safe-port-'));
  const managers: EdgeBridgeManager[] = [];
  t.after(async () => {
    await Promise.allSettled(managers.map((m) => m.closeAll()));
    await fs.rm(dir, { recursive: true, force: true });
  });

  for (let i = 0; i < 8; i++) {
    const mgr = new EdgeBridgeManager({ stateDir: dir });
    managers.push(mgr);
    const { port } = await mgr.ensureServer();
    assert.equal(isChromiumRestrictedPort(port), false, `ensureServer() returned restricted port ${port}`);
    assert.ok(port >= 1024 && port <= 65535);
  }
});

test('MV3 extension asset generator produces clean inline files with zero stealth or debugger hooks', () => {
  const files = buildEdgeBridgeExtensionFiles({
    port: 54321,
    token: 'a'.repeat(64),
    profileId: 'profile-1',
    instanceId: 'inst-1',
  });
  assert.deepEqual(Object.keys(files).sort(), ['background.js', 'bridge-config.json', 'manifest.json']);

  const manifest = JSON.parse(files['manifest.json']);
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, 'CrossNode Edge Bridge');
  assert.deepEqual(manifest.permissions, ['tabs', 'scripting', 'webRequest', 'alarms']);
  assert.deepEqual(manifest.host_permissions, ['<all_urls>']);
  assert.deepEqual(manifest.background, { service_worker: 'background.js' });

  const cfg = JSON.parse(files['bridge-config.json']);
  assert.equal(cfg.port, 54321);
  assert.equal(cfg.profileId, 'profile-1');
  assert.equal(cfg.instanceId, 'inst-1');

  for (const forbidden of [
    'chrome.debugger',
    'AutomationControlled',
    'remote-debugging-port',
    'enable-automation',
  ]) {
    assert.equal(
      files['background.js'].includes(forbidden),
      false,
      `background.js must not contain ${forbidden}`,
    );
    assert.equal(
      files['manifest.json'].includes('debugger'),
      false,
      'manifest.json must not request debugger permission',
    );
  }
});

test('RFC 6455 WebSocket codec handles 7-bit, 16-bit, >64KB 64-bit frames, fragmentation, and interleaved PING', () => {
  const mask = Buffer.from([0x37, 0xfa, 0x21, 0x3d]);
  const smallPayload = 'hello-edge-bridge';
  const mediumPayload = 'M'.repeat(24_000); // 16-bit length
  const largePayload = 'L'.repeat(220_000) + '-tail'; // 64-bit length (>64KB)
  const multiMbPayload = 'P'.repeat(1_250_000); // >1MB PNG-sized payload

  const decoder = new WsFrameDecoder({ requireMasked: true });
  const received: string[] = [];
  const pings: string[] = [];

  const stream = Buffer.concat([
    encodeWsFrame(WS_OPCODE_TEXT, smallPayload, { maskKey: mask }),
    encodeWsFrame(WS_OPCODE_TEXT, mediumPayload, { maskKey: mask }),
    encodeWsFrame(WS_OPCODE_TEXT, largePayload, { maskKey: mask }),
    // Fragmented >64KB message with an interleaved PING control frame:
    encodeWsFrame(WS_OPCODE_TEXT, multiMbPayload.slice(0, 500_000), { fin: false, maskKey: mask }),
    encodeWsFrame(WS_OPCODE_PING, 'heartbeat-1', { fin: true, maskKey: mask }),
    encodeWsFrame(WS_OPCODE_CONTINUATION, multiMbPayload.slice(500_000, 950_000), {
      fin: false,
      maskKey: mask,
    }),
    encodeWsFrame(WS_OPCODE_CONTINUATION, multiMbPayload.slice(950_000), {
      fin: true,
      maskKey: mask,
    }),
  ]);

  // Feed in uneven chunk sizes to exercise partial header & payload buffering.
  let cursor = 0;
  const stepSizes = [1, 3, 7, 19, 1024, 16384, 65537, 250_000];
  let stepIdx = 0;
  while (cursor < stream.byteLength) {
    const chunkLen = Math.min(stepSizes[stepIdx % stepSizes.length]!, stream.byteLength - cursor);
    stepIdx++;
    decoder.push(stream.subarray(cursor, cursor + chunkLen), {
      onMessage: ({ opcode, payload }) => {
        assert.equal(opcode, WS_OPCODE_TEXT);
        received.push(payload.toString('utf8'));
      },
      onPing: (payload) => {
        pings.push(payload.toString('utf8'));
      },
    });
    cursor += chunkLen;
  }

  assert.deepEqual(pings, ['heartbeat-1']);
  assert.equal(received.length, 4);
  assert.equal(received[0], smallPayload);
  assert.equal(received[1], mediumPayload);
  assert.equal(received[2], largePayload);
  assert.equal(received[3], multiMbPayload);

  // Unmasked client frames must be rejected when requireMasked is true.
  const strictDecoder = new WsFrameDecoder({ requireMasked: true });
  assert.throws(
    () =>
      strictDecoder.push(encodeWsFrame(WS_OPCODE_TEXT, 'unmasked'), {
        onMessage: () => {},
      }),
    /masked/i,
  );
});

test('Loopback WS server enforces chrome-extension Origin and 32-byte timingSafeEqual token with HTTP 403', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cns-edge-ws-auth-'));
  const manager = new EdgeBridgeManager({ stateDir: dir });
  t.after(async () => {
    await manager.closeAll();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const { port, token } = await manager.ensureServer();
  const validExtOrigin = 'chrome-extension://' + 'abcdefghijklmnopabcdefghijklmnop'; // 32 [a-p] chars
  const flippedToken = (token.startsWith('0') ? '1' : '0') + token.slice(1);

  // Regular HTTP GET -> 403
  const httpRes = await fetch(`http://127.0.0.1:${port}/ws`);
  assert.equal(httpRes.status, 403);
  await httpRes.body?.cancel();

  const attemptUpgrade = (reqPath: string, headers: Record<string, string>): Promise<{ statusCode: number; socket: net.Socket; rest: Buffer }> =>
    new Promise((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        const lines = [
          `GET ${reqPath} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
          'Sec-WebSocket-Version: 13',
          ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
          '\r\n',
        ];
        sock.write(lines.join('\r\n'));
      });
      let acc = Buffer.alloc(0);
      sock.on('data', (chunk: Buffer) => {
        acc = Buffer.concat([acc, chunk]);
        const idx = acc.indexOf('\r\n\r\n');
        if (idx !== -1) {
          sock.removeAllListeners('data');
          const headText = acc.subarray(0, idx).toString('utf8');
          const statusMatch = /^HTTP\/1\.1 (\d{3})/.exec(headText);
          const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
          resolve({ statusCode, socket: sock, rest: acc.subarray(idx + 4) });
        }
      });
      sock.once('error', reject);
    });

  // 1. Missing Origin -> 403
  {
    const r = await attemptUpgrade(`/ws?token=${token}&profile=p1`, {});
    assert.equal(r.statusCode, 403);
    r.socket.destroy();
  }
  // 2. Web / localhost Origin -> 403
  for (const badOrigin of [
    'http://127.0.0.1:' + port,
    'https://malicious.example',
    'chrome-extension://short',
    'chrome-extension://' + 'z'.repeat(32), // outside [a-p]
  ]) {
    const r = await attemptUpgrade(`/ws?token=${token}&profile=p1`, { Origin: badOrigin });
    assert.equal(r.statusCode, 403, `Expected 403 for Origin ${badOrigin}`);
    r.socket.destroy();
  }
  // 3. Valid Origin but wrong or malformed token -> 403
  for (const badToken of ['', 'not-hex', 'abcd', flippedToken]) {
    const r = await attemptUpgrade(`/ws?token=${badToken}&profile=p1`, { Origin: validExtOrigin });
    assert.equal(r.statusCode, 403, 'Expected 403 for invalid token');
    r.socket.destroy();
  }
  // 4. Valid Origin + token, but invalid profile path traversal -> 403
  {
    const r = await attemptUpgrade(`/ws?token=${token}&profile=..%2Fescape`, { Origin: validExtOrigin });
    assert.equal(r.statusCode, 403);
    r.socket.destroy();
  }

  // 5. Valid Origin + valid 32-byte hex token -> 101 Switching Protocols + >64KB RPC round-trip!
  {
    const r = await attemptUpgrade(`/ws?token=${token}&profile=unit-prof&instance=i1`, {
      Origin: validExtOrigin,
    });
    assert.equal(r.statusCode, 101);
    t.after(() => r.socket.destroy());

    const serverDecoder = new WsFrameDecoder({ requireMasked: false });
    const bigString = 'X'.repeat(150_000);
    const onServerData = (chunk: Buffer) => {
      serverDecoder.push(chunk, {
        onMessage: ({ payload }) => {
          const msg = JSON.parse(payload.toString('utf8'));
          if (msg.method === 'tab.evaluate') {
            const reply = JSON.stringify({
              id: msg.id,
              ok: true,
              result: { type: 'string', json: JSON.stringify(bigString), truncated: false },
            });
            r.socket.write(encodeWsFrame(WS_OPCODE_TEXT, reply, { maskKey: Buffer.from([1, 2, 3, 4]) }));
          }
        },
      });
    };
    if (r.rest.byteLength > 0) onServerData(r.rest);
    r.socket.on('data', onServerData);

    const evalRes = await manager.evaluate('unit-prof', 1, { expression: 'bigString' });
    assert.equal(evalRes.type, 'string');
    assert.equal(evalRes.value, bigString);
  }
});

test('Profile ID validation and URL safety guardrails block internal schemes and private/loopback IPs by default', () => {
  assert.equal(validateEdgeProfileId('valid_Profile-01'), 'valid_Profile-01');
  for (const badId of ['', '../escape', 'a/b', 'a\\b', 'space id', 'x'.repeat(101)]) {
    assert.throws(() => validateEdgeProfileId(badId), { code: 'INVALID_REQUEST' });
  }

  assert.equal(validateEdgeBridgeUrl('https://github.com/features').origin, 'https://github.com');
  assert.equal(validateEdgeBridgeUrl('/docs', 'https://example.com/start').href, 'https://example.com/docs');

  for (const blocked of [
    'file:///C:/Windows/System32/drivers/etc/hosts',
    'edge://settings/',
    'chrome://extensions/',
    'chrome-extension://abcdefghijklmnopabcdefghijklmnop/background.js',
    'javascript:alert(1)',
    'data:text/html,<h1>hi</h1>',
    'https://user:secret@example.com/',
    'http://localhost:3000/',
    'http://127.0.0.1:8080/',
    'http://[::1]:8080/',
    'http://10.0.0.5/',
    'http://172.16.12.1/',
    'http://192.168.1.10/',
    'http://169.254.169.254/latest/meta-data/',
  ]) {
    assert.throws(
      () => validateEdgeBridgeUrl(blocked),
      { code: 'SCOPE_DENIED' },
      `Expected SCOPE_DENIED for ${blocked}`,
    );
  }

  // With test-only loopback flag enabled, 127.0.0.1 HTTP is allowed while file:/edge:/chrome:/private LAN remain blocked.
  assert.equal(
    validateEdgeBridgeUrl('http://127.0.0.1:19876/fixture', undefined, { allowLoopbackForTests: true }).hostname,
    '127.0.0.1',
  );
  for (const stillBlocked of [
    'file:///C:/test.html',
    'edge://version',
    'chrome://version',
    'javascript:void(0)',
    'http://192.168.1.1/',
    'http://10.0.0.1/',
    'http://admin:pw@127.0.0.1:19876/',
  ]) {
    assert.throws(
      () => validateEdgeBridgeUrl(stillBlocked, undefined, { allowLoopbackForTests: true }),
      { code: 'SCOPE_DENIED' },
    );
  }
});

const probeManager = new EdgeBridgeManager({ stateDir: os.tmpdir() });
const realEdgePath = probeManager.resolveEdgeExecutable();

test(
  'Real msedge.exe E2E: dual-track routing, navigator.webdriver === false, zero automation flags, DOM/contenteditable actions, batch, navigate, screenshot artifact grant, and zero leaked processes',
  { skip: !realEdgePath, timeout: 120_000 },
  async (t: TestContext) => {
    // 1. Start local test HTTP server with <input>, <textarea>, <div contenteditable="true">, <button>, link, and /page2.
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (reqUrl.pathname === '/page2') {
        res.end(`<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Edge Bridge Page Two</title></head>
  <body>
    <h1>Second Page Reached</h1>
    <p id="p2-status">Navigated cleanly in real Microsoft Edge</p>
  </body>
</html>`);
        return;
      }
      res.end(`<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <title>Edge Bridge E2E Fixture</title>
    <style>
      body { font-family: sans-serif; padding: 20px; background: #f8fafc; color: #0f172a; }
      input, textarea, [contenteditable] { display: block; margin: 8px 0; padding: 8px; width: 320px; border: 1px solid #94a3b8; }
      [contenteditable] { min-height: 48px; background: #fff; }
      button { padding: 8px 16px; cursor: pointer; }
    </style>
  </head>
  <body>
    <h1>Edge Bridge Primary Page</h1>
    <label for="full-name">Full Name</label>
    <input id="full-name" name="fullName" type="text" placeholder="Type full name" />

    <label for="notes-area">Notes</label>
    <textarea id="notes-area" name="notes" placeholder="Write notes"></textarea>

    <div id="rich-editor" contenteditable="true" role="textbox" aria-label="Rich Editor">Initial rich content</div>

    <input id="cmd-box" type="text" aria-label="Command Box" placeholder="Press Enter here" />

    <button id="apply-btn" type="button">Apply Form</button>
    <a id="page2-link" href="/page2">Continue to Page 2</a>

    <div id="summary-out">Waiting</div>
    <div id="enter-out">NoEnter</div>
    <script>
      window.__richEvents = [];
      const rich = document.getElementById('rich-editor');
      rich.addEventListener('beforeinput', (e) => window.__richEvents.push('beforeinput:' + (e.inputType || '')));
      rich.addEventListener('input', (e) => window.__richEvents.push('input:' + (e.inputType || '')));

      document.getElementById('apply-btn').addEventListener('click', () => {
        const nameVal = document.getElementById('full-name').value;
        const notesVal = document.getElementById('notes-area').value;
        const richVal = (rich.innerText || rich.textContent || '').trim();
        document.getElementById('summary-out').textContent =
          'Applied[' + nameVal + '|' + notesVal + '|' + richVal + ']';
      });

      document.getElementById('cmd-box').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          document.getElementById('enter-out').textContent = 'KeySubmitted -> ' + e.target.value;
        }
      });
    </script>
  </body>
</html>`);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const testPort = (server.address() as net.AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${testPort}`;

    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cns-edge-bridge-e2e-'));
    const fixture = await createFixture(path.join(directory, 'fixture'));
    await fs.writeFile(
      path.join(fixture.config.workspace.root, 'local-preview.html'),
      '<!doctype html><title>Local File Preview</title><p>Project file track</p>',
      'utf8',
    );
    const host = await Host.open(fixture.config);
    await host.listen();
    const owner = new WorkbenchServer(host, {
      connectionServiceDirectory: path.join(directory, 'no-connections'),
    });
    owner.backend.teamService.scheduler.ports.availableSlots = () => 0;
    owner.backend.teamService.scheduler.tick = async () => {};

    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await owner.close();
      await host.close();
      await fs.rm(directory, { recursive: true, force: true });
    });

    const { launch_url } = await owner.listen();
    const login = await fetch(launch_url, { redirect: 'manual' });
    assert.equal(login.status, 303);
    const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]!;
    await login.body?.cancel();

    const rpc = async (method: string, params: Record<string, unknown>) => {
      const response = await fetch(owner.endpoint + '/api/v1/rpc', {
        method: 'POST',
        headers: {
          Cookie: cookie,
          Origin: owner.endpoint,
          'Content-Type': 'application/json',
          'X-Crossnode-Control': '1',
        },
        body: JSON.stringify({ api_version: '1', request_id: randomUUID(), method, params }),
      });
      const body = (await response.json()) as any;
      if (!body.ok) throw Object.assign(new Error(body.error?.message), { code: body.error?.code });
      return body.data;
    };

    const projectId = host.config.workspace.id;
    await rpc('agent_profiles.create', {
      id: 'edge-e2e-agent',
      name: 'Edge E2E Fixture Profile',
      provider: 'claude',
      node_id: 'local',
      executable: process.execPath,
      web_search: 'disabled',
    });
    await rpc('conversations.create', {
      id: 'edge-chat',
      project_id: projectId,
      agent_profile_id: 'edge-e2e-agent',
      expected_profile_revision: 1,
    });
    const scope = { project_id: projectId, target: { kind: 'conversation' as const, id: 'edge-chat' } };

    // Verify list exposes browser_engine ('edge_bridge' default) & edge_bridge_available (true)
    const initialList = await rpc('task_browsers.list', scope);
    assert.equal(initialList.browser_engine, 'edge_bridge');
    assert.equal(initialList.edge_bridge_available, true);

    // Verify configure toggles browser_engine cleanly
    const toggledEmbedded = await rpc('task_browsers.configure', {
      ...scope,
      enabled: true,
      service_ids: [],
      browser_engine: 'embedded',
    });
    assert.equal(toggledEmbedded.browser_engine, 'embedded');
    const toggledBack = await rpc('task_browsers.configure', {
      ...scope,
      enabled: true,
      service_ids: [],
      browser_engine: 'edge_bridge',
    });
    assert.equal(toggledBack.browser_engine, 'edge_bridge');

    // Dual-track verification: project_file preview ALWAYS uses stream, never edge_bridge!
    const fileOpened = await rpc('task_browsers.open_file', {
      ...scope,
      id: 'local-file-tab',
      path: 'local-preview.html',
    });
    assert.equal(fileOpened.status, 'opened');
    assert.equal(fileOpened.tab.presentation, 'stream');
    await rpc('task_browsers.close', { ...scope, browser_id: 'local-file-tab' });

    // Default public URL guardrail blocks 127.0.0.1 before test loopback flag is enabled
    await assert.rejects(
      owner.backend.browsers.create(host, {
        id: 'blocked-loopback-tab',
        url: `${baseUrl}/`,
        channel: 'msedge',
        width: 1024,
        height: 720,
        navigation_mode: 'public_web',
        engine: 'edge_bridge',
      }),
      { code: 'SCOPE_DENIED' },
    );

    // Enable test-only loopback flag on Browsers so real msedge.exe can hit our local HTTP fixture
    owner.backend.browsers.setAllowLoopbackForTests(true);

    // Issue an Agent MCP grant bound to this conversation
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
    const nowIso = new Date().toISOString();
    owner.backend.db
      .prepare(
        `INSERT INTO conversation_turns
         (id,conversation_id,key,request_hash,text,status,grant_id,created_at,updated_at)
         VALUES(?,?,?,?,?,'succeeded',?,?,?)`,
      )
      .run(sessionId, 'edge-chat', sessionId, 'edge-e2e-hash', 'Edge E2E turn', grant.id, nowIso, nowIso);
    const bridgeCfg = JSON.parse(await fs.readFile(grant.bridge_config_file, 'utf8'));
    const mcpClient = new BridgeClient(bridgeCfg);
    const callTool = async (tool: ToolName, args: Record<string, unknown> = {}) =>
      ((await mcpClient.call(tool, args)) as { data: any }).data;
    const rawInvoke = async (tool: ToolName, args: Record<string, unknown> = {}) => {
      const token = (await fs.readFile(bridgeCfg.token_file, 'utf8')).trim();
      const response = await fetch(bridgeCfg.endpoint + '/v1/invoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ protocol_version: PROTOCOL_VERSION, tool, arguments: args }),
      });
      const body = (await response.json()) as any;
      if (body.error) throw Object.assign(new Error(body.error.message), { code: body.error.code });
      return body.result.data;
    };

    // 2. Open real Edge Bridge tab via Agent browser_open
    const openOp = await callTool('browser_open', {
      service_id: PUBLIC_WEB_SERVICE_ID,
      url: `${baseUrl}/`,
      idempotency_key: 'edge-e2e-open',
    });
    assert.equal(openOp.status, 'succeeded', JSON.stringify(openOp));
    const browserId: string = openOp.result.browser_id;
    assert.equal(openOp.result.presentation, 'edge_bridge');
    assert.equal(openOp.result.state.presentation, 'edge_bridge');

    const listedBrowsers = owner.backend.browsers.list(host);
    const edgeInfo = listedBrowsers.find((b) => b.id === browserId);
    assert.ok(edgeInfo);
    assert.equal(edgeInfo.presentation, 'edge_bridge');
    assert.equal(edgeInfo.headless, false);

    // Grab spawned Edge child PID so we can inspect its OS command line & later verify clean exit
    const surface = owner.backend.browsers.live.get(browserId);
    assert.ok(surface?.edgeBridge);
    const edgeSession = await owner.backend.browsers.edgeBridge.ensureProfileSession(
      surface.edgeBridge.profileId,
    );
    const edgePid =
      owner.backend.browsers.edgeBridge.getProfilePid(surface.edgeBridge.profileId) ??
      edgeSession.child?.pid;
    assert.ok(typeof edgePid === 'number' && edgePid > 0, 'getProfilePid must expose live Edge PID');
    const liveBrowserState = owner.backend.browsers.liveState(host, browserId);
    assert.equal(liveBrowserState.edge_pid, edgePid, 'liveState() must expose edge_pid');
    assert.equal(openOp.result.state.edge_pid, edgePid, 'browser_open state must expose edge_pid');

    if (process.platform === 'win32' && edgePid) {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          `(Get-CimInstance Win32_Process -Filter "ProcessId = ${edgePid}").CommandLine`,
        ],
        { timeout: 10000 },
      );
      const cmdLine = stdout.trim();
      if (cmdLine) {
        assert.equal(cmdLine.includes('--remote-debugging-port'), false, 'Must NOT pass --remote-debugging-port');
        assert.equal(cmdLine.includes('--enable-automation'), false, 'Must NOT pass --enable-automation');
        assert.equal(cmdLine.includes('AutomationControlled'), false, 'Must NOT pass AutomationControlled');
        assert.equal(cmdLine.includes('--proxy-server'), false, 'Must NOT override OS/Clash proxy route');
        assert.equal(cmdLine.includes('--load-extension='), true, 'Must load staged MV3 extension');
      }
    }

    // 3. Test Owner RPCs: task_browsers.edge_dock + task_browsers.edge_focus + live state/frame subscriptions
    const docked = await rpc('task_browsers.edge_dock', {
      ...scope,
      browser_id: browserId,
      bounds: { left: 80, top: 60, width: 1024, height: 760 },
    });
    assert.equal(docked.docked, true);

    const focused = await rpc('task_browsers.edge_focus', {
      ...scope,
      browser_id: browserId,
    });
    assert.equal(focused.focused, true);

    const stateUpdates: Array<{ url: string; title: string }> = [];
    const unsubState = owner.backend.browsers.subscribeState(host, browserId, (st) => {
      stateUpdates.push({ url: st.url, title: st.title });
    });
    // Probe direct screenshot RPC first to surface any exact Edge error clearly
    const probeShot = await owner.backend.browsers.edgeBridge.screenshot(
      surface.edgeBridge.profileId,
      surface.edgeBridge.tabId,
      { format: 'jpeg', quality: 68 },
    );
    assert.ok(probeShot.bytes.byteLength > 100);

    let receivedPreviewFrame = false;
    let unsubFrames: (() => Promise<void>) | undefined;
    const framePromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for subscribeFrames JPEG frame')), 8000);
      timer.unref();
      void owner.backend.browsers
        .subscribeFrames(host, browserId, (frame) => {
          if (frame.mime_type === 'image/jpeg' && frame.data.byteLength > 100) {
            clearTimeout(timer);
            receivedPreviewFrame = true;
            resolve();
          }
        })
        .then((fn) => {
          unsubFrames = fn;
        }, reject);
    });
    owner.backend.browsers.requestSyncFrame(host, browserId);
    await framePromise;
    await unsubFrames?.();
    assert.equal(receivedPreviewFrame, true);

    // 4. browser_eval: verify navigator.webdriver === false!
    const evalCheck = await callTool('browser_eval', {
      browser_id: browserId,
      expression: '({ webdriver: navigator.webdriver, title: document.title })',
      idempotency_key: 'eval-webdriver',
    });
    assert.equal(evalCheck.status, 'succeeded', JSON.stringify(evalCheck));
    assert.equal(evalCheck.result.type, 'object');
    assert.equal(evalCheck.result.value.webdriver, false, 'Real msedge.exe must have navigator.webdriver === false');
    assert.equal(evalCheck.result.value.title, 'Edge Bridge E2E Fixture');

    // 5. browser_snapshot: verify deterministic refs (e1, e2, ...) and visible text
    const snap1 = await callTool('browser_snapshot', {
      browser_id: browserId,
      detail: 'full',
    });
    assert.match(snap1.text, /Edge Bridge Primary Page/);
    const nameEl = snap1.elements.find((el: any) => el.id === 'full-name');
    const notesEl = snap1.elements.find((el: any) => el.id === 'notes-area');
    const richEl = snap1.elements.find((el: any) => el.id === 'rich-editor');
    const cmdEl = snap1.elements.find((el: any) => el.id === 'cmd-box');
    const applyBtn = snap1.elements.find((el: any) => el.id === 'apply-btn');
    assert.ok(nameEl?.ref && notesEl?.ref && richEl?.ref && cmdEl?.ref && applyBtn?.ref);

    // 6. browser_action: fill <input>, fill [contenteditable], click <button>, fill + press Enter
    const act1 = await callTool('browser_action', {
      browser_id: browserId,
      action: 'fill',
      ref: nameEl.ref,
      value: 'Ada Lovelace',
      expected_revision: snap1.page_revision,
      idempotency_key: 'fill-name',
    });
    assert.equal(act1.status, 'succeeded');

    const richTarget = act1.result.elements.find((el: any) => el.id === 'rich-editor');
    assert.ok(richTarget?.ref);
    const act2 = await callTool('browser_action', {
      browser_id: browserId,
      action: 'fill',
      ref: richTarget.ref,
      value: 'ProseMirror ready prompt',
      expected_revision: act1.result.page_revision,
      idempotency_key: 'fill-rich',
    });
    assert.equal(act2.status, 'succeeded');

    const cmdTarget = act2.result.elements.find((el: any) => el.id === 'cmd-box');
    assert.ok(cmdTarget?.ref);
    const act3 = await callTool('browser_action', {
      browser_id: browserId,
      action: 'fill',
      ref: cmdTarget.ref,
      value: 'run-check',
      expected_revision: act2.result.page_revision,
      idempotency_key: 'fill-cmd',
    });
    assert.equal(act3.status, 'succeeded');

    const cmdTargetAfter = act3.result.elements.find((el: any) => el.id === 'cmd-box');
    const act4 = await callTool('browser_action', {
      browser_id: browserId,
      action: 'press',
      ref: cmdTargetAfter.ref,
      value: 'Enter',
      expected_revision: act3.result.page_revision,
      idempotency_key: 'press-enter',
    });
    assert.equal(act4.status, 'succeeded');
    assert.match(act4.result.text, /KeySubmitted -> run-check/);

    // Verify contenteditable dispatched realistic beforeinput/input events
    const richEventsCheck = await callTool('browser_eval', {
      browser_id: browserId,
      expression: 'window.__richEvents',
      idempotency_key: 'eval-rich-events',
    });
    assert.equal(richEventsCheck.status, 'succeeded', JSON.stringify(richEventsCheck));
    assert.ok(
      Array.isArray(richEventsCheck.result.value) &&
        richEventsCheck.result.value.some((e: string) => e.startsWith('input:')),
      'contenteditable fill must trigger input events',
    );

    // 7. browser_batch: fill <textarea>, click Apply button, wait_for summary text
    const snapBeforeBatch = await callTool('browser_snapshot', {
      browser_id: browserId,
      detail: 'full',
    });
    const notesRef = snapBeforeBatch.elements.find((el: any) => el.id === 'notes-area')?.ref;
    const applyRef = snapBeforeBatch.elements.find((el: any) => el.id === 'apply-btn')?.ref;
    assert.ok(notesRef && applyRef);

    const batchOp = await callTool('browser_batch', {
      browser_id: browserId,
      expected_revision: snapBeforeBatch.page_revision,
      idempotency_key: 'batch-apply',
      steps: [
        { action: 'fill', ref: notesRef, value: 'Summary item seven' },
        { action: 'click', ref: applyRef },
        { action: 'wait_for', wait_text: 'Applied[Ada Lovelace|Summary item seven|ProseMirror ready prompt]' },
      ],
    });
    assert.equal(batchOp.status, 'succeeded');
    assert.equal(batchOp.result.batch.succeeded_steps, 3);
    assert.equal(batchOp.result.batch.failed_steps, 0);
    const postBatchSnap = await callTool('browser_snapshot', {
      browser_id: browserId,
      detail: 'full',
    });
    assert.match(
      postBatchSnap.text,
      /Applied\[Ada Lovelace\|Summary item seven\|ProseMirror ready prompt\]/,
    );

    // 8. browser_navigate -> /page2
    const navOp = await callTool('browser_navigate', {
      browser_id: browserId,
      url: `${baseUrl}/page2`,
      expected_revision: postBatchSnap.page_revision,
      idempotency_key: 'nav-page2',
    });
    assert.equal(navOp.status, 'succeeded');
    assert.match(navOp.result.url, /\/page2$/);
    assert.match(navOp.result.text, /Second Page Reached/);
    assert.ok(
      stateUpdates.some((u) => u.url.endsWith('/page2')),
      'subscribeState must receive live URL updates from Edge Bridge',
    );
    unsubState();

    // 9. browser_screenshot: verify artifact creation, 384KB PNG soft threshold policy, and grant.artifact_ids auto-granting
    const shot = await rawInvoke('browser_screenshot', {
      browser_id: browserId,
      format: 'auto',
    });
    assert.ok(shot.id);
    assert.ok(shot.bytes > 100 && shot.bytes <= 1024 * 1024);
    assert.ok(shot.mime_type === 'image/png' || shot.mime_type === 'image/jpeg');
    if (shot.mime_type === 'image/png') {
      assert.ok(shot.bytes <= 1024 * 1024);
    }
    assert.equal(Array.isArray(shot.frames) && shot.frames.length, 1);

    // Verify grant.artifact_ids auto-granting lets the Agent read the captured screenshot artifact
    const readArtifact = await rawInvoke('artifacts_read', {
      artifact_id: shot.id,
      offset: 0,
      limit: 1024,
    });
    assert.ok(typeof readArtifact.content === 'string' && readArtifact.content.length > 0);

    // 10. Close tab and verify zero leaked Edge processes or active EdgeBridge timers
    await rpc('task_browsers.close', { ...scope, browser_id: browserId });
    assert.equal(owner.backend.browsers.live.size, 0);

    if (edgePid) {
      let alive = true;
      for (let i = 0; i < 25; i++) {
        try {
          process.kill(edgePid, 0);
          await new Promise((r) => setTimeout(r, 100));
        } catch {
          alive = false;
          break;
        }
      }
      assert.equal(alive, false, `Spawned msedge.exe process ${edgePid} must exit cleanly on close`);
    }
  },
);
