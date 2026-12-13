import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { build } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium } from 'playwright-core';
import { createFixture } from '../scripts/fixture.ts';
import { Host } from '../packages/p0-host/src/host.ts';
import { CrossnodeError } from '../packages/contracts/src/error.ts';
import { WorkbenchServer } from '../packages/workbench/server.ts';
import { bootstrapElementId } from '../packages/workbench/bootstrap-contract.ts';
import type { WorkbenchBootstrap } from '../packages/workbench/src/lib-bootstrap.ts';

const second = 'saved-project';
const savedChat = 'chat-saved';
const draftKey = 'crossnode.chat-text.v1.' + second + '.conversation%3A' + savedChat;

test('an uncommitted React render cannot consume the saved list or conversation', async () => {
  const data = { sessions: { project_id: second, conversations: [{id: savedChat}],
    active: {conversation_id: savedChat, preview_messages: [{assistant_text: 'tail'}]} } };
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const modulePath = '../packages/workbench/src/lib-bootstrap.ts?uncommitted';
  let bootstrap: typeof import('../packages/workbench/src/lib-bootstrap.ts');
  try {
    Object.defineProperty(globalThis, 'document', { configurable: true, value: {
      getElementById: (id: string) => id === bootstrapElementId ? { textContent: JSON.stringify(data), remove() {} } : null,
    } });
    bootstrap = await import(modulePath);
  } finally {
    if (original) Object.defineProperty(globalThis, 'document', original);
    else Reflect.deleteProperty(globalThis, 'document');
  }
  const Preview = ({project}: {project: string}) => {
    const list = bootstrap.useBootstrapSessionList(project);
    const active = bootstrap.useBootstrapConversation(project, savedChat);
    return [list?.[0]?.id, active?.preview_messages?.[0]?.assistant_text].join('/');
  };
  // Static rendering runs hook initializers without committing layout effects.
  assert.equal(renderToStaticMarkup(createElement(Preview, {project: 'other'})), '/');
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(renderToStaticMarkup(createElement(Preview, {project: second})), savedChat + '/tail');
  }
});

async function restart(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-startup-restore-'));
  const fixture = await createFixture(path.join(dir, 'fixture'));
  const assetsRoot = path.join(dir, 'assets');
  await fs.mkdir(assetsRoot);
  await fs.copyFile('packages/workbench/src/index.html', path.join(assetsRoot, 'index.html'));
  const options = { assetsRoot, connectionServiceDirectory: path.join(dir, 'service'), allowQuotaReads: false };
  const start = async () => {
    const host = await Host.open(fixture.config);
    await host.listen();
    const server = new WorkbenchServer(host, options);
    server.backend.catalogRefresh?.stop();
    server.backend.accountRefresh?.stop();
    server.backend.prepareFreshClaudeConversation = async () => {};
    await server.listen();
    return { host, server, close: async () => { await server.close(); await host.close(); } };
  };
  let running = await start();
  t.after(async () => {
    await running.close();
    const actual = await fs.realpath(dir);
    assert.equal(path.dirname(actual), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(actual).startsWith('crossnode-startup-restore-'));
    await fs.rm(actual, { recursive: true, maxRetries: 3 });
  });
  const b = running.server.backend;
  const root = path.join(dir, second);
  await fs.mkdir(root);
  await b.dispatchProject('projects.register', { id: second, name: 'Saved project', root });
  b.agentProfiles.create({ id: 'profile', name: 'Test', provider: 'claude', node_id: 'local',
    executable: path.join(dir, 'unused-test-agent.exe') });
  const primary = fixture.config.workspace.id;
  for (const [id, project_id] of [['chat-default', primary], [savedChat, second]]) {
    b.conversations.create({ id, project_id, agent_profile_id: 'profile', expected_profile_revision: 1 });
    for (const part of ['older', 'latest']) {
      const turn = part + '-' + id;
      const now = new Date().toISOString();
      b.db.prepare(`INSERT INTO conversation_turns(id,conversation_id,key,request_hash,text,assistant_text,status,context_reset,created_at,updated_at)
        VALUES(?,?,?,'fixture','question',?,'succeeded',0,?,?)`).run(turn, id, turn, 'answer-' + turn, now, now);
      b.db.prepare(`INSERT INTO agent_sessions(id,project_id,node_id,grant_id,provider,key,request_hash,request_json,status,native_session_id,result_json,created_at,updated_at)
        VALUES(?,?,'local','fixture','claude',?,'fixture','{}','succeeded',?,'{}',?,?)`).run(turn, project_id, turn, 'native-' + turn, now, now);
    }
  }
  b.preferences.set('zh-CN', { project_id: second, view: 'sessions', item: savedChat });
  b.db.prepare('INSERT INTO workbench_chat_storage(key,value) VALUES(?,?)').run(draftKey, 'old draft');
  await running.close();
  running = await start();
  return { server: running.server, primary, assetsRoot };
}

async function seed(server: WorkbenchServer): Promise<WorkbenchBootstrap> {
  const launch = await fetch(server.issueLaunchLink(), { redirect: 'manual' });
  assert.equal(launch.status, 303);
  const html = await (await fetch(new URL('/', launch.url), {
    headers: { cookie: launch.headers.get('set-cookie')!.split(';')[0] },
  })).text();
  const body = html.split(`id="${bootstrapElementId}" type="application/json">`)[1]?.split('</script>')[0];
  assert.ok(body);
  return JSON.parse(body);
}

test('startup previews the saved closed project only, without opening it or warming an agent', async t => {
  const { server, primary } = await restart(t);
  const b = server.backend;
  const warm = t.mock.method(b, 'prewarmRuntime', () => {});
  const opening = t.mock.method(b, 'open');
  const pending = t.mock.method(b, 'pendingSummary');
  const unread = t.mock.method(b.projections, 'unreadSummary');
  for (let i = 0; i < 41; i++) {
    b.conversations.create({ id: 'chat-other-' + i, project_id: second, agent_profile_id: 'profile', expected_profile_revision: 1 });
  }
  const first = await seed(server);
  assert.equal(first.pending, undefined);
  assert.equal(first.unread_counts, undefined);
  assert.equal(unread.mock.callCount(), 0);
  assert.equal(pending.mock.callCount(), 0);
  assert.ok(first.stream_cursors?.system);
  let yielded = false;
  setImmediate(() => { yielded = true; });
  const expected = b.conversations.unreadCounts();
  assert.deepEqual(await b.conversations.unreadCountsInBatches(), expected);
  assert.ok(yielded, 'the Host processes other work between cold catalogue batches');
  assert.equal(first.sessions?.conversations?.length, 40);
  assert.ok(!first.sessions?.conversations?.some(chat => chat.id === savedChat), 'saved chat is off the first page');
  assert.equal(first.sessions?.project_id, second);
  assert.equal(first.sessions?.active?.conversation_id, savedChat);
  assert.deepEqual(first.sessions.active.preview_messages?.map(row => row.assistant_text), ['answer-latest-chat-saved']);
  assert.equal(first.sessions.active.preview_messages?.[0].changes_summary, undefined);
  assert.equal(first.sessions.active.messages, undefined);
  assert.equal(first.stream_cursors?.['project:' + second], undefined);
  assert.equal(first.projects?.find(p => p.id === second)?.open, false);
  assert.equal(b.hosts.has(second), false);
  assert.equal(opening.mock.callCount(), 0);
  assert.equal(warm.mock.callCount(), 0);
  b.preferences.set('zh-CN', { project_id: second, view: 'sessions', item: 'chat-default' });
  assert.equal((await seed(server)).sessions?.active, undefined, 'a different project cannot supply the tail');
  b.preferences.set('zh-CN', { project_id: primary, view: 'sessions', item: 'chat-default' });
  const normal = await seed(server);
  assert.equal(normal.sessions?.active?.messages?.length, 2);
  assert.equal(normal.sessions?.active?.preview_messages, undefined);
  assert.ok(normal.stream_cursors?.['project:' + primary]);
  b.preferences.set('zh-CN', { project_id: second, view: 'sessions', item: savedChat });
  b.db.prepare('INSERT INTO project_removals VALUES(?,?)').run(second, new Date().toISOString());
  const removed = await seed(server);
  assert.ok(!removed.projects?.some(p => p.id === second));
  assert.notEqual(removed.sessions?.project_id, second);
});

test('a slow saved project opens once while its real composer accepts drafts and preserves focus', {
  timeout: 60000, skip: process.platform !== 'win32',
}, async t => {
  const { server, assetsRoot } = await restart(t);
  await compileWorkbench(assetsRoot);
  const b = server.backend;
  const realOpen = b.openNew.bind(b);
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(b, 'openNew', async (id: string) => {
    if (id === second) await hold;
    return realOpen(id);
  });
  const methods: string[] = [];
  const invoke = b.invoke.bind(b);
  t.mock.method(b, 'invoke', async (input: {method: string}) => {
    methods.push(input.method);
    if (input.method === 'conversations.send') throw new Error('Unexpected send');
    return invoke(input);
  });
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1360, height: 768 } });
    page.setDefaultTimeout(9000);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      const phases: unknown[] = [];
      Object.assign(window, {
        __crossnodeCustomChrome: true,
        __TAURI_INTERNALS__: { invoke: async (method: string, payload: unknown) => {
          if (method === 'startup_phase') {
            phases.push(payload);
            throw new Error('unavailable desktop diagnostics');
          }
        }},
        startupTestPhases: phases,
      });
    });
    await page.goto(server.issueLaunchLink(), {waitUntil: 'domcontentloaded'});
    const input = page.locator('.chat-composer .chat-input:visible').first();
    const readText = () => input.evaluate(e => e instanceof HTMLTextAreaElement ? e.value : e.textContent);
    await input.waitFor();
    assert.equal(await readText(), 'old draft');
    await page.getByText('正在打开项目，可先写草稿', { exact: true }).first().waitFor();
    await page.getByText('answer-latest-chat-saved', { exact: true }).first().waitFor();
    assert.equal(await page.getByText('answer-older-chat-saved', { exact: true }).count(), 0);
    assert.equal(b.hosts.has(second), false);
    assert.equal(methods.filter(m => m === 'projects.open').length, 1);
    assert.ok(!methods.includes('conversations.prepare'));
    assert.ok(!methods.includes('conversations.messages'));
    const marks = () => page.evaluate(() => (window as unknown as {startupTestPhases: {phase:string}[]}).startupTestPhases);
    await page.waitForFunction(() => performance.getEntriesByName('crossnode.startup.editable').length === 1);
    const previewMarks = (await marks()).map(row => row.phase);
    assert.ok(previewMarks.includes('editable') && previewMarks.includes('latest_turn'));
    assert.ok(!previewMarks.includes('text_ready') && !previewMarks.includes('button_ready'));
    const handle = await input.elementHandle();
    await input.fill('draft edited while opening');
    await input.press('Enter');
    const send = page.locator('button.chat-send').first();
    assert.ok(await send.isDisabled());
    assert.equal(await readText(), 'draft edited while opening');
    release();
    await page.getByText('answer-older-chat-saved', { exact: true }).first().waitFor();
    await page.locator('button.chat-send:enabled').first().waitFor();
    assert.equal(await page.getByText('正在打开项目，可先写草稿', { exact: true }).count(), 0);
    assert.equal(await readText(), 'draft edited while opening');
    assert.ok(await handle!.evaluate(e => document.activeElement === e), 'same editor and keyboard focus');
    assert.equal(methods.filter(m => m === 'projects.open').length, 1);
    assert.equal(methods.includes('conversations.send'), false);
    assert.equal(b.hosts.has(second), true);
    await page.waitForFunction(() => performance.getEntriesByName('crossnode.startup.button_ready').length === 1);
    const reports = await marks();
    assert.ok(reports.every(row => Object.keys(row).join() === 'phase'));
    assert.deepEqual(reports.map(row => row.phase).sort(),
      ['button_ready','editable','latest_turn','project','shell','text_ready']);
    assert.deepEqual(errors, []);
  } finally {
    release();
    await browser.close();
  }
});

function addHistory(b: WorkbenchServer['backend'], project: string, count: number, size: number) {
  const now = new Date().toISOString();
  const turns = b.db.prepare(`INSERT INTO conversation_turns(id,conversation_id,key,request_hash,text,assistant_text,status,context_reset,created_at,updated_at)
    VALUES(?,'chat-default',?,'fixture','question',?,'succeeded',0,?,?)`);
  const sessions = b.db.prepare(`INSERT INTO agent_sessions(id,project_id,node_id,grant_id,provider,key,request_hash,request_json,status,native_session_id,result_json,created_at,updated_at)
    VALUES(?,?,'local','fixture','claude',?,'fixture','{}','succeeded',?,'{}',?,?)`);
  for (let i = 0; i < count; ++i) {
    const id = 'history-' + i;
    turns.run(id, id, 'reply-' + i + ' ' + 'text '.repeat(size), now, now);
    sessions.run(id, project, id, 'native-' + id, now, now);
  }
  b.preferences.set('zh-CN', { project_id: project, view: 'sessions', item: 'chat-default' });
}

test('initial history keeps a bounded contiguous tail and treats oversized text as a preview only', async t => {
  const { server, primary } = await restart(t);
  const b = server.backend;
  addHistory(b, primary, 48, 9000);
  const calls = t.mock.method(b.conversations, 'messages');
  const active = (await seed(server)).sessions?.active;
  assert.equal(calls.mock.callCount(), 1);
  assert.equal((calls.mock.calls[0].arguments[0] as {limit:number}).limit, 4);
  assert.equal(active?.messages, undefined);
  const tail = active?.preview_messages ?? [];
  assert.ok(tail.length > 0 && tail.length < 4);
  assert.ok(JSON.stringify(tail).length <= 256 * 1024);
  assert.equal(tail.at(-1)?.id, 'history-47');
  assert.equal(active?.preview_before, tail[0].id);
  const page = b.conversations.messages({ conversation_id: 'chat-default', limit: 40 - tail.length, before: active.preview_before });
  assert.deepEqual([...page, ...tail].map(item => item.id), Array.from({length:40}, (_,i) => 'history-' + (i+8)));
  b.db.prepare('UPDATE conversation_turns SET assistant_text=? WHERE id=?').run('large-reply '.repeat(30000), 'history-47');
  const large = (await seed(server)).sessions?.active;
  assert.equal(large?.messages, undefined);
  assert.equal(large?.preview_before, undefined);
  assert.equal(large?.preview_excerpt?.length, 1600);
  assert.equal(b.conversations.messages({ conversation_id: 'chat-default', limit: 1 })[0].assistant_text.length, 360000);
});

test('long chat shows its tail before the prefix request returns, then pages without gaps', {
  timeout: 60000, skip: process.platform !== 'win32',
}, async t => {
  const { server, primary, assetsRoot } = await restart(t);
  await compileWorkbench(assetsRoot);
  const b = server.backend;
  addHistory(b, primary, 48, 240);
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const reads: Array<{limit: number; before?: string}> = [];
  const invoke = b.invoke.bind(b);
  t.mock.method(b, 'invoke', async (input: {method: string; params: {limit:number;before?:string}}) => {
    if (input.method === 'conversations.messages') {
      reads.push(input.params);
      if (reads.length === 1) await hold;
    }
    return invoke(input);
  });
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
  try {
    const page = await browser.newPage({viewport:{width:1360,height:768}});
    page.setDefaultTimeout(10000);
    await page.goto(server.issueLaunchLink());
    const turns = page.locator('.chat-turn[data-turn-id]');
    await page.locator('[data-turn-id="history-47"]').waitFor();
    assert.equal(await turns.count(), 4);
    await page.waitForFunction(() => performance.getEntriesByName('crossnode.startup.text_ready').length === 1);
    assert.equal(await page.evaluate(() => performance.getEntriesByName('crossnode.startup.button_ready').length), 0,
      'no draft means the editor can accept text, not that a send button is already enabled');
    assert.equal(reads[0]?.before, 'history-44');
    assert.equal(reads[0]?.limit, 36);
    assert.equal(reads.filter(row => row.before === 'history-44').length, 1, 'reuse the startup prefix');
    const log = page.locator('.chat-log');
    const anchor = page.locator('[data-turn-id="history-46"]');
    await log.evaluate(element => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, bubbles: true }));
      element.scrollTop = element.scrollHeight - element.clientHeight - 220;
    });
    await page.waitForFunction(() => {
      const log = document.querySelector('.chat-log')!;
      return log.scrollTop > 0 && log.scrollHeight - log.clientHeight - log.scrollTop > 150;
    });
    const previous = await anchor.evaluate(element => element.getBoundingClientRect().top);
    release();
    await page.locator('[data-turn-id="history-8"]').waitFor({state:'attached'});
    assert.equal(await turns.count(), 40);
    assert.equal(reads.filter(row => row.before === 'history-44').length, 1);
    const current = await anchor.evaluate(element => element.getBoundingClientRect().top);
    assert.ok(Math.abs(previous - current) < 4, 'reading position moved from ' + previous + ' to ' + current);
    assert.equal(await page.getByText('新内容', {exact:true}).count(), 0);
    await page.getByRole('button', { name: '更早的消息', exact: true }).click();
    await page.locator('[data-turn-id="older-chat-default"]').waitFor({state:'attached'});
    const ids = await turns.evaluateAll(nodes => nodes.map(element => element.getAttribute('data-turn-id')));
    assert.deepEqual(ids, ['older-chat-default', 'latest-chat-default', ...Array.from({length:48}, (_,i) => 'history-' + i)]);
  } finally {
    release();
    await browser.close();
  }
});

test('only Traditional Chinese loads the dictionary and a late load cannot undo a newer locale', {
  timeout: 60000, skip: process.platform !== 'win32',
}, async t => {
  const { server, primary, assetsRoot } = await restart(t);
  await compileWorkbench(assetsRoot);
  const saved = { project_id: primary, view: 'sessions' as const, item: 'chat-default' };
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
  const dictionary = '**/chunks/lib-zh-tw-*.js';
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  try {
    for (const locale of ['zh-CN', 'en'] as const) {
      server.backend.preferences.set(locale, saved);
      const page = await browser.newPage();
      page.setDefaultTimeout(10000);
      let requests = 0;
      await page.route(dictionary, async route => { requests++; await hold; await route.continue(); });
      await page.goto(server.issueLaunchLink());
      const editor = page.locator('.chat-composer .chat-input:visible').first();
      await editor.fill('原始输入 unchanged');
      assert.equal(requests, 0);
      if (locale === 'en') {
        const change = async (next: string) => page.evaluate(lang => {
          window.dispatchEvent(new StorageEvent('storage', {key:'crossnode.locale', newValue:JSON.stringify(lang)}));
        }, next);
        const started = page.waitForRequest(dictionary);
        await change('zh-TW');
        await started;
        await change('zh-CN');
        const finished = page.waitForResponse(dictionary);
        release();
        await finished;
        await page.waitForFunction(() => document.documentElement.lang === 'zh-CN');
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
        assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN');
        await change('zh-TW');
        await page.waitForFunction(() => document.documentElement.lang === 'zh-TW');
        assert.equal(requests, 1);
        assert.equal(await editor.evaluate(e => e instanceof HTMLTextAreaElement ? e.value : e.textContent), '原始输入 unchanged');
      }
      await page.close();
    }
    server.backend.preferences.set('zh-TW', saved);
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    await page.addInitScript(() => {
      const observer = new MutationObserver(() => {
        if (!document.getElementById('root')?.textContent) return;
        document.documentElement.dataset.firstLang = document.documentElement.lang;
        observer.disconnect();
      });
      observer.observe(document, { childList: true, subtree: true });
    });
    await page.goto(server.issueLaunchLink());
    await page.getByRole('button', {name: '設定', exact: true}).first().waitFor();
    assert.equal(await page.locator('html').getAttribute('data-first-lang'), 'zh-TW');
    const offline = await browser.newPage();
    offline.setDefaultTimeout(10000);
    await offline.route(dictionary, route => route.abort());
    await offline.goto(server.issueLaunchLink());
    await offline.locator('.chat-composer .chat-input:visible').first().waitFor();
    assert.equal(await offline.locator('html').getAttribute('lang'), 'zh-CN');
    assert.equal(server.backend.preferences.get().locale, 'zh-TW', 'a transient load failure must not rewrite the preference');
  } finally {
    release();
    await browser.close();
  }
});

test('an empty workspace records no send milestone and reload does not create a second sample', {
  timeout: 45000, skip: process.platform !== 'win32',
}, async t => {
  const { server, assetsRoot, primary } = await restart(t);
  await compileWorkbench(assetsRoot);
  const b = server.backend;
  b.db.prepare('UPDATE conversations SET archived_at=? WHERE project_id=?').run(new Date().toISOString(), primary);
  b.preferences.set('zh-CN', {project_id:primary, view:'sessions', item:null});
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    await page.goto(server.issueLaunchLink());
    await page.waitForFunction(() => performance.getEntriesByName('crossnode.startup.empty_workspace').length === 1);
    const marks = () => page.evaluate(() => performance.getEntriesByType('mark').map(e => e.name)
      .filter(name => name.startsWith('crossnode.startup.')));
    assert.ok(!(await marks()).some(name => /editable|button_ready|text_ready|follow_up_ready/.test(name)));
    await page.reload();
    await page.getByText('开始一段新对话', {exact:true}).first().waitFor();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
    assert.deepEqual(await marks(), []);
  } finally { await browser.close(); }
});

async function compileWorkbench(assetsRoot: string) {
  await build({
    entryPoints: ['packages/workbench/src/app.tsx'], bundle: true, outdir: assetsRoot, minify: true,
    // Keep the lazy sessions boundary. A single bundle can hide discarded
    // initial renders that must leave the bootstrap available for the retry.
    splitting: true, chunkNames: 'chunks/[name]-[hash]', target: 'es2022',
    platform: 'browser', format: 'esm', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.png': 'empty', '.jpg': 'empty', '.webp': 'empty', '.mp4': 'empty', '.svg': 'empty', '.woff': 'empty', '.woff2': 'empty' },
  });
}

test('deep links win over a saved preview and a failed restore waits for explicit retry', {
  timeout: 60000, skip: process.platform !== 'win32',
}, async t => {
  const { server, primary, assetsRoot } = await restart(t);
  await compileWorkbench(assetsRoot);
  const b = server.backend;
  let attempts = 0;
  const open = b.openNew.bind(b);
  t.mock.method(b, 'openNew', async (id: string) => {
    if (id === second && ++attempts === 1) throw new CrossnodeError('BUSY', 'Test project is busy');
    return open(id);
  });
  const browser = await chromium.launch({executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true});
  try {
    const deep = await browser.newPage();
    deep.setDefaultTimeout(8000);
    await deep.goto(server.issueLaunchLink() + '#/p/' + primary + '/sessions/chat-default');
    await deep.getByText('answer-latest-chat-default', { exact: true }).first().waitFor();
    assert.equal(attempts, 0);
    assert.equal(b.hosts.has(second), false);
    await deep.close();
    b.preferences.set('zh-CN', { project_id: second, view: 'sessions', item: savedChat });
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    await page.goto(server.issueLaunchLink());
    const retry = page.getByRole('button', { name: '重试', exact: true });
    await retry.waitFor();
    assert.equal(attempts, 1);
    await retry.click();
    await page.getByText('answer-older-chat-saved', { exact: true }).first().waitFor();
    assert.equal(attempts, 2);
    assert.equal(b.hosts.has(second), true);
  } finally {
    await browser.close();
  }
});
