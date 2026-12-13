import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import type { Page } from 'playwright-core';
import { applyWebAiAppMode, isAuthOrChallengeUrl } from '../packages/coordinator/src/browser-web-ai-hub.ts';
import { BrowserLive } from '../packages/coordinator/src/browser-live.ts';
import type {
  BrowserLiveFrame,
  BrowserOwnerInput,
} from '../packages/coordinator/src/browser-live.ts';
import { Browsers } from '../packages/coordinator/src/browsers.ts';
import { Artifacts } from '../packages/coordinator/src/artifacts.ts';
import { Host } from '../packages/p0-host/src/host.ts';
import { createFixture } from '../scripts/fixture.ts';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { resolve, promise };
}
async function until(check: () => boolean | Promise<boolean>, timeout = 5000) {
  const end = Date.now() + timeout;
  while (!(await check())) {
    if (Date.now() > end) assert.fail('Condition did not become true before its deadline.');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
function fakePage() {
  const page = new EventEmitter() as EventEmitter & Record<string, any>;
  const actions: string[] = [];
  let viewport = { width: 800, height: 600 };
  page.viewportSize = () => viewport;
  page.setViewportSize = async (next: typeof viewport) => { viewport = next; };
  page.context = () => ({ newCDPSession: async () => ({
    send: async (method: string) => { actions.push(method); },
    detach: async () => {},
  }) });
  page.url = () => 'http://127.0.0.1:19001/';
  page.title = async () => 'Synthetic';
  page.isClosed = () => false;
  page.mouse = {
    up: async ({ button }: { button: string }) => {
      actions.push('up:' + button);
    },
    move: async () => {},
    down: async ({ button }: { button: string }) => {
      actions.push('down:' + button);
    },
  };
  page.keyboard = {
    up: async (key: string) => {
      actions.push('up:' + key);
    },
    down: async (key: string) => {
      actions.push('down:' + key);
    },
    insertText: async (value: string) => {
      actions.push('text:' + value);
    },
  };
  return { page: page as unknown as Page, actions };
}

test('Owner takeover fences queued Agent actions and only acknowledges after in-flight work completes', async (t) => {
  const { page } = fakePage();
  const live = new BrowserLive(page, 'browser', 'http://127.0.0.1:19001', () => {});
  t.after(() => live.close());
  const started = deferred(),
    finish = deferred();
  let effects = 0;
  const active = live.runAction({ session_id: 'agent-a' }, async () => {
    started.resolve();
    await finish.promise;
    effects++;
  });
  await started.promise;
  const queued = live.runAction({ session_id: 'agent-a' }, async () => {
    effects += 100;
  });
  const queuedRejected = assert.rejects(queued, { code: 'BROWSER_OWNER_CONTROLLED' });
  const takeover = live.takeControl('viewer-a');
  assert.equal(live.state().mode, 'taking_over');
  let acknowledged = false;
  void takeover.then(() => {
    acknowledged = true;
  });
  await Promise.resolve();
  assert.equal(acknowledged, false);
  finish.resolve();
  await active;
  await queuedRejected;
  const owner = await takeover;
  assert.equal(owner.mode, 'owner');
  assert.equal(effects, 1);
  await assert.rejects(
    live.runAction({ session_id: 'agent-a' }, async () => {
      effects++;
    }),
    { code: 'BROWSER_OWNER_CONTROLLED' },
  );
  const returned = await live.returnControl('viewer-a', owner.control_epoch);
  assert.equal(returned.mode, 'agent');
  await live.runAction(
    { session_id: 'agent-b', expected_revision: returned.page_revision },
    async () => {
      effects++;
    },
  );
  assert.equal(effects, 2);
});

test('Input deduplication, stale epochs and disconnected modifier release cannot replay an action', async (t) => {
  const { page, actions } = fakePage();
  const live = new BrowserLive(page, 'browser', 'http://127.0.0.1:19001', () => {});
  t.after(() => live.close());
  const owner = await live.takeControl('viewer-a');
  const input = (sequence: number, value: BrowserOwnerInput['input']) => ({
    owner_id: 'viewer-a',
    control_epoch: owner.control_epoch,
    viewport_epoch: owner.viewport_epoch,
    sequence,
    input: value,
  });
  const text = input(1, { type: 'text', text: 'one' });
  await Promise.all([live.input(text), live.input(text)]);
  assert.deepEqual(actions, ['text:one']);
  assert.throws(() => live.input(input(1, { type: 'text', text: 'two' })), {
    code: 'VERSION_CONFLICT',
  });
  await live.input(input(2, { type: 'key_down', key: 'Control' }));
  await live.input(input(3, { type: 'down', x: 10, y: 10, button: 'left' }));
  await live.disconnectOwner('viewer-a');
  assert.ok(actions.includes('up:Control'));
  assert.ok(actions.includes('up:left'));
  assert.equal(live.state().mode, 'owner');
  assert.equal(live.state().owner_id, null);
  assert.throws(() => live.input(input(4, { type: 'text', text: 'late' })), {
    code: 'BROWSER_CONTROL_CHANGED',
  });
  await assert.rejects(
    live.runAction({ session_id: 'agent-a' }, async () => {}),
    { code: 'BROWSER_OWNER_CONTROLLED' },
  );
  const nextOwner = await live.takeControl('viewer-b');
  assert.notEqual(nextOwner.control_epoch, owner.control_epoch);
  await live.returnControl('viewer-b', nextOwner.control_epoch);
  await live.runAction({ session_id: 'agent-a' }, async () => {});
});

test('Read leases and page revisions reject another Agent or a stale plan', async (t) => {
  const { page } = fakePage();
  const live = new BrowserLive(page, 'browser', 'http://127.0.0.1:19001', () => {});
  t.after(() => live.close());
  live.observe({ session_id: 'agent-a' });
  const revision = live.state().page_revision;
  assert.throws(() => live.observe({ session_id: 'agent-b' }), { code: 'BROWSER_BUSY' });
  let effects = 0;
  await live.runAction({ session_id: 'agent-a', expected_revision: revision }, async () => {
    effects++;
  });
  await assert.rejects(
    live.runAction({ session_id: 'agent-a', expected_revision: revision }, async () => {
      effects++;
    }),
    { code: 'BROWSER_PAGE_CHANGED' },
  );
  assert.equal(effects, 1);
});

test('Agent release gives the next member control without releasing another Agent or the Owner', async (t) => {
  const { page } = fakePage();
  const live = new BrowserLive(page, 'browser', 'http://127.0.0.1:19001', () => {});
  t.after(() => live.close());
  live.observe({ session_id: 'agent-a' });
  assert.equal((await live.releaseAgent('agent-b')).controller_session_id, 'agent-a');
  const started = deferred(), finish = deferred();
  const active = live.runAction({ session_id: 'agent-a' }, async () => {
    started.resolve();
    await finish.promise;
  });
  await started.promise;
  const release = live.releaseAgent('agent-a');
  assert.throws(() => live.observe({ session_id: 'agent-b' }), { code: 'BROWSER_BUSY' });
  finish.resolve();
  await active;
  assert.equal((await release).controller_session_id, null);
  live.observe({ session_id: 'agent-b' });
  assert.equal(live.state().controller_session_id, 'agent-b');
  assert.equal((await live.releaseAgent('agent-a')).controller_session_id, 'agent-b');
  const owner = await live.takeControl('viewer-a');
  const state = await live.releaseAgent('agent-b');
  assert.equal(state.mode, 'owner');
  assert.equal(state.owner_id, 'viewer-a');
  assert.equal(state.control_epoch, owner.control_epoch);
});

test('Queued browser actions recheck trusted Host authority immediately before execution', async (t) => {
  const { page } = fakePage();
  const live = new BrowserLive(page, 'browser', 'http://127.0.0.1:19001', () => {});
  t.after(() => live.close());
  const started = deferred(), finish = deferred();
  let allowed = true, effects = 0;
  const active = live.runAction({ session_id: 'agent-a' }, async () => {
    started.resolve();
    await finish.promise;
  });
  await started.promise;
  const queued = live.runAction({ session_id: 'agent-a', before_action: () => {
    if (!allowed) throw Object.assign(new Error('Authority revoked while queued.'), { code: 'SCOPE_DENIED' });
  } }, async () => { effects++; });
  const rejected = assert.rejects(queued, { code: 'SCOPE_DENIED' });
  allowed = false;
  finish.resolve();
  await active;
  await rejected;
  assert.equal(effects, 0);
});

test('Automatic user input returns to Agent after idle and preserves stale observation fences', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  const { page, actions } = fakePage();
  const live = new BrowserLive(page, 'browser', 'http://127.0.0.1:19001', () => {});
  t.after(() => live.close());
  const oldRevision = live.state().page_revision;
  const owner = await live.takeControl('viewer-a', true);
  assert.equal(owner.owner_control_mode, 'automatic');
  await live.input({ owner_id: 'viewer-a', control_epoch: owner.control_epoch,
    viewport_epoch: owner.viewport_epoch, sequence: 1, input: { type: 'text', text: 'hello' } });
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(1500);
  assert.equal(live.state().mode, 'owner');
  await live.input({ owner_id: 'viewer-a', control_epoch: owner.control_epoch,
    viewport_epoch: owner.viewport_epoch, sequence: 2, input: { type: 'text', text: ' again' } });
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(1500);
  assert.equal(live.state().mode, 'owner', 'Recent real input extends the idle deadline.');
  t.mock.timers.tick(1500);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(live.state().mode, 'agent');
  assert.equal(live.state().owner_control_mode, null);
  assert.deepEqual(actions, ['text:hello', 'text: again']);
  await assert.rejects(live.runAction({ session_id: 'agent', expected_revision: oldRevision }, async () => {}),
    { code: 'BROWSER_PAGE_CHANGED' });
  const fresh = live.state();
  await live.runAction({ session_id: 'agent', expected_revision: fresh.page_revision }, async () => {});
  const next = await live.takeControl('viewer-a', true);
  assert.ok(next.control_epoch > owner.control_epoch);
  assert.throws(() => live.input({ owner_id: 'viewer-a', control_epoch: owner.control_epoch,
    viewport_epoch: owner.viewport_epoch, sequence: 3, input: { type: 'text', text: 'stale' } }),
    { code: 'BROWSER_CONTROL_CHANGED' });
});

test('Held gestures retain automatic priority; disconnect releases modifiers and allows Agent to continue', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  const { page, actions } = fakePage();
  const live = new BrowserLive(page, 'browser', 'http://127.0.0.1:19001', () => {});
  t.after(() => live.close());
  const explicit = await live.takeControl('viewer-a');
  assert.equal(explicit.owner_control_mode, 'explicit');
  const owner = await live.takeControl('viewer-a', true);
  assert.equal(owner.owner_control_mode, 'automatic', 'The new UI can release a legacy explicit lease.');
  await live.input({ owner_id: 'viewer-a', control_epoch: owner.control_epoch,
    viewport_epoch: owner.viewport_epoch, sequence: 1, input: { type: 'key_down', key: 'Shift' } });
  t.mock.timers.tick(5000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(live.state().mode, 'owner', 'A held modifier is not interrupted by the 2 second idle timer.');
  assert.throws(() => live.configureViewport({ viewer_id: 'viewer-a', width: 640, height: 480,
    device_scale_factor: 2 }), { code: 'BROWSER_BUSY' });
  assert.deepEqual(page.viewportSize(), { width: 800, height: 600 });
  await live.disconnectOwner('viewer-a');
  assert.equal(live.state().mode, 'agent');
  assert.deepEqual(actions, ['down:Shift', 'up:Shift']);
  await live.runAction({ session_id: 'agent' }, async () => {});
});

const stage = {
  project_id: 'project', target: { kind: 'conversation', id: 'chat' }, browser_id: 'browser',
  viewer_id: 'viewer', width: 960, height: 720, device_scale_factor: 2, color_scheme: 'light',
} as const;

test('syncViewport coalesces identical display requests and applies only changed settings', async t => {
  const { page, actions } = fakePage();
  const size = t.mock.method(page, 'setViewportSize');
  const media = t.mock.fn(async () => {});
  const css = t.mock.fn(async () => {});
  Object.assign(page, { url: () => 'https://chatgpt.com/', emulateMedia: media, evaluate: css });
  const live = new BrowserLive(page, 'browser', 'https://chatgpt.com', () => {}, 'public_web');
  t.after(() => live.close());
  await Promise.all(Array.from({ length: 100 }, () => live.syncViewport(stage, true)));
  const before = live.state();
  await live.syncViewport({ ...stage, viewer_id: 'other' }, true);
  assert.equal(live.state().viewport_epoch, before.viewport_epoch);
  assert.equal(css.mock.callCount(), 1);
  await live.syncViewport({ ...stage, color_scheme: 'dark' }, true);
  assert.equal(css.mock.callCount(), 1);
  await live.syncViewport({ ...stage, color_scheme: 'dark' }, false);
  assert.equal(css.mock.callCount(), 2);
  assert.equal(media.mock.callCount(), 2);
  assert.equal(size.mock.callCount(), 1);
  assert.deepEqual(actions, ['Emulation.setDeviceMetricsOverride']);
  await live.emulate({ color_scheme: 'system' });
  await live.syncViewport({ ...stage, color_scheme: 'dark' }, false);
  assert.equal(media.mock.callCount(), 4);
});

test('app mode never inserts CSS during verification or on login and challenge URLs', async t => {
  const { page } = fakePage();
  const css = t.mock.fn(async () => {});
  let url = 'https://chatgpt.com/';
  Object.assign(page, { url: () => url, emulateMedia: async () => {}, evaluate: css });
  const live = new BrowserLive(page, 'browser', url, () => {}, 'public_web');
  t.after(() => live.close());
  Object.assign(live, { verificationAttention: true });
  await live.syncViewport(stage, true);
  (page as unknown as { emit(ev: string): void }).emit('domcontentloaded');
  assert.equal(css.mock.callCount(), 0);
  Object.assign(live, { verificationAttention: false });
  for (url of [
    'https://challenges.cloudflare.com/', 'https://chatgpt.com/cdn-cgi/challenge-platform/abc',
    'https://auth.openai.com/', 'https://auth0.openai.com/', 'https://accounts.google.com/',
    'https://accounts.x.ai/', 'https://login.example.com/', 'https://chatgpt.com/auth/login',
  ]) {
    assert.ok(isAuthOrChallengeUrl(url), url);
    await applyWebAiAppMode(page, true);
    (page as unknown as { emit(ev: string): void }).emit('domcontentloaded');
  }
  assert.equal(css.mock.callCount(), 0);
  url = 'https://chatgpt.com/';
  (page as unknown as { emit(ev: string): void }).emit('domcontentloaded');
  assert.equal(css.mock.callCount(), 1);
});

test('Viewer viewport sizing never takes control and fences stale Agent observations', async (t) => {
  const { page, actions } = fakePage();
  const live = new BrowserLive(page, 'browser', 'http://127.0.0.1:19001', () => {});
  t.after(() => live.close());
  live.observe({ session_id: 'agent' });
  const before = live.state();
  const state = await live.configureViewport({ viewer_id: 'viewer-a', width: 640, height: 480,
    device_scale_factor: 2 });
  assert.equal(state.mode, 'agent');
  assert.equal(state.owner_id, null);
  assert.equal(state.control_epoch, before.control_epoch);
  assert.ok(state.viewport_epoch > before.viewport_epoch);
  assert.ok(state.page_revision > before.page_revision);
  assert.equal(state.device_scale_factor, 2);
  const unchanged = await live.configureViewport({ viewer_id: 'viewer-a', width: 640, height: 480,
    device_scale_factor: 2 });
  assert.equal(unchanged.viewport_epoch, state.viewport_epoch);
  assert.deepEqual(actions, ['Emulation.setDeviceMetricsOverride']);
  await assert.rejects(live.runAction({ session_id: 'agent', expected_revision: before.page_revision }, async () => {}),
    { code: 'BROWSER_PAGE_CHANGED' });
});

test(
  'Live viewer and Agent use one real page; Chinese input, takeover, resizing and stream cleanup work',
  { skip: process.platform !== 'win32', timeout: 60000 },
  async (t) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-browser-live-'));
    const fixture = await createFixture(path.join(directory, 'fixture'));
    const host = await Host.open(fixture.config);
    const db = new DatabaseSync(':memory:');
    const browsers = new Browsers(new Artifacts(db), db);
    const server = createServer((_request, response) => {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.end(`<!doctype html><title>Live browser fixture</title><style>
        body{margin:0;background:#fff;color:#111;height:1400px}input{position:absolute;left:20px;top:20px;width:280px;height:40px}
        button{position:absolute;left:20px;top:90px;width:180px;height:50px}#echo{position:absolute;left:20px;top:160px}
        </style><input id="entry"><button id="count">Clicks: 0</button><p id="echo"></p><script>
        window.events=[];let count=0;entry.oninput=()=>echo.textContent=entry.value;
        document.querySelector('#count').onclick=e=>{e.target.textContent='Clicks: '+(++count);document.body.style.background=count%2?'#edd1a3':'#fff'};
        window.addEventListener('keyup',e=>events.push({type:'keyup',key:e.key,ctrl:e.ctrlKey}));
        window.addEventListener('mouseup',e=>events.push({type:'mouseup',buttons:e.buttons}));
        </script>`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + String((server.address() as { port: number }).port);
    t.after(async () => {
      await browsers.closeAll();
      await host.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      db.close();
      const real = await fs.realpath(directory);
      assert.equal(real, path.resolve(directory));
      assert.equal(path.dirname(real), await fs.realpath(os.tmpdir()));
      assert.ok(path.basename(real).startsWith('crossnode-browser-live-'));
      await fs.rm(real, { recursive: true });
    });
    await browsers.create(host, {
      id: 'live-browser',
      url: origin,
      channel: 'msedge',
      width: 800,
      height: 600,
    });
    const frames: BrowserLiveFrame[] = [];
    const unsubscribe = await browsers.subscribeFrames(host, 'live-browser', (frame) => {
      frames.push(frame);
    });
    await until(() => frames.length > 0, 8000);
    assert.equal(frames[0].mime_type, 'image/png');
    assert.equal(frames[0].quality, 'lossless');
    assert.equal(frames[0].data[0], 137);
    assert.equal(frames[0].data[1], 80);
    assert.equal(frames[0].viewport_width, 800);
    assert.equal(frames[0].viewport_height, 600);
    assert.equal(frames[0].width, 800);
    const observation = await browsers.snapshot(
      host,
      'live-browser',
      {},
      { session_id: 'agent-a' },
    );
    assert.equal(observation.control.controller_session_id, 'agent-a');
    const first = await browsers.screenshot(host, 'live-browser', { session_id: 'agent-a' });
    assert.equal(first.page_revision, observation.page_revision);
    let owner = await browsers.takeControl(host, 'live-browser', 'viewer-a');
    await assert.rejects(
      browsers.action(
        host,
        'live-browser',
        { action: 'click', selector: '#count' },
        {},
        { session_id: 'agent-a', expected_revision: observation.page_revision },
      ),
      { code: 'BROWSER_OWNER_CONTROLLED' },
    );
    let sequence = 0;
    const send = async (input: BrowserOwnerInput['input']) => {
      owner = await browsers.input(host, 'live-browser', {
        owner_id: 'viewer-a',
        control_epoch: owner.control_epoch,
        viewport_epoch: owner.viewport_epoch,
        sequence: ++sequence,
        input,
      });
      return owner;
    };
    await send({ type: 'down', x: 80, y: 40, button: 'left' });
    await send({ type: 'up', x: 80, y: 40, button: 'left' });
    await send({ type: 'text', text: '同一个页面，中文输入' });
    const page = browsers.live.get('live-browser')!.page;
    await page.evaluate(() => { document.title = 'Updated asynchronously'; });
    await until(() => browsers.liveState(host, 'live-browser').title === 'Updated asynchronously', 3000);
    assert.equal(await page.locator('#entry').inputValue(), '同一个页面，中文输入');
    assert.match((await browsers.snapshot(host, 'live-browser')).text, /同一个页面，中文输入/);
    await send({ type: 'down', x: 80, y: 110, button: 'left' });
    await send({ type: 'up', x: 80, y: 110, button: 'left' });
    assert.equal(await page.locator('#count').innerText(), 'Clicks: 1');
    await until(() => frames.some((frame) => frame.page_revision >= owner.page_revision));
    assert.notDeepEqual(frames[0].data, frames.at(-1)!.data);
    const oldViewport = owner.viewport_epoch;
    await send({ type: 'resize', width: 640, height: 480 });
    assert.ok(owner.viewport_epoch > oldViewport);
    await assert.rejects(
      browsers.input(host, 'live-browser', {
        owner_id: 'viewer-a',
        control_epoch: owner.control_epoch,
        viewport_epoch: oldViewport,
        sequence: ++sequence,
        input: { type: 'down', x: 20, y: 20 },
      }),
      { code: 'BROWSER_VIEWPORT_CHANGED' },
    );
    await until(() =>
      frames.some(
        (frame) => frame.viewport_width === 640 && frame.viewport_epoch === owner.viewport_epoch,
      ),
    );
    await assert.rejects(send({ type: 'navigate', url: 'https://example.com/' }), {
      code: 'SCOPE_DENIED',
    });
    assert.equal(new URL(page.url()).origin, origin);
    await send({ type: 'key_down', key: 'Control' });
    await send({ type: 'down', x: 400, y: 300, button: 'left' });
    await browsers.disconnectOwner(host, 'live-browser', 'viewer-a');
    const events = await page.evaluate(() => (window as any).events);
    assert.ok(
      events.some(
        (event: any) => event.type === 'keyup' && event.key === 'Control' && event.ctrl === false,
      ),
    );
    assert.equal(events.at(-1).type, 'mouseup');
    assert.equal(events.at(-1).buttons, 0);
    assert.equal(browsers.liveState(host, 'live-browser').mode, 'owner');
    owner = await browsers.takeControl(host, 'live-browser', 'viewer-a');
    const returned = await browsers.returnControl(
      host,
      'live-browser',
      'viewer-a',
      owner.control_epoch,
    );
    const result = await browsers.action(
      host,
      'live-browser',
      { action: 'click', selector: '#count' },
      {},
      { session_id: 'agent-a', expected_revision: returned.page_revision },
    );
    assert.match(result.text, /Clicks: 2/);
    assert.equal(result.page_revision, browsers.liveState(host, 'live-browser').page_revision);
    await until(() => frames.some((frame) => frame.page_revision >= result.page_revision));
    const slowGate = deferred();
    const slowFrames: number[] = [];
    const stopSlow = await browsers.subscribeFrames(host, 'live-browser', async (frame) => {
      slowFrames.push(frame.sequence);
      if (slowFrames.length === 1) await slowGate.promise;
    });
    await until(() => slowFrames.length === 1);
    for (const color of ['#f00', '#0f0', '#00f', '#ff0']) {
      const before = frames.at(-1)!.sequence;
      await page.evaluate((value) => {
        document.body.style.background = value;
      }, color);
      await until(() => frames.at(-1)!.sequence > before);
    }
    const latestSequence = frames.at(-1)!.sequence;
    assert.equal(slowFrames.length, 1, 'A slow viewer has only one callback in flight.');
    slowGate.resolve();
    await until(() => slowFrames.length >= 2);
    assert.ok(
      slowFrames[1] >= latestSequence,
      'Slow viewers skip superseded frames and receive the latest one.',
    );
    await stopSlow();
    await unsubscribe();
    assert.equal(browsers.liveState(host, 'live-browser').watchers, 0);
    assert.equal(browsers.liveState(host, 'live-browser').streaming, false);
    const stoppedAt = frames.length;
    await page.evaluate(() => {
      document.body.style.background = '#f0f';
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(frames.length, stoppedAt);
    assert.throws(
      () => browsers.liveState({ config: { workspace: { id: 'other' } } } as Host, 'live-browser'),
      { code: 'NOT_FOUND' },
    );
    await browsers.close(host, 'live-browser');
    assert.equal(page.isClosed(), true);
  },
);
