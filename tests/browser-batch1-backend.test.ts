import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import type { CDPSession } from 'playwright-core';
import { Browsers } from '../packages/coordinator/src/browsers.ts';
import { TaskBrowsers } from '../packages/coordinator/src/task-browsers.ts';
import { Services } from '../packages/coordinator/src/services.ts';
import { Artifacts } from '../packages/coordinator/src/artifacts.ts';
import { Host } from '../packages/p0-host/src/host.ts';
import { createFixture } from '../scripts/fixture.ts';

async function until(check: () => boolean | Promise<boolean>, timeout = 6000) {
  const end = Date.now() + timeout;
  while (!(await check())) {
    if (Date.now() > end) assert.fail('Condition did not become true before deadline.');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function createTaskEnv(t: test.TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-batch1-'));
  const fixture = await createFixture(path.join(dir, 'fixture'));
  const host = await Host.open(fixture.config);
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE conversations(id TEXT PRIMARY KEY, project_id TEXT NOT NULL, deleted_at TEXT);`);
  db.prepare('INSERT INTO conversations(id,project_id,deleted_at) VALUES(?,?,NULL)').run('chat-1', host.config.workspace.id);
  const artifacts = new Artifacts(db);
  const browsers = new Browsers(artifacts, db);
  const services = { list: () => [], get: () => { throw new Error('no service'); } } as unknown as Services;
  const taskBrowsers = new TaskBrowsers(db, browsers, services);
  const target = { kind: 'conversation' as const, id: 'chat-1' };
  t.after(async () => {
    await taskBrowsers.closeFilePreviews().catch(() => {});
    await browsers.closeAll().catch(() => {});
    await host.close().catch(() => {});
    db.close();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });
  return { host, db, browsers, taskBrowsers, target };
}

test(
  'A1 + A2 + A5: real engine history excludes about:blank, stop interrupts slow navigation out-of-band, and subresource failures do not break page state',
  { skip: process.platform !== 'win32', timeout: 60000 },
  async (t) => {
    const { host, browsers, taskBrowsers, target } = await createTaskEnv(t);
    let slowArrived = false;
    let slowRelease: (() => void) | undefined;
    const server = createServer((req, res) => {
      if (req.url === '/page1') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(`<!doctype html><title>Page One</title>
          <input id="draft" value="" />
          <a id="to-page2" href="/page2">Go 2</a>
          <a id="to-slow" href="/slow">Slow</a>
          <img src="/broken-image" />
          <script>
            fetch('/broken-subresource').catch(() => {});
          </script>`);
        return;
      }
      if (req.url === '/page2') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(`<!doctype html><title>Page Two</title><p>Second</p>`);
        return;
      }
      if (req.url === '/fast') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(`<!doctype html><title>Fast Page</title><p>Arrived fast</p>`);
        return;
      }
      if (req.url === '/slow') {
        slowArrived = true;
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.end('<!doctype html><title>Too Late</title><p>Slow response</p>');
          }
        }, 8000);
        slowRelease = () => {
          clearTimeout(timer);
          if (!res.writableEnded) {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.end('<!doctype html><title>Late Released</title>');
          }
        };
        res.on('close', () => clearTimeout(timer));
        return;
      }
      if (req.url === '/broken-image' || req.url === '/broken-subresource') {
        res.destroy();
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      slowRelease?.();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    // A1: initial page must have can_go_back=false (about:blank excluded) and subresource failures ignored
    const tab = await taskBrowsers.open(host, target, { id: 'tab-a1', url: `${origin}/page1` });
    assert.equal(tab.state?.can_go_back, false, 'First loaded page must disable Back even though page began on about:blank');
    assert.equal(tab.state?.can_go_forward, false);
    assert.equal(tab.state?.load_phase, 'idle');
    assert.equal(tab.state?.last_error, null, 'Broken image/fetch subresources must not trigger main-document failure');

    // Navigate to page2, verify Back enabled, Forward disabled
    let owner = await browsers.takeControl(host, 'tab-a1', 'viewer-1', true);
    let seq = 0;
    owner = await browsers.input(host, 'tab-a1', {
      owner_id: 'viewer-1',
      control_epoch: owner.control_epoch,
      viewport_epoch: owner.viewport_epoch,
      sequence: ++seq,
      input: { type: 'navigate', url: `${origin}/page2` },
    });
    await until(() => browsers.liveState(host, 'tab-a1').can_go_back === true);
    assert.equal(browsers.liveState(host, 'tab-a1').can_go_forward, false);
    assert.equal(browsers.liveState(host, 'tab-a1').title, 'Page Two');

    // Back -> page1, Back disabled again, Forward enabled
    owner = await browsers.takeControl(host, 'tab-a1', 'viewer-1', true);
    owner = await browsers.input(host, 'tab-a1', {
      owner_id: 'viewer-1',
      control_epoch: owner.control_epoch,
      viewport_epoch: owner.viewport_epoch,
      sequence: ++seq,
      input: { type: 'history', direction: 'back' },
    });
    await until(() => browsers.liveState(host, 'tab-a1').can_go_back === false && browsers.liveState(host, 'tab-a1').can_go_forward === true);
    assert.ok(browsers.liveState(host, 'tab-a1').url.endsWith('/page1'));

    // Extra Back must be a safe no-op and never navigate to about:blank
    owner = await browsers.takeControl(host, 'tab-a1', 'viewer-1', true);
    owner = await browsers.input(host, 'tab-a1', {
      owner_id: 'viewer-1',
      control_epoch: owner.control_epoch,
      viewport_epoch: owner.viewport_epoch,
      sequence: ++seq,
      input: { type: 'history', direction: 'back' },
    });
    assert.ok(browsers.liveState(host, 'tab-a1').url.endsWith('/page1'));

    // Forward -> page2
    owner = await browsers.takeControl(host, 'tab-a1', 'viewer-1', true);
    owner = await browsers.input(host, 'tab-a1', {
      owner_id: 'viewer-1',
      control_epoch: owner.control_epoch,
      viewport_epoch: owner.viewport_epoch,
      sequence: ++seq,
      input: { type: 'history', direction: 'forward' },
    });
    await until(() => browsers.liveState(host, 'tab-a1').can_go_back === true && browsers.liveState(host, 'tab-a1').can_go_forward === false);
    assert.ok(browsers.liveState(host, 'tab-a1').url.endsWith('/page2'));

    // A2: Stop slow navigation BEFORE the 8s server response completes, then navigate to /fast
    owner = await browsers.takeControl(host, 'tab-a1', 'viewer-1', true);
    const startedAt = Date.now();
    const slowNav = browsers.input(host, 'tab-a1', {
      owner_id: 'viewer-1',
      control_epoch: owner.control_epoch,
      viewport_epoch: owner.viewport_epoch,
      sequence: ++seq,
      input: { type: 'navigate', url: `${origin}/slow` },
    });
    await until(() => slowArrived && browsers.liveState(host, 'tab-a1').loading === true);
    const navIdDuringSlow = browsers.liveState(host, 'tab-a1').navigation_id;
    const stoppedState = await browsers.stopNavigation(host, 'tab-a1', 'viewer-1', navIdDuringSlow);
    const stopElapsed = Date.now() - startedAt;
    assert.ok(stopElapsed < 3000, `Stop must finish well before 8s slow response (took ${stopElapsed}ms)`);
    assert.equal(stoppedState.load_phase, 'stopped');
    assert.equal(stoppedState.loading, false);
    // Pending navigate must settle cleanly (NOT throw BROWSER_EFFECT_UNKNOWN)
    await slowNav;
    assert.equal(browsers.liveState(host, 'tab-a1').last_error, null);
    assert.equal(browsers.liveState(host, 'tab-a1').load_phase, 'stopped');

    // Navigate to /fast right after stop; releasing late /slow response must not overwrite /fast
    owner = await browsers.takeControl(host, 'tab-a1', 'viewer-1', true);
    await browsers.input(host, 'tab-a1', {
      owner_id: 'viewer-1',
      control_epoch: owner.control_epoch,
      viewport_epoch: owner.viewport_epoch,
      sequence: ++seq,
      input: { type: 'navigate', url: `${origin}/fast` },
    });
    slowRelease?.();
    await new Promise((resolve) => setTimeout(resolve, 150));
    const afterFast = browsers.liveState(host, 'tab-a1');
    assert.ok(afterFast.url.endsWith('/fast'));
    assert.equal(afterFast.load_phase, 'idle');
    assert.equal(afterFast.last_error, null);
  },
);

test(
  'A4: webpage new-tab policy preserves form/scroll, blocks POST side effects, enforces 4-tab cap and public-web loopback isolation',
  { skip: process.platform !== 'win32', timeout: 60000 },
  async (t) => {
    const { host, db, browsers, taskBrowsers, target } = await createTaskEnv(t);
    let postHits = 0;
    const server = createServer((req, res) => {
      if (req.url === '/submit') {
        postHits++;
        res.statusCode = 200;
        res.end('submitted');
        return;
      }
      if (req.url === '/form') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(`<!doctype html><title>Form Host</title><style>body{height:2400px;margin:0;padding-top:460px}a,button{display:inline-block;padding:8px 12px;margin:6px}</style>
          <input id="note" />
          <a id="doc-link" href="/doc" target="_blank" rel="noopener">Open Doc</a>
          <button id="oauth-btn" onclick="window.open('/oauth?code=secret123','oauth','width=500,height=600')">Login</button>
          <form id="post-form" method="POST" target="_blank" action="/submit"><button id="post-btn" type="submit">Post</button></form>`);
        return;
      }
      if (req.url?.startsWith('/doc')) {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(`<!doctype html><title>Child Doc</title><p>Opened doc ${req.url}</p>`);
        return;
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end('<!doctype html><title>Other</title>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    // Open parent tab, enter form input and scroll
    await taskBrowsers.open(host, target, { id: 'tab-parent', url: `${origin}/form` });
    const parentSurface = browsers.live.get('tab-parent')!;
    await parentSurface.page.fill('#note', 'unsaved-user-text');
    await parentSurface.page.evaluate(() => window.scrollTo(0, 420));

    // 1. Click ordinary target=_blank link -> opens ONE managed child tab, preserves form & scroll
    const owner = await browsers.takeControl(host, 'tab-parent', 'viewer-1', true);
    const linkBox = await parentSurface.page.locator('#doc-link').boundingBox();
    assert.ok(linkBox);
    await browsers.input(host, 'tab-parent', {
      owner_id: 'viewer-1',
      control_epoch: owner.control_epoch,
      viewport_epoch: owner.viewport_epoch,
      sequence: 1,
      input: { type: 'down', x: linkBox.x + 5, y: linkBox.y + 5, button: 'left' },
    });
    await browsers.input(host, 'tab-parent', {
      owner_id: 'viewer-1',
      control_epoch: owner.control_epoch,
      viewport_epoch: owner.viewport_epoch,
      sequence: 2,
      input: { type: 'up', x: linkBox.x + 5, y: linkBox.y + 5, button: 'left' },
    });
    await until(() => {
      const n = browsers.liveState(host, 'tab-parent').popup_notice;
      if (n && n.kind !== 'opened') assert.fail('Unexpected popup_notice: ' + JSON.stringify(n));
      return n?.kind === 'opened';
    });
    const openedNotice = browsers.liveState(host, 'tab-parent').popup_notice!;
    assert.equal(openedNotice.background, false);
    assert.ok(openedNotice.browser_id);
    assert.equal(await parentSurface.page.inputValue('#note'), 'unsaved-user-text', 'Parent form input must be preserved');
    assert.equal(await parentSurface.page.evaluate(() => window.scrollY), 420, 'Parent scroll position must be preserved');
    assert.equal(taskBrowsers.list(host, target).tabs.filter((tab) => tab.active).length, 2);

    // Child tab must NOT grant local_owner_authorized=1
    const childRow = db.prepare('SELECT local_owner_authorized FROM task_browser_tabs WHERE browser_id=?').get(openedNotice.browser_id);
    assert.equal(childRow?.local_owner_authorized, 0);

    // 2. Duplicate rapid request for same URL is deduplicated
    const dupNotice = await taskBrowsers.handleNewWindow('tab-parent', {
      url: `${origin}/doc`,
      userGesture: true,
      background: false,
      hasOpener: false,
      hasWindowFeatures: false,
      method: 'GET',
    });
    assert.equal(dupNotice?.browser_id, openedNotice.browser_id);
    assert.equal(taskBrowsers.list(host, target).tabs.filter((tab) => tab.active).length, 2);

    // 3. Background tab request keeps background=true
    const bgNotice = await taskBrowsers.handleNewWindow('tab-parent', {
      url: `${origin}/doc?bg=1`,
      userGesture: true,
      background: true,
      hasOpener: false,
      hasWindowFeatures: false,
      method: 'GET',
    });
    assert.equal(bgNotice?.kind, 'opened');
    assert.equal(bgNotice?.background, true);
    assert.equal(taskBrowsers.list(host, target).tabs.filter((tab) => tab.active).length, 3);

    // 4. OAuth / sized login popup -> requires_window (never opens a tab or copies secret query)
    const oauthNotice = await taskBrowsers.handleNewWindow('tab-parent', {
      url: `${origin}/oauth?code=secret123`,
      userGesture: true,
      background: false,
      hasOpener: true,
      hasWindowFeatures: true,
      method: 'GET',
    });
    assert.equal(oauthNotice?.kind, 'requires_window');
    assert.doesNotMatch(oauthNotice?.url ?? '', /secret123/);
    assert.equal(taskBrowsers.list(host, target).tabs.filter((tab) => tab.active).length, 3);

    // 5. POST form submission target=_blank -> aborted BEFORE hitting server!
    const postBox = await parentSurface.page.locator('#post-btn').boundingBox();
    assert.ok(postBox);
    const owner2 = await browsers.takeControl(host, 'tab-parent', 'viewer-1', true);
    await browsers.input(host, 'tab-parent', {
      owner_id: 'viewer-1',
      control_epoch: owner2.control_epoch,
      viewport_epoch: owner2.viewport_epoch,
      sequence: 3,
      input: { type: 'down', x: postBox.x + 5, y: postBox.y + 5, button: 'left' },
    });
    await browsers.input(host, 'tab-parent', {
      owner_id: 'viewer-1',
      control_epoch: owner2.control_epoch,
      viewport_epoch: owner2.viewport_epoch,
      sequence: 4,
      input: { type: 'up', x: postBox.x + 5, y: postBox.y + 5, button: 'left' },
    });
    await until(() => browsers.liveState(host, 'tab-parent').popup_notice?.kind === 'requires_window');
    assert.equal(postHits, 0, 'Streamed popup POST must be aborted before reaching the server');

    // 6. Service tab clicking an external public URL -> scope_denied with safe public_tab_url + external_url
    const externalNotice = await taskBrowsers.handleNewWindow('tab-parent', {
      url: 'https://example.com/docs',
      userGesture: true,
      background: false,
      hasOpener: false,
      hasWindowFeatures: false,
      method: 'GET',
    });
    assert.equal(externalNotice?.kind, 'scope_denied');
    assert.equal(externalNotice?.public_tab_url, 'https://example.com/docs');
    assert.equal(externalNotice?.external_url, 'https://example.com/docs');

    // 7. Fill 4th tab, then verify 5th request hits limit_reached
    await taskBrowsers.open(host, target, { id: 'tab-4', url: `${origin}/doc?n=4` });
    assert.equal(taskBrowsers.list(host, target).tabs.filter((tab) => tab.active).length, 4);
    const limitNotice = await taskBrowsers.handleNewWindow('tab-parent', {
      url: `${origin}/doc?n=5`,
      userGesture: true,
      background: false,
      hasOpener: false,
      hasWindowFeatures: false,
      method: 'GET',
    });
    assert.equal(limitNotice?.kind, 'limit_reached');
    assert.match(limitNotice?.reason ?? '', /4/);
    assert.equal(taskBrowsers.list(host, target).tabs.filter((tab) => tab.active).length, 4);

    // 8. Public-web tab attempting to open loopback URL must NEVER gain local preview authority
    db.prepare(
      `INSERT INTO browser_instances(id,project_id,origin,status,created_at,updated_at,navigation_mode) VALUES(?,?,?,?,?,?,?)`,
    ).run('tab-public', host.config.workspace.id, 'https://example.com', 'running', new Date().toISOString(), new Date().toISOString(), 'public_web');
    db.prepare(
      `INSERT INTO task_browser_tabs(browser_id,project_id,kind,target_id,service_id,request_hash,created_at,local_owner_authorized) VALUES(?,?,?,?,?,?,?,0)`,
    ).run('tab-public', host.config.workspace.id, target.kind, target.id, '', 'hash-pub', new Date().toISOString());
    // Attach fake live entry reusing parent's page purely to verify scope policy
    browsers.live.set('tab-public', { ...parentSurface, id: 'tab-public', origin: 'https://example.com', navigation_mode: 'public_web' });
    (taskBrowsers as unknown as { tabHosts: Map<string, unknown> }).tabHosts.set('tab-public', { host, target });
    t.after(() => { browsers.live.delete('tab-public'); });

    const localAttack = await taskBrowsers.handleNewWindow('tab-public', {
      url: 'http://127.0.0.1:5173/secret',
      userGesture: true,
      background: false,
      hasOpener: false,
      hasWindowFeatures: false,
      method: 'GET',
    });
    assert.equal(localAttack?.kind, 'scope_denied');
    const localAuthRows = db.prepare('SELECT 1 FROM task_browser_tabs WHERE local_origin=? AND local_owner_authorized=1').all('http://127.0.0.1:5173');
    assert.equal(localAuthRows.length, 0, 'Public webpage must never obtain local preview permission');
  },
);

test(
  'R4: stale stop navigation_id never cancels a newer active navigation (streamed), while matching ID and legacy omitted ID stop immediately',
  { skip: process.platform !== 'win32', timeout: 60000 },
  async (t) => {
    let releaseSlow: (() => void) | undefined;
    const server = createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (req.url === '/one') {
        res.end('<!doctype html><title>Nav One</title><p>One</p>');
        return;
      }
      if (req.url === '/slow-controlled') {
        const timer = setTimeout(() => {
          if (!res.writableEnded) res.end('<!doctype html><title>Nav Two Slow</title><p>Done</p>');
        }, 12000);
        releaseSlow = () => {
          clearTimeout(timer);
          if (!res.writableEnded) res.end('<!doctype html><title>Nav Two Completed</title><p>Completed</p>');
        };
        res.on('close', () => clearTimeout(timer));
        return;
      }
      if (req.url === '/slow-hang') {
        const timer = setTimeout(() => {
          if (!res.writableEnded) res.end('<!doctype html><title>Too Late</title>');
        }, 15000);
        res.on('close', () => clearTimeout(timer));
        return;
      }
      res.end('<!doctype html><title>Other</title>');
    });
    const triggerReleaseSlow = () => {
      const fn = releaseSlow;
      releaseSlow = undefined;
      fn?.();
    };
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    // Streamed browser path
    const { host, browsers, taskBrowsers, target } = await createTaskEnv(t);
    t.after(async () => {
      releaseSlow?.();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    // Streamed: stale navId (0 engine calls, Nav 2 finishes) + matching navId + omitted navId
    await taskBrowsers.open(host, target, { id: 'stream-r4', url: `${origin}/one` });
    const streamSurface = browsers.live.get('stream-r4')!;
    const streamCdp = await (streamSurface.interaction as unknown as { connection(): Promise<CDPSession> }).connection();
    let streamStopCount = 0;
    const origSend = streamCdp.send.bind(streamCdp);
    (streamCdp as unknown as { send: typeof origSend }).send = ((method: string, params?: any) => {
      if (method === 'Page.stopLoading') streamStopCount++;
      return origSend(method as any, params);
    }) as typeof origSend;

    const sNav1Id = browsers.liveState(host, 'stream-r4').navigation_id ?? 1;
    let sOwner = await browsers.takeControl(host, 'stream-r4', 'viewer-s', true);
    releaseSlow = undefined;
    const sNav2 = browsers.input(host, 'stream-r4', {
      owner_id: 'viewer-s',
      control_epoch: sOwner.control_epoch,
      viewport_epoch: sOwner.viewport_epoch,
      sequence: 1,
      input: { type: 'navigate', url: `${origin}/slow-controlled` },
    });
    await until(() => browsers.liveState(host, 'stream-r4').loading === true && (browsers.liveState(host, 'stream-r4').navigation_id ?? 0) > sNav1Id && Boolean(releaseSlow));
    const sNav2Id = browsers.liveState(host, 'stream-r4').navigation_id ?? 2;
    const sStale = await browsers.stopNavigation(host, 'stream-r4', 'viewer-s', sNav1Id);
    assert.equal(streamStopCount, 0, 'Streamed stale stop must call Page.stopLoading 0 times');
    assert.equal(sStale.loading, true);
    triggerReleaseSlow();
    await sNav2;
    await until(() => browsers.liveState(host, 'stream-r4').load_phase === 'idle');
    assert.equal(streamStopCount, 0);

    // Matching ID stops streamed slow page immediately
    sOwner = await browsers.takeControl(host, 'stream-r4', 'viewer-s', true);
    const sNav3 = browsers.input(host, 'stream-r4', {
      owner_id: 'viewer-s',
      control_epoch: sOwner.control_epoch,
      viewport_epoch: sOwner.viewport_epoch,
      sequence: 2,
      input: { type: 'navigate', url: `${origin}/slow-hang` },
    });
    await until(() => browsers.liveState(host, 'stream-r4').loading === true && (browsers.liveState(host, 'stream-r4').navigation_id ?? 0) > sNav2Id);
    const sNav3Id = browsers.liveState(host, 'stream-r4').navigation_id ?? 3;
    const sStopped = await browsers.stopNavigation(host, 'stream-r4', 'viewer-s', sNav3Id);
    assert.equal(streamStopCount, 1);
    assert.equal(sStopped.load_phase, 'stopped');
    await sNav3;

    // Legacy omitted ID also stops streamed slow page
    sOwner = await browsers.takeControl(host, 'stream-r4', 'viewer-s', true);
    const sNav4 = browsers.input(host, 'stream-r4', {
      owner_id: 'viewer-s',
      control_epoch: sOwner.control_epoch,
      viewport_epoch: sOwner.viewport_epoch,
      sequence: 3,
      input: { type: 'navigate', url: `${origin}/slow-hang` },
    });
    await until(() => browsers.liveState(host, 'stream-r4').loading === true && (browsers.liveState(host, 'stream-r4').navigation_id ?? 0) > sNav3Id);
    const sLegacyStopped = await browsers.stopNavigation(host, 'stream-r4', 'viewer-s');
    assert.equal(streamStopCount, 2);
    assert.equal(sLegacyStopped.load_phase, 'stopped');
    await sNav4;
  },
);
