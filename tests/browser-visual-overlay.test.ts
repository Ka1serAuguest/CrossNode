import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import { testBrowser } from './helpers/browser.ts';
import { BrowserAxTracker } from '../packages/coordinator/src/browser-ax.ts';
import { AGENT_LEASE_MS, BrowserLive } from '../packages/coordinator/src/browser-live.ts';
import { BrowserObserver } from '../packages/coordinator/src/browser-observer.ts';
import { executeBrowserStep } from '../packages/coordinator/src/browser-actions.ts';
import { NativeComDriver } from '../packages/coordinator/src/browser-native-com.ts';
import { Browsers } from '../packages/coordinator/src/browsers.ts';
import { Artifacts } from '../packages/coordinator/src/artifacts.ts';
import {
  buildVisualCursorDismissScript, buildVisualCursorHideForScreenshotScript,
  buildVisualCursorRestoreAfterScreenshotScript, buildVisualCursorThinkingScript,
  buildVisualCursorUpdateScript, computeCursorGlideMs, shouldUseFastCursor,
} from '../packages/coordinator/src/browser-visual-overlay.ts';

const ctrl = 'window.__crossnodeAgentCursor';
const host = '[data-crossnode-agent-cursor="1"]';
const actor = { session_id: 'agent-visual', label: 'Gemini' };
const origin = 'https://example.org';

test('glide timing, fast overrides and distance bounds', () => {
  const start = { x: 0, y: 0 };
  for (const [x, expected] of [[5, 0], [6, 150], [300, 206], [1000, 340]] as const)
    assert.equal(computeCursorGlideMs(start, { x, y: 0 }), expected);
  assert.equal(computeCursorGlideMs(null, start), 160);
  assert.equal(computeCursorGlideMs(start, { x: 200, y: 300 }, true), 0);
  assert.equal(shouldUseFastCursor(), true);
  const keys = ['NODE_TEST_CONTEXT', 'NODE_ENV', 'CROSSNODE_FAST_CURSOR'];
  const saved = new Map(keys.map(k => [k, process.env[k]]));
  try {
    for (const k of keys) delete process.env[k];
    assert.equal(shouldUseFastCursor(), false);
    for (const k of keys) {
      process.env[k] = k === 'NODE_ENV' ? 'test' : '1';
      assert.equal(shouldUseFastCursor(), true);
      delete process.env[k];
    }
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('bundled scripts run without bundle helpers, glide in Edge, stay visible and leave AX unchanged', async t => {
  const browser = await testBrowser(t);
  if (!browser) return;
  const page = await browser.newPage({ viewport: { width: 800, height: 600 }, reducedMotion: 'no-preference' });
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.setContent('<button>Submit</button>');
  // Inspect the closed root from the test harness only.
  await page.evaluate(`(() => {
    const attach=Element.prototype.attachShadow;
    Element.prototype.attachShadow=function(opts){
      const root=attach.call(this,opts);
      if(this.matches('${host}')) window.inspectRoot=root;
      return root;
    };
  })()`);
  const ax = new BrowserAxTracker();
  t.after(() => ax.dispose());
  const before = await ax.capture(page, 1, { include_hidden: true });
  const bundle = await build({ entryPoints: ['packages/coordinator/src/browser-visual-overlay.ts'],
    platform: 'node', format: 'esm', bundle: true, write: false, keepNames: true, minify: true });
  const engine = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0]!.contents).toString('base64'));
  const script = engine.buildVisualCursorUpdateScript({
    mode: 'typing', label: '正在输入…', x: 785, y: 580, agentName: actor.label,
    targetBox: { left: 32, top: 63, width: 112, height: 34, radius: 8 }, autoThinkAfterMs: 100,
  });
  for (const source of [script, engine.buildLocatedVisualCursorScript({ mode: 'acting', label: '点击' }),
    engine.buildVisualCursorHideForScreenshotScript(), engine.buildVisualCursorRestoreAfterScreenshotScript(),
    engine.buildVisualCursorDismissScript(), engine.buildVisualCursorThinkingScript()])
    assert.doesNotMatch(source, /__name\s*\(/);
  const result = await page.evaluate(script) as { ok: boolean; glideMs: number };
  assert.equal(result.ok, true);
  assert.equal(result.glideMs, computeCursorGlideMs({ x: 448, y: 264 }, { x: 785, y: 580 }));
  const cursor = page.locator(host);
  assert.equal(await cursor.getAttribute('aria-hidden'), 'true');
  assert.deepEqual(await page.evaluate(`[getComputedStyle(${ctrl}.host).pointerEvents,${ctrl}.host.shadowRoot]`), ['none', null]);
  await page.waitForFunction(`${ctrl}.x>448 && ${ctrl}.x<785 && inspectRoot.querySelector('.cn-trail-dot')`,
    undefined, { timeout: 1200 });
  await page.waitForFunction(`${ctrl}.mode==='thinking'`);
  assert.deepEqual(await page.evaluate(`[${ctrl}.x,${ctrl}.y,${ctrl}.label]`), [785, 580, 'Gemini 思考中…']);
  assert.deepEqual(await page.evaluate(`(() => {
    const box=inspectRoot.querySelector('.cn-target-box').getBoundingClientRect();
    const pill=inspectRoot.querySelector('.pill').getBoundingClientRect();
    return [box.x,box.y,box.width,box.height,pill.right<=innerWidth,pill.bottom<=innerHeight,inspectRoot.querySelector('.cn-spinner').offsetWidth];
  })()`), [32, 63, 112, 34, true, true, 12]);
  const after = await ax.capture(page, 1, { include_hidden: true });
  assert.equal(after.tree, before.tree);
  assert.equal(after.text, before.text);
  assert.equal(after.refs.length, before.refs.length);
  await page.evaluate(buildVisualCursorHideForScreenshotScript());
  assert.equal(await cursor.isVisible(), false);
  await page.evaluate(buildVisualCursorRestoreAfterScreenshotScript());
  assert.equal(await cursor.isVisible(), true);
  await page.waitForTimeout(2600);
  assert.equal(await page.evaluate(ctrl + '.mode'), 'thinking');
  assert.equal(await cursor.isVisible(), true);
  await page.evaluate(buildVisualCursorUpdateScript({ mode: 'acting', label: '点击', ripple: true, fastMode: true }));
  assert.equal(await page.evaluate("inspectRoot.querySelectorAll('.ring').length"), 2);
  await page.evaluate(buildVisualCursorHideForScreenshotScript());
  await page.evaluate(buildVisualCursorDismissScript());
  await page.evaluate(buildVisualCursorRestoreAfterScreenshotScript());
  assert.equal(await cursor.isVisible(), false);
  await cursor.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(ctrl), undefined);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.deepEqual(await page.evaluate(buildVisualCursorUpdateScript({ mode: 'attention', label: '等待发送确认…', x: 10, y: 12 })),
    { ok: true, glideMs: 0 });
  await page.evaluate(buildVisualCursorThinkingScript('AI', undefined, 60));
  await cursor.waitFor({ state: 'detached', timeout: 1500 });
  assert.deepEqual(errors, []);
});

test('native bridge paints before input, restores failed and successful captures, releases on takeover and session end', async t => {
  const browser = await testBrowser(t);
  if (!browser) return;
  const page = await browser.newPage();
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8',
    body: '<button>发送</button><textarea></textarea><input type="file">' }));
  await page.goto(origin);
  const driver = new NativeComDriver({ browserId: 'tab', projectId: 'project', origin, nativeUrl: origin,
    width: 800, height: 600, token: randomUUID() });
  const seen: string[] = [];
  let failCapture = false;
  Object.assign(driver, {
    async requestBridgeRaw(endpoint: string, payload: { script: string }) {
      const parsed: Record<string, unknown> = { url: origin };
      if (endpoint === '/v1/eval') {
        parsed.result_json = JSON.stringify(await page.evaluate(payload.script));
        if (payload.script.includes(ctrl)) seen.push(await page.evaluate(ctrl + '?.mode'));
      }
      if (endpoint === '/v1/input' || endpoint === '/v1/upload') seen.push(await page.evaluate(ctrl + '.label'));
      if (endpoint === '/v1/screenshot') {
        assert.equal(await page.locator(host).isVisible(), false);
        if (failCapture) throw new Error('capture interrupted');
        parsed.base64 = 'AQ==';
      }
      return { status: 200, parsed };
    },
  });
  await driver.refreshState();
  driver.observe(actor);
  const check = () => {};
  await driver.executeStep({ action: 'click', selector: 'button' }, check);
  await driver.executeStep({ action: 'fill', selector: 'textarea', value: 'text' }, check);
  await driver.executeStep({ action: 'press', value: 'Enter' }, check);
  await driver.executeStep({ action: 'scroll', delta_y: -10 }, check);
  await driver.executeStep({ action: 'upload', selector: 'input', paths: [] }, check, { uploadRoot: process.cwd() });
  await driver.executeStep({ action: 'wait_for', selector: 'button' }, check);
  const snapshot = await driver.captureSnapshot();
  assert.doesNotMatch(snapshot.tree, /正在读取页面/);
  assert.deepEqual(seen, ['acting', '点击「发送」', 'typing', '正在输入…', 'key', '按键', 'scroll', '向上滚动',
    'upload', '正在上传 0 个文件…', 'upload', 'waiting', 'thinking', 'reading']);
  await driver.captureScreenshot();
  assert.equal(await page.locator(host).isVisible(), true);
  failCapture = true;
  await assert.rejects(driver.captureScreenshot(), /capture interrupted/);
  assert.equal(await page.locator(host).isVisible(), true);
  await driver.releaseAgent(actor.session_id);
  await page.locator(host).waitFor({ state: 'detached' });
  driver.observe(actor);
  await driver.showAttentionCursor('等待上传授权…');
  assert.equal(await page.evaluate(ctrl + '.mode'), 'attention');
  await driver.takeControl('viewer');
  await page.locator(host).waitFor({ state: 'detached' });
  await driver.close();
});

test('Playwright dispatch sees the arrived cursor and releaseSession only clears matching tabs', async t => {
  const browser = await testBrowser(t);
  if (!browser) return;
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const browsers = new Browsers(new Artifacts(db), db);
  const tabs = await Promise.all(['first', 'second', 'other'].map(async id => {
    const page = await browser.newPage();
    await page.setContent('<button onclick="window.arrived=window.__crossnodeAgentCursor.label">Submit</button>');
    const interaction = new BrowserLive(page, id, origin, () => {});
    t.after(() => interaction.close());
    interaction.observe(id === 'other' ? { session_id: 'other' } : actor);
    browsers.live.set(id, { interaction } as Parameters<typeof browsers.live.set>[1]);
    await interaction.showThinkingCursor();
    return { page, interaction };
  }));
  const { page, interaction } = tabs[0]!;
  const observer = new BrowserObserver(page);
  const ax = new BrowserAxTracker();
  t.after(() => observer.dispose());
  t.after(() => ax.dispose());
  await executeBrowserStep({ page, observer, ax, docEpoch: () => 1, visual: interaction }, { action: 'click', selector: 'button' });
  assert.equal(await page.evaluate('window.arrived'), '点击「Submit」');
  await browsers.releaseSession(actor.session_id);
  for (const tab of tabs.slice(0, 2)) {
    assert.equal(tab.interaction.state().controller_session_id, null);
    await tab.page.locator(host).waitFor({ state: 'detached' });
  }
  assert.equal(tabs[2]!.interaction.state().controller_session_id, 'other');
  assert.equal(await tabs[2]!.page.locator(host).isVisible(), true);
});

test('lease refresh keeps a thinking cursor alive and idle expiry clears it', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const driver = new NativeComDriver({ browserId: 'lease-tab', projectId: 'project', origin, nativeUrl: origin,
    width: 800, height: 600, token: randomUUID() });
  const scripts: string[] = [];
  Object.assign(driver, { async evalRaw(script: string) { scripts.push(script); } });
  driver.observe(actor);
  await driver.showVisualCursor({ mode: 'reading', label: '正在读取页面…' });
  t.mock.timers.tick(15000);
  assert.equal(driver.state().controller_session_id, actor.session_id);
  driver.observe(actor);
  t.mock.timers.tick(AGENT_LEASE_MS - 1);
  assert.equal(driver.state().controller_session_id, actor.session_id);
  assert.equal(scripts.length, 1);
  t.mock.timers.tick(1);
  assert.equal(driver.state().controller_session_id, null);
  assert.equal(scripts.at(-1), buildVisualCursorDismissScript());
});

test('native session release during an action fences subsequent dispatch', async () => {
  const driver = new NativeComDriver({ browserId: 'active-tab', projectId: 'project', origin, nativeUrl: origin,
    width: 800, height: 600, token: randomUUID() });
  await assert.rejects(driver.runAction(actor, async epoch => {
    await driver.releaseAgent(actor.session_id);
    driver.assertAgentControl(actor, epoch);
  }), { code: 'BROWSER_OWNER_CONTROLLED' });
  assert.equal(driver.state().controller_session_id, null);
  await driver.runAction({ session_id: 'next-agent' }, async () => {});
  assert.equal(driver.state().controller_session_id, 'next-agent');
  await driver.releaseAgent('next-agent');
});
