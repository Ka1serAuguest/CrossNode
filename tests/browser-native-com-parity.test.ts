import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Files } from '../packages/p0-host/src/files.ts';
import { Artifacts } from '../packages/coordinator/src/artifacts.ts';
import { NativeComDriver } from '../packages/coordinator/src/browser-native-com.ts';
import { Browsers } from '../packages/coordinator/src/browsers.ts';
import { testBrowser } from './helpers/browser.ts';

const collector = await readFile(new URL('../native/desktop/src/embedded_browser_diag.js', import.meta.url), 'utf8');

async function fixture(t: TestContext) {
  let closeDriver: (() => Promise<void>) | undefined;
  t.after(async () => { await closeDriver?.(); });
  const browser = await testBrowser(t);
  if (!browser) return;
  const page = await browser.newPage();
  const id = randomUUID();
  const origin = 'https://grok.com';
  const root = await mkdtemp(path.join(tmpdir(), 'browser-parity-'));
  const stage = path.join(tmpdir(), 'crossnode-webview-downloads', id);
  const db = new DatabaseSync(':memory:');
  const browsers = new Browsers(new Artifacts(db), db, root);
  const files = await Files.open(root);
  const host = { config: { workspace: { id: 'project' }, state_dir: root }, files } as Parameters<Browsers['snapshot']>[0];
  const state = { url: origin, document_id: 1, pending_dialog: null as null | Record<string, unknown> };
  const calls: { endpoint?: string; body: Record<string, unknown> }[] = [];
  const downloads: Record<string, unknown>[] = [];
  const errors: unknown[] = [];
  const token = randomUUID();
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body:
    '<textarea>sample prompt</textarea><button id="go" type="submit">Send</button><section></section>' }));
  await page.addInitScript({ content: collector });
  await page.goto(origin);
  state.url = page.url();
  await page.evaluate("document.querySelector('section').attachShadow({mode:'open'}).innerHTML='<button id=inner>Nested</button>'");
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.headers.authorization, 'Bearer ' + token);
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      calls.push({ endpoint: req.url, body });
      const send = (payload: unknown) => res.end(JSON.stringify(payload));
      switch (req.url) {
        case '/v1/eval':
          assert.doesNotMatch(body.script, /__name\s*\(/);
          return send({ result_json: JSON.stringify(await page.evaluate(body.script)) });
        case '/v1/state': return send(state);
        case '/v1/dialog':
          state.pending_dialog = null;
          return send({ ok: true, handled: true, state });
        case '/v1/input':
        case '/v1/emulate': return send({ ok: true, state });
        case '/v1/diagnostics':
          return send({ downloads, next_seq: downloads.length + 1, failed_requests: [{
            seq: 1, url: origin + '/missing?debug=1', status: 404, method: 'GET', status_text: 'Missing', at: Date.now(),
          }] });
        case '/v1/screenshot': {
          const jpeg = body.format === 'jpeg';
          const data = body.full_page && !jpeg ? Buffer.alloc(1024 * 1024 + 1) : await page.screenshot({ type: jpeg ? 'jpeg' : 'png' });
          return send({ base64: data.toString('base64'), mime_type: jpeg ? 'image/jpeg' : 'image/png', bytes: data.length });
        }
        case '/v1/close': return send({ closed: true });
        default: throw new Error('Unexpected endpoint ' + req.url);
      }
    } catch (error) { errors.push(error); res.writeHead(500).end('{}'); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const driver = new NativeComDriver({ browserId: id, projectId: 'project', origin,
    nativeUrl: 'http://127.0.0.1:' + address.port, token, width: 1280, height: 720 });
  browsers.live.set(id, { id, project_id: 'project', navigation_mode: 'public_web', page: { url: () => state.url },
    interaction: driver, nativeCom: driver, events: [], sequence: 0 } as unknown as ReturnType<typeof browsers.live.get> & object);
  closeDriver = () => driver.close();
  t.after(async () => {
    server.close();
    db.close();
    await rm(root, { recursive: true, force: true });
    await rm(stage, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  await driver.refreshState();
  return { driver, page, state, downloads, stage, root, files, browsers, host, id,
    requests: (endpoint: string) => calls.filter(c => c.endpoint === '/v1/' + endpoint).map(c => c.body) };
}

test('native screenshot resolves snapshot refs and shadow selectors and retries full pages as JPEG', async t => {
  const f = await fixture(t);
  if (!f) return;
  const snap = await f.driver.captureSnapshot();
  const ref = snap.elements.find(el => el.id === 'go')?.ref;
  assert.ok(ref);
  await f.driver.captureScreenshot({ ref });
  await f.driver.captureScreenshot({ selector: '#inner' });
  await assert.rejects(f.driver.captureScreenshot({ ref: 'missing' }), { code: 'ELEMENT_NOT_FOUND' });
  assert.equal((await f.driver.captureScreenshot({ full_page: true })).mime_type, 'image/jpeg');
  assert.deepEqual(f.requests('screenshot').map(b => b.full_page), [false, false, true, true]);
});

test('native dialog snapshots skip page evaluation and allow prompt acceptance and dismissal', async t => {
  const f = await fixture(t);
  if (!f) return;
  f.state.pending_dialog = { type: 'prompt', message: 'Question', default_value: 'initial' };
  const snapshot = await f.browsers.snapshot(f.host, f.id);
  assert.equal(snapshot.pending_dialog?.message, 'Question');
  await assert.rejects(f.driver.evaluateExpression({ expression: '1' }), { code: 'BROWSER_DIALOG_PENDING' });
  await assert.rejects(f.driver.executeStep({ action: 'click', selector: '#go' }, () => {}), { code: 'BROWSER_DIALOG_PENDING' });
  assert.equal(f.requests('eval').length, 0);
  await f.driver.executeStep({ action: 'dialog', value: 'reply' }, () => {});
  assert.equal(f.driver.pendingDialog(), null);
  f.state.pending_dialog = { type: 'confirm', message: 'Continue?' };
  await f.driver.refreshState();
  await f.driver.executeStep({ action: 'dialog', accept: false }, () => {});
  assert.deepEqual(f.requests('dialog').map(b => [b.accept, b.prompt_text]), [[true, 'reply'], [false, undefined]]);
});

test('native diagnostics merge page and HTTP errors, save bounded downloads once and deny unrelated paths', async t => {
  const f = await fixture(t);
  if (!f) return;
  await f.page.evaluate(collector);
  await f.page.evaluate(`console.error("test error"); dispatchEvent(new ErrorEvent("error",{message:"exception"}))`);
  await mkdir(f.stage, { recursive: true });
  const staged = path.join(f.stage, 'one-report.txt');
  await writeFile(staged, 'report');
  const item = { seq: 2, id: 'one', filename: '../report.txt', path: staged, url: f.state.url, total_bytes: 6, state: 'completed', at: Date.now() };
  f.downloads.push(item);
  const summary = await f.driver.collectDiagnostics(0, async () => f.files);
  assert.deepEqual(summary.console_errors.map(e => e.text), ['test error']);
  assert.equal(summary.page_errors[0]?.message, 'exception');
  assert.equal(summary.failed_requests[0]?.url, 'https://grok.com/missing');
  const saved = summary.downloads?.[0]?.saved_path;
  assert.ok(saved?.startsWith('crossnode-downloads/'));
  assert.equal(await readFile(path.join(f.root, saved!), 'utf8'), 'report');
  assert.equal(summary.downloads?.[0]?.relative_path, saved);
  const after = summary.next_diag_seq;
  assert.equal((await f.driver.collectDiagnostics(after)).downloads, undefined);
  f.downloads.push({ ...item, seq: 3 });
  assert.equal((await f.driver.collectDiagnostics(after)).downloads?.[0]?.status, 'denied');
  f.downloads.push({ ...item, seq: 4, path: path.join(f.root, 'one-report.txt') });
  assert.equal((await f.driver.collectDiagnostics(after, async () => f.files)).downloads?.at(-1)?.status, 'denied');
});

test('download capture excludes earlier events, rechecks edit access and limits buffered data', async t => {
  const f = await fixture(t);
  if (!f) return;
  await mkdir(f.stage, { recursive: true });
  const staged = path.join(f.stage, 'two-test.txt');
  await writeFile(staged, 'data');
  const item = { id: 'two', filename: 'test.txt', path: staged, url: f.state.url, total_bytes: 4, state: 'completed', at: Date.now() };
  f.downloads.push({ ...item, seq: 2 });
  let checks = 0;
  await f.driver.withDownloadCapture(async () => {
    if (++checks === 2) throw new Error('edit access revoked');
    return f.files;
  }, () => {}, async () => {
    f.downloads.push({ ...item, seq: 3 }, { ...item, seq: 4, total_bytes: Number.MAX_SAFE_INTEGER });
  });
  assert.equal(checks, 3);
  assert.deepEqual(f.driver.diagnostics().downloads?.map(d => d.status), ['denied', 'failed', 'failed']);
  assert.ok(f.driver.diagnostics().downloads?.every(d => !d.saved_path));
});

test('same-address navigation invalidates pending and approved sends', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { driver, state } = f;
  const request = () => driver.requestSendConfirmation({ doc_epoch: driver.getDocEpoch(), site: 'grokbot',
    action: 'click', summary: 'Send', prompt_preview: 'text', url: state.url });
  const pending = request();
  state.document_id++;
  await driver.refreshState();
  assert.equal(driver.state().attention, undefined);
  assert.throws(() => driver.resolveSendConfirmation(pending.confirmation_id, 'approve'), { code: 'VERSION_CONFLICT' });
  const approved = request();
  driver.resolveSendConfirmation(approved.confirmation_id, 'approve');
  state.document_id++;
  await driver.refreshState();
  assert.equal(driver.consumeApprovedSend('grokbot', driver.getDocEpoch(), 'text'), false);
});

test('mobile preset and media reset update native viewport state', async t => {
  const f = await fixture(t);
  if (!f) return;
  const before = f.driver.state();
  const result = await f.browsers.emulate(f.host, f.id, { preset: 'mobile', color_scheme: 'dark' });
  assert.deepEqual(result.viewport, { width: 390, height: 844 });
  assert.equal(result.device_scale_factor, 2);
  assert.equal(result.viewport_epoch, before.viewport_epoch + 1);
  assert.equal(f.requests('emulate')[0]?.is_mobile, true);
  assert.equal(f.requests('emulate')[0]?.color_scheme, 'dark');
  await f.driver.emulate({ color_scheme: 'system' });
  assert.equal(f.requests('emulate')[1]?.color_scheme, null);
  assert.equal(f.requests('emulate')[1]?.width, undefined);
});

test('network_idle observes pending fetch, the quiet window, timeout and control checks', async t => {
  const f = await fixture(t);
  if (!f) return;
  await f.page.route('**/slow', async route => {
    await new Promise(resolve => setTimeout(resolve, 250));
    await route.fulfill({ body: 'done' });
  });
  await f.page.evaluate("void fetch('/slow')");
  const started = Date.now();
  let checks = 0;
  await f.driver.executeStep({ action: 'wait_for', wait_state: 'network_idle', timeout_ms: 3000 }, () => { checks++; });
  assert.ok(Date.now() - started >= 690);
  assert.ok(checks > 2);
  await f.page.evaluate("window.__crossnodeNet.inflight = 1");
  await assert.rejects(f.driver.executeStep({ action: 'wait_for', wait_state: 'network_idle', timeout_ms: 100 }, () => {}), { code: 'TIMEOUT' });
});

test('collector is idempotent, retains native XHR behavior and bounds both error rings', async t => {
  const f = await fixture(t);
  if (!f) return;
  await f.page.evaluate(collector);
  const baseline = await f.driver.collectDiagnostics(0);
  assert.equal(baseline.failed_requests.length, 1);
  const observed = await f.page.evaluate(`(async () => {
    const request = new XMLHttpRequest();
    request.open('GET', '/data');
    const done = new Promise(resolve => request.addEventListener('loadend', resolve));
    const returned = request.send();
    const count = window.__crossnodeNet.inflight;
    await done;
    let threw = false;
    try { new XMLHttpRequest().send(); } catch { threw = true; }
    for (let i = 0; i < 105; i++) {
      console.error(i);
      dispatchEvent(new ErrorEvent('error', { message: String(i) }));
    }
    return [count, returned === undefined, threw, window.__crossnodeNet.inflight, Object.keys(window).includes('__crossnodeDiag'),
      window.__crossnodeDiag.seq, window.__crossnodeDiag.console_errors.length, window.__crossnodeDiag.page_errors.length];
  })()`);
  assert.deepEqual(observed, [1, true, true, 0, false, 210, 100, 100]);
  const first = await f.driver.collectDiagnostics(baseline.next_diag_seq);
  assert.equal(first.dropped, true);
  assert.equal(first.console_errors.length + first.page_errors.length, 20);
  assert.ok(f.driver.diagnostics(first.next_diag_seq).next_diag_seq > first.next_diag_seq);
});

test('GrokBot native action and batch pause before input, approve once, reject and surface verification', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { browsers, host, id, driver } = f;
  const actor = { session_id: 'session' };
  const click = { action: 'click' as const, selector: '#go' };
  const send = () => browsers.action(host, id, click, {}, actor);
  const first = await send();
  assert.equal(first.action_executed, false);
  const gate = driver.state().attention;
  assert.ok(gate?.reason === 'send_confirmation_required');
  assert.equal(gate.prompt_preview, 'sample prompt');
  assert.equal(f.requests('input').length, 0);
  browsers.resolveSendConfirmation(host, id, gate.confirmation_id, 'approve');
  await send();
  assert.equal(f.requests('input').length, 1);
  const batch = await browsers.batch(host, id, { steps: [click, click], stop_on_error: false }, {}, actor);
  assert.equal(batch.batch.halted, true);
  assert.equal(batch.batch.steps[0]?.error?.code, 'SEND_CONFIRMATION_REQUIRED');
  const next = driver.state().attention;
  assert.ok(next?.reason === 'send_confirmation_required');
  assert.throws(() => driver.resolveSendConfirmation(gate.confirmation_id, 'approve'), { code: 'VERSION_CONFLICT' });
  driver.resolveSendConfirmation(next.confirmation_id, 'reject');
  assert.equal(driver.state().attention, undefined);
  await send();
  assert.equal(f.requests('input').length, 1);
  await f.page.evaluate("document.title = 'Security verification'");
  await assert.rejects(send(), { code: 'BROWSER_OWNER_CONTROLLED' });
  assert.equal(driver.state().attention?.reason, 'human_attention_required');
  await f.page.evaluate("document.title = 'Ready'");
  await driver.refreshAttention();
  assert.equal(driver.state().attention?.reason, 'send_confirmation_required');
});
