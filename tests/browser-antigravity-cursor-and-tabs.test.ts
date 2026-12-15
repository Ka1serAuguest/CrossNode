import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { EmbeddedBrowsers } from '../packages/coordinator/src/browser-embedded.ts';
import { NativeComDriver } from '../packages/coordinator/src/browser-native-com.ts';
import { TaskBrowsers } from '../packages/coordinator/src/task-browsers.ts';
import { inferUploadMimeType } from '../packages/p0-host/src/browser-upload.ts';
import { Files } from '../packages/p0-host/src/files.ts';

test('EmbeddedBrowsers.isNativeComAvailable retries transient cold-start health failures', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'crossnode-native-health-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let attempts = 0;
  const token = 't'.repeat(48);
  const server = createServer((req, res) => {
    attempts++;
    assert.equal(req.url, '/v1/health');
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    if (attempts === 1) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  await writeFile(
    path.join(root, '.native-com-bridge.json'),
    JSON.stringify({ port: addr.port, token }),
    'utf8',
  );
  const prevRoot = process.env.CROSSNODE_EMBEDDED_BROWSER_ROOT;
  process.env.CROSSNODE_EMBEDDED_BROWSER_ROOT = root;
  t.after(() => {
    if (prevRoot === undefined) delete process.env.CROSSNODE_EMBEDDED_BROWSER_ROOT;
    else process.env.CROSSNODE_EMBEDDED_BROWSER_ROOT = prevRoot;
  });
  const embedded = new EmbeddedBrowsers();
  const available = await embedded.isNativeComAvailable();
  assert.equal(available, true);
  assert.equal(attempts, 2);
});

test('NativeComDriver re-injects thinking cursor on redirect and load completion and stops keepalive on close', async () => {
  const driver = new NativeComDriver({
    browserId: 'tab-cursor',
    projectId: 'proj-1',
    origin: 'https://gemini.google.com',
    nativeUrl: 'http://127.0.0.1:1234',
    token: 't'.repeat(32),
    width: 1280,
    height: 800,
  });
  const scripts: string[] = [];
  driver.evalRaw = async <T>(script: string) => {
    scripts.push(script);
    return { glideMs: 0 } as T;
  };
  (driver as unknown as { postBridge: () => Promise<unknown> }).postBridge = async () => ({ ok: true });
  driver.observe({ session_id: 'sess-1', label: 'Gemini' });
  await driver.showVisualCursor({ mode: 'reading', label: '正在打开网页…' });
  const initialCount = scripts.length;
  assert.ok(initialCount >= 1);
  // Simulate redirect from / to /app while loading
  (driver as unknown as { applyBridgeState: (s: Record<string, unknown>) => void }).applyBridgeState({
    url: 'https://gemini.google.com/app',
    loading: true,
    document_id: 2,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(scripts.length > initialCount, 'expected cursor re-injection on redirect');
  const afterRedirectCount = scripts.length;
  // Simulate loading completing (true -> false)
  (driver as unknown as { applyBridgeState: (s: Record<string, unknown>) => void }).applyBridgeState({
    loading: false,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(scripts.length > afterRedirectCount, 'expected cursor re-injection after load finishes');
  assert.ok(scripts.at(-1)?.includes('思考中'));
  await driver.close();
  assert.equal((driver as unknown as { cursorKeepaliveTimer?: unknown }).cursorKeepaliveTimer, undefined);
});

test('TaskBrowsers.agentList folds closed_after_restart and inactive tabs into closed_tabs_count', () => {
  const fake = Object.create(TaskBrowsers.prototype) as TaskBrowsers;
  const sampleTabs = [
    { browser_id: 'b-active', active: true, status: 'open', source: 'web' },
    { browser_id: 'b-creating', active: false, status: 'creating', source: 'web' },
    { browser_id: 'b-restart', active: false, status: 'closed_after_restart', source: 'web' },
    { browser_id: 'b-failed', active: false, status: 'failed', source: 'web' },
    { browser_id: 'b-closed', active: false, status: 'closed', source: 'web' },
  ];
  Object.assign(fake as unknown as Record<string, unknown>, {
    targetForGrant: () => ({ kind: 'conversation' as const, id: 'c1' }),
    settings: () => ({ enabled: true, autoOpen: true, webEnabled: false, somAnnotateDefault: false }),
    list: () => ({
      auto_open: true,
      web_enabled: false,
      som_annotate_default: false,
      tabs: sampleTabs,
      services: [],
    }),
    allowedWeb: () => false,
    canAccess: () => true,
    allowedService: () => true,
  });
  const host = { config: { workspace: { id: 'p1' }, node_id: 'local' } } as unknown as Parameters<TaskBrowsers['agentList']>[0];
  const grant = { modes: ['read', 'execute'] } as unknown as Parameters<TaskBrowsers['agentList']>[1];

  const compact = fake.agentList(host, grant, { include_closed: false });
  assert.deepEqual(compact.tabs.map((tab) => tab.browser_id), ['b-active', 'b-creating']);
  assert.equal(compact.closed_tabs_count, 3);

  const full = fake.agentList(host, grant, { include_closed: true });
  assert.equal(full.tabs.length, 5);
  assert.equal(full.closed_tabs_count, 3);
});

test('inferUploadMimeType maps TypeScript and code files to text/plain instead of video/mp2t', () => {
  for (const file of ['app.ts', 'view.tsx', 'mod.mts', 'cjs.cts', 'script.py', 'main.rs', 'config.yaml', 'query.sql']) {
    assert.equal(inferUploadMimeType(file), 'text/plain', `expected text/plain for ${file}`);
  }
  assert.equal(inferUploadMimeType('clip.mp4'), 'video/mp4');
});

test('NativeComDriver saves delayed SPA downloads within bounded grace window, cleans staged temp file, and revokes on release', async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'cn-grace-dl-ws-'));
  const browserId = 'tab-grace-' + Date.now();
  const stageDir = path.join(tmpdir(), 'crossnode-webview-downloads', browserId);
  t.after(async () => {
    await rm(workspace, { recursive: true, force: true });
    await rm(stageDir, { recursive: true, force: true });
  });
  await mkdir(stageDir, { recursive: true });
  const staged1 = path.join(stageDir, 'dl1-render.png');
  const staged2 = path.join(stageDir, 'dl2-late.png');
  await writeFile(staged1, 'image-bytes-1');
  await writeFile(staged2, 'image-bytes-2');
  const files = await Files.open(workspace);

  const downloads: Array<Record<string, unknown>> = [];
  const driver = new NativeComDriver({
    browserId,
    projectId: 'proj-grace',
    origin: 'https://labs.google',
    nativeUrl: 'http://127.0.0.1:1234',
    token: 't'.repeat(32),
    width: 1280,
    height: 800,
  });
  (driver as unknown as { postBridge: (p: string) => Promise<unknown> }).postBridge = async (p: string) => {
    if (p === '/v1/diagnostics') return { failed_requests: [], downloads: [...downloads], active: [] };
    return { ok: true };
  };
  driver.evalRaw = async <T>() => null as T;

  const actor = { session_id: 'sess-grace', label: 'Gemini' };
  await driver.runAction(actor, async (epoch) => {
    const check = () => driver.assertAgentControl(actor, epoch);
    await driver.withDownloadCapture(async () => files, check, async () => {
      // Simulate SPA async fetch: no download fires during click itself
    });
  });

  // Delayed blob: download completes after withDownloadCapture returned
  downloads.push({
    seq: 1,
    id: 'dl1',
    filename: 'render.png',
    path: staged1,
    url: 'blob:https://labs.google/abc',
    total_bytes: 13,
    state: 'completed',
    at: Date.now(),
  });
  const afterGrace = await driver.collectDiagnostics();
  assert.equal(afterGrace.downloads?.[0]?.status, 'saved');
  assert.ok(afterGrace.downloads?.[0]?.saved_path?.startsWith('crossnode-downloads/'));
  assert.equal(await readFile(path.join(workspace, afterGrace.downloads![0]!.saved_path!), 'utf8'), 'image-bytes-1');
  // Staged temp file must be unlinked after saving
  await assert.rejects(() => access(staged1));

  // Releasing the agent immediately revokes the grace window
  await driver.releaseAgent('sess-grace');
  downloads.push({
    seq: 2,
    id: 'dl2',
    filename: 'late.png',
    path: staged2,
    url: 'blob:https://labs.google/def',
    total_bytes: 13,
    state: 'completed',
    at: Date.now(),
  });
  const afterRelease = await driver.collectDiagnostics(afterGrace.next_diag_seq);
  assert.equal(afterRelease.downloads?.[0]?.status, 'denied');
  // Denied completed temp file outside capture is also cleaned up
  await assert.rejects(() => access(staged2));
});

test('NativeComDriver saves delayed download whose item.at fell within 20s even if polled after 20s, and denies late item.at', async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'cn-grace-ts-ws-'));
  const browserId = 'tab-grace-ts-' + Date.now();
  const stageDir = path.join(tmpdir(), 'crossnode-webview-downloads', browserId);
  t.after(async () => {
    await rm(workspace, { recursive: true, force: true });
    await rm(stageDir, { recursive: true, force: true });
  });
  await mkdir(stageDir, { recursive: true });
  const stagedEarly = path.join(stageDir, 'dl-early-ok.png');
  const stagedLate = path.join(stageDir, 'dl-late-deny.png');
  await writeFile(stagedEarly, 'early-bytes');
  await writeFile(stagedLate, 'late-bytes');
  const files = await Files.open(workspace);

  const downloads: Array<Record<string, unknown>> = [];
  const driver = new NativeComDriver({
    browserId,
    projectId: 'proj-grace-ts',
    origin: 'https://labs.google',
    nativeUrl: 'http://127.0.0.1:1234',
    token: 't'.repeat(32),
    width: 1280,
    height: 800,
  });
  (driver as unknown as { postBridge: (p: string) => Promise<unknown> }).postBridge = async (p: string) => {
    if (p === '/v1/diagnostics') return { failed_requests: [], downloads: [...downloads], active: [] };
    return { ok: true };
  };
  driver.evalRaw = async <T>() => null as T;

  const actor = { session_id: 'sess-grace-ts', label: 'Gemini' };
  await driver.runAction(actor, async (epoch) => {
    const check = () => driver.assertAgentControl(actor, epoch);
    await driver.withDownloadCapture(async () => files, check, async () => {});
  });

  const grace = (driver as unknown as { recentDownloadAuthority?: { expiresAt: number; retainUntil: number } }).recentDownloadAuthority!;
  assert.ok(grace);
  const simulatedActionEnd = Date.now() - 22_500;
  grace.expiresAt = simulatedActionEnd + 20_000;
  grace.retainUntil = Date.now() + 60_000;

  downloads.push(
    {
      seq: 1, id: 'dl-early', filename: 'ok.png', path: stagedEarly,
      url: 'blob:https://labs.google/early', total_bytes: 11, state: 'completed',
      at: simulatedActionEnd + 4_100,
    },
    {
      seq: 2, id: 'dl-late', filename: 'deny.png', path: stagedLate,
      url: 'blob:https://labs.google/late', total_bytes: 10, state: 'completed',
      at: simulatedActionEnd + 21_500,
    },
  );
  const summary = await driver.collectDiagnostics();
  assert.equal(summary.downloads?.[0]?.status, 'saved');
  assert.equal(summary.downloads?.[1]?.status, 'denied');
  await assert.rejects(() => access(stagedEarly));
  await assert.rejects(() => access(stagedLate));
});
