import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { EventEmitter, once } from 'node:events';
import { Readable } from 'node:stream';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm, writeFile, readFile, link, mkdir, symlink, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright-core';
import { Files } from '../packages/p0-host/src/files.ts';
import { CrossnodeError } from '../packages/contracts/src/index.ts';
import { captureSmartScreenshot, executeBrowserStep, inspectSendSubmission, type BrowserActionExecutionContext } from '../packages/coordinator/src/browser-actions.ts';
import { BrowserAxTracker } from '../packages/coordinator/src/browser-ax.ts';
import { maxRpcAttachmentBytes } from '../packages/coordinator/src/artifacts.ts';
import { BrowserObserver, guardUnobservedDownloads, sanitizeDownloadFilename } from '../packages/coordinator/src/browser-observer.ts';
import { BrowserProfileStore } from '../packages/coordinator/src/browser-daemon.ts';
import { BUILTIN_WEB_AI_RECIPES, hubProfileId, webAiRecipe, verificationVisible } from '../packages/coordinator/src/browser-web-ai-hub.ts';
import { taskBrowserProcedures } from '../packages/coordinator/src/task-browser-contracts.ts';
import { TaskBrowsers } from '../packages/coordinator/src/task-browsers.ts';
import type { Browsers } from '../packages/coordinator/src/browsers.ts';
import type { Host } from '../packages/p0-host/src/host.ts';
import { BrowserLive } from '../packages/coordinator/src/browser-live.ts';
import { webAiHubSites } from '../packages/contracts/src/browser-target.ts';

async function workspace(t: TestContext) {
  const root = await mkdtemp(path.join(realpathSync.native(os.tmpdir()), 'cn-hub-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'sample.txt'), 'hello 文件');
  return root;
}

function context(overrides: Record<string, unknown>): BrowserActionExecutionContext {
  return {
    docEpoch: () => 1,
    observer: { getPendingDialog: () => null },
    ...overrides,
  } as BrowserActionExecutionContext;
}

test('Web AI Hub aliases are persistent, project-scoped and never resurrect archived logins', async t => {
  const root = await workspace(t);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const profiles = new BrowserProfileStore(db, root);
  const a = hubProfileId(profiles, 'p1');
  assert.equal(hubProfileId(new BrowserProfileStore(db, root), 'p1'), a);
  assert.notEqual(hubProfileId(profiles, 'p2'), a);
  assert.equal(profiles.archive(a), true);
  assert.notEqual(hubProfileId(profiles, 'p1'), a);
  for (const [site, url] of Object.entries(webAiHubSites)) assert.equal(webAiRecipe(url)?.site, site);
  for (const url of ['https://chatgpt.com.evil.example/', 'http://grok.com', 'https://labs.google/fx/tools/flowevil', 'https://user:pass@grok.com'])
    assert.equal(webAiRecipe(url), undefined);
  const request = { id: 'browser-1', project_id: 'proj', target: { kind: 'conversation', id: 'conv' },
    url: webAiHubSites.chatgpt, profile_mode: 'named', profile_id: 'web-ai-hub' };
  const schema = taskBrowserProcedures['task_browsers.open'];
  assert.equal(schema.parse(request).profile_id, 'web-ai-hub');
  assert.equal(schema.safeParse({ ...request, profile_mode: 'ephemeral' }).success, false);
});

test('Web AI Hub owner open persists the correct id and rejects mismatched replays and foreign profiles', async t => {
  const root = await workspace(t);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE conversations(id, project_id, deleted_at);
    INSERT INTO conversations VALUES('conversation', 'local', NULL);
    CREATE TABLE browser_instances(id, status, last_url, origin, navigation_mode);`);
  const profiles = new BrowserProfileStore(db, root);
  const created: string[] = [];
  const browsers = {
    profiles, live: new Map(), prewarmEnabled: () => false, cleanupPending: () => false,
    create: async (_host: Host, args: Parameters<Browsers['create']>[1]) => {
      created.push(args.profile_id!);
      db.prepare("INSERT INTO browser_instances VALUES(?, 'running', ?, ?, 'public_web')")
        .run(args.id, args.url, new URL(args.url).origin);
    },
  };
  const tasks = new TaskBrowsers(db, browsers as unknown as Browsers, { list: () => [] } as never);
  const host = { config: { workspace: { id: 'local' } } } as Host;
  const target = { kind: 'conversation', id: 'conversation' } as const;
  const request = { id: 'hub', profile_mode: 'named', url: webAiHubSites.chatgpt } as const;
  const tab = await tasks.open(host, target, request);
  assert.equal(tab.profile_id, hubProfileId(profiles, 'local'));
  assert.equal(tab.recipe?.site, 'chatgpt');
  await tasks.open(host, target, { ...request, profile_id: 'web-ai-hub' });
  assert.deepEqual(created, [tab.profile_id]);
  await assert.rejects(tasks.open(host, target, { ...request, profile_mode: 'ephemeral' }), { code: 'IDEMPOTENCY_CONFLICT' });
  await assert.rejects(tasks.open(host, target, { ...request, id: 'other', url: 'https://example.org' }), { code: 'SCOPE_DENIED' });
  await assert.rejects(tasks.open(host, target, { ...request, id: 'foreign', profile_id: hubProfileId(profiles, 'other') }), { code: 'SCOPE_DENIED' });
});

test('authorization happens before page access for every upload mode', async t => {
  const root = await workspace(t);
  await mkdir(path.join(root, 'dir'));
  await link(path.join(root, 'sample.txt'), path.join(root, 'alias.txt'));
  const ctx = context({ uploadRoot: root });
  for (const upload_mode of ['auto', 'file_chooser', 'drop', 'paste', 'input'] as const) {
    for (const [file, code] of [
      ['../outside.txt', 'SCOPE_DENIED'], ['.env', 'SCOPE_DENIED'], ['.git/config', 'SCOPE_DENIED'],
      ['dir\\id_ed25519', 'SCOPE_DENIED'], ['private.pem', 'SCOPE_DENIED'], ['missing.txt', 'NOT_FOUND'], ['dir', 'INVALID_REQUEST'],
      ['alias.txt', 'PATH_UNSUPPORTED'],
    ] as const) {
      await assert.rejects(executeBrowserStep(ctx, { action: 'upload', paths: [file], upload_mode }), { code });
    }
  }
  await assert.rejects(executeBrowserStep(ctx, { action: 'drop_files', paths: [] }), { code: 'INVALID_REQUEST' });
});

test('chooser listener precedes click, delivers exactly once and reports only basenames', async t => {
  const root = await workspace(t);
  const events: unknown[] = [];
  const handle = { click: async () => events.push('click'), dispose: async () => events.push('disposed') };
  const ctx = context({
    uploadRoot: root, onUpload: (progress: unknown) => events.push(progress),
    page: {
      locator: () => ({ count: async () => 1, elementHandle: async () => handle }),
      waitForEvent: async (name: string) => {
        events.push(name);
        return { setFiles: async (paths: string[]) => events.push(paths) };
      },
    },
  });
  await executeBrowserStep(ctx, { action: 'upload', selector: 'button', paths: ['sample.txt'], upload_mode: 'file_chooser' });
  assert.deepEqual(events, [
    { state: 'uploading', files: ['sample.txt'], total: 1 },
    'filechooser', 'click', [path.join(root, 'sample.txt')],
    { state: 'done', files: ['sample.txt'], total: 1 }, 'disposed',
  ]);
});

test('the grant checkout wins over primary and a revoked chooser cannot send bytes', async t => {
  const primary = await workspace(t);
  const checkout = await workspace(t);
  const seen: string[][] = [];
  let revoked = false;
  let revokeOnClick = false;
  const ctx = context({
    files: await Files.open(primary),
    resolveUploadFiles: async () => Files.open(checkout),
    beforeUpload: () => { if (revoked) throw new CrossnodeError('SCOPE_DENIED', 'revoked'); },
    page: {
      locator: () => ({ count: async () => 1, elementHandle: async () => ({
        click: async () => { revoked = revokeOnClick; }, dispose: async () => {},
      }) }),
      waitForEvent: async () => ({ setFiles: async (files: string[]) => { seen.push(files); } }),
    },
  });
  const step = { action: 'upload' as const, selector: 'button', upload_mode: 'file_chooser' as const, paths: ['sample.txt'] };
  await executeBrowserStep(ctx, step);
  await assert.rejects(executeBrowserStep(ctx, { ...step, paths: [path.join(primary, 'sample.txt')] }), { code: 'SCOPE_DENIED' });
  revokeOnClick = true;
  await assert.rejects(executeBrowserStep(ctx, step), { code: 'SCOPE_DENIED' });
  assert.deepEqual(seen, [[path.join(checkout, 'sample.txt')]]);
});

test('stream settlement requires nonempty text and respects the visible stop button and deadline', async () => {
  const output = ['', 'one', 'one', 'one two'];
  const ctx = context({ page: { locator: () => ({
    first: () => ({ isVisible: async () => output.length > 1 }),
    last: () => ({ innerText: async () => output.shift() ?? '' }),
  }) } });
  const args = { action: 'wait_for', wait_state: 'stable', stable_ms: 100, stop_selector: 'button', timeout_ms: 1500 } as const;
  assert.deepEqual(await executeBrowserStep(ctx, args), { final_text: 'one two', final_text_truncated: false });
  await assert.rejects(executeBrowserStep(ctx, { ...args, timeout_ms: 130 }), { code: 'TIMEOUT' });
});

test('annotated screenshot disposes the overlay even when compression fails', async () => {
  const cleanup: string[] = [];
  const page = {
    evaluateHandle: async () => ({ evaluate: async () => cleanup.push('remove'), dispose: async () => cleanup.push('dispose') }),
    screenshot: async () => Buffer.alloc(2),
  };
  const ax = { capture: async () => ({ refs: [{ ref: 'e1', bbox: { x: 1, y: 2, width: 3, height: 4 } }] }) };
  await assert.rejects(captureSmartScreenshot(page as never, ax as never, 1, { annotate_refs: true }, 1), { code: 'OUTPUT_LIMIT' });
  assert.deepEqual(cleanup, ['remove', 'dispose']);
});

test('Edge integration: upload, drop, paste, rich editor, stable output, SoM and verification pause',
  { skip: process.platform !== 'win32', timeout: 45_000 }, async t => {
    const root = await workspace(t);
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    const ax = new BrowserAxTracker();
    const observer = new BrowserObserver(page);
    t.after(async () => { await ax.dispose(); await observer.dispose(); });
    const ctx = { page, observer, ax, docEpoch: () => 1, uploadRoot: root };
    await page.setContent(`
      <div><button id="near">Add</button><input id="file" type="file" hidden></div>
      <button id="choose" onclick="document.querySelector('#picker').click()">Choose</button>
      <input id="picker" type="file" hidden>
      <div id="zone">Drop here</div><div id="log"></div>
      <div class="ProseMirror" contenteditable="true"><p>old</p></div>
      <div id="response">start</div>
      <script>
        for (const name of ['dragenter','dragover','drop','paste']) document.querySelector('#zone').addEventListener(name, async event => {
          event.preventDefault();
          const log = document.querySelector('#log');
          log.textContent += name + ':';
          if (name === 'drop' || name === 'paste') {
            const file = (event.dataTransfer || event.clipboardData).files[0];
            log.textContent += file.name + ':' + file.type + ':' + await file.text();
          }
        });
        document.addEventListener('keydown', e => { if (e.key === 'Enter') document.title = 'sent'; });
        document.addEventListener('input', e => { if (e.target.isContentEditable) document.body.dataset.updated = 'yes'; });
      </script>`);
    const paths = ['sample.txt'];
    for (const [selector, input] of [['#file', '#file'], ['#near', '#file'], ['#choose', '#picker']] as const) {
      await page.locator(input).setInputFiles([]);
      await executeBrowserStep(ctx, { action: 'upload', paths, selector });
      assert.equal(await page.locator(input).evaluate(el => (el as HTMLInputElement).files?.[0]?.name), 'sample.txt');
    }
    await executeBrowserStep(ctx, { action: 'drop_files', paths, selector: '#zone' });
    await page.getByText('dragenter:dragover:drop:sample.txt:text/plain:hello 文件', { exact: true }).waitFor({ timeout: 3000 });
    await executeBrowserStep(ctx, { action: 'upload', paths, selector: '#zone', upload_mode: 'paste' });
    await page.getByText('paste:sample.txt:text/plain:hello 文件').waitFor({ timeout: 3000 });
    await executeBrowserStep(ctx, { action: 'fill', selector: '.ProseMirror', value: 'line1\nline2' });
    await executeBrowserStep(ctx, { action: 'type', selector: '.ProseMirror', value: '!' });
    assert.equal(await page.locator('.ProseMirror').innerText(), 'line1\nline2!');
    assert.equal(await page.locator('body').getAttribute('data-updated'), 'yes');
    assert.notEqual(await page.title(), 'sent');
    const enterCheck = await inspectSendSubmission(
      page,
      ax,
      1,
      { action: 'press', value: 'Enter' },
      { ...BUILTIN_WEB_AI_RECIPES.grokbot, editor: '.ProseMirror' },
    );
    assert.equal(enterCheck.isSend, true);
    assert.match(enterCheck.promptPreview, /line1/);
    const shiftCheck = await inspectSendSubmission(
      page,
      ax,
      1,
      { action: 'press', value: 'Enter', modifiers: ['Shift'] },
      { ...BUILTIN_WEB_AI_RECIPES.grokbot, editor: '.ProseMirror' },
    );
    assert.equal(shiftCheck.isSend, false);
    await page.evaluate(() => { setTimeout(() => { document.querySelector('#response')!.textContent = 'complete'; }, 75); });
    const stable = await executeBrowserStep(ctx, { action: 'wait_for', wait_state: 'stable', stable_ms: 200, selector: '#response' });
    assert.equal(stable?.final_text, 'complete');
    const base = await ax.capture(page, 1, { detail: 'compact' });
    const plain = await page.screenshot();
    const marked = await captureSmartScreenshot(page, ax, 1, { annotate_refs: true }, 1024 * 1024);
    assert.notDeepEqual(marked.bytes, plain);
    const diff = await ax.capture(page, 1, { detail: 'compact', diff: true });
    assert.equal(diff.diff_base_snapshot_id, base.snapshot_id);
    assert.equal(await page.locator('html > div[aria-hidden=true]').count(), 0);
    const live = new BrowserLive(page, 'hub', 'https://chatgpt.com', () => {}, 'public_web');
    try {
      await page.evaluate(() => { document.title = 'Just a moment...'; });
      assert.equal(await verificationVisible(page), true);
      await live.refreshAttention();
      assert.equal(live.state().attention?.reason, 'human_attention_required');
      await assert.rejects(live.runAction(undefined, async () => {}), { code: 'BROWSER_OWNER_CONTROLLED' });
      await page.evaluate(() => { document.title = 'Done'; });
      await live.refreshAttention();
      await live.runAction(undefined, async () => {});
    } finally { await live.close(); }
  });

test('sanitizeDownloadFilename blocks traversal, secrets, and Windows reserved names', () => {
  assert.equal(sanitizeDownloadFilename('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeDownloadFilename('a\\b\\report?.pdf'), 'report_.pdf');
  assert.match(sanitizeDownloadFilename('.env.production'), /^download-/);
  assert.match(sanitizeDownloadFilename('CON.txt'), /^download-/);
  assert.equal(sanitizeDownloadFilename('   ...  '), 'download.bin');
});

test('Edge integration: controlled auto-download saves inside workspace, deduplicates, and fails closed when unauthorized',
  { skip: process.platform !== 'win32', timeout: 45_000 }, async t => {
    const root = await workspace(t);
    const files = await Files.open(root);
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    t.after(() => browser.close());
    const context = await browser.newContext({ acceptDownloads: true });
    t.after(() => context.close());
    const page = await context.newPage();
    const ax = new BrowserAxTracker();
    const observer = new BrowserObserver(page);
    t.after(async () => { await ax.dispose(); await observer.dispose(); });
    await page.setContent(`
      <a id="dl" href="data:text/plain;charset=utf-8,hello-download-payload" download="ai-export.txt">Download</a>
      <a id="dl2" href="data:text/plain;charset=utf-8,second-payload" download="ai-export.txt">Download 2</a>
    `);
    const ctx = { page, observer, ax, docEpoch: () => 1, files };

    // 1. Authorized edit capture saves cleanly inside crossnode-downloads/
    const first = await observer.withDownloadCapture(async () => files, undefined, async () => {
      const waitDl = page.waitForEvent('download');
      await executeBrowserStep(ctx, { action: 'click', selector: '#dl' });
      await waitDl;
    });
    assert.equal(first.downloads.length, 1);
    assert.equal(first.downloads[0]!.status, 'saved');
    assert.equal(first.downloads[0]!.relative_path, 'crossnode-downloads/ai-export.txt');
    assert.equal(await readFile(path.join(root, first.downloads[0]!.relative_path!), 'utf8'), 'hello-download-payload');

    // 2. Duplicate filename auto-suffixes instead of overwriting
    const second = await observer.withDownloadCapture(async () => files, undefined, async () => {
      const waitDl = page.waitForEvent('download');
      await executeBrowserStep(ctx, { action: 'click', selector: '#dl2' });
      await waitDl;
    });
    assert.equal(second.downloads.length, 1);
    assert.equal(second.downloads[0]!.status, 'saved');
    assert.notEqual(second.downloads[0]!.relative_path, 'crossnode-downloads/ai-export.txt');
    assert.match(second.downloads[0]!.relative_path!, /^crossnode-downloads\/ai-export-[0-9a-f]{6}\.txt$/);
    assert.equal(await readFile(path.join(root, second.downloads[0]!.relative_path!), 'utf8'), 'second-payload');

    // 3. Unauthorized / read-only capture fails closed and cancels download
    const denied = await observer.withDownloadCapture(
      async () => { throw new CrossnodeError('SCOPE_DENIED', 'Read-only download denied.'); },
      undefined,
      async () => {
        const waitDl = page.waitForEvent('download');
        await executeBrowserStep(ctx, { action: 'click', selector: '#dl' });
        await waitDl;
      },
    );
    assert.equal(denied.downloads.length, 1);
    assert.equal(denied.downloads[0]!.status, 'denied');
    assert.equal(denied.downloads[0]!.relative_path, undefined);

    // 4. Snapshot diagnostics surfaces captured downloads
    const diag = observer.snapshot();
    assert.ok((diag.downloads?.length ?? 0) >= 3);
  });

function fakeDownload(read: () => Promise<void> = async () => {}) {
  const done = new EventEmitter();
  return {
    url: () => 'https://example.org/file',
    suggestedFilename: () => 'export.txt',
    createReadStream: async () => { await read(); return Readable.from(['contents']); },
    failure: async () => null,
    cancel: async () => { done.emit('cancel'); },
    delete: async () => { done.emit('delete'); },
    done,
  };
}

test('downloads recheck authorization after reading and never publish after close', async t => {
  for (const reason of ['revoked', 'closed']) {
    const root = await workspace(t);
    const page = new EventEmitter();
    const observer = new BrowserObserver(page as never);
    let revoked = false;
    const download = fakeDownload(async () => {
      if (reason === 'closed') await observer.dispose();
      else revoked = true;
    });
    const deleted = once(download.done, 'delete');
    const result = await observer.withDownloadCapture(() => Files.open(root), () => {
      if (revoked) throw new CrossnodeError('SCOPE_DENIED', 'Grant revoked');
    }, async () => { page.emit('download', download); });
    await deleted;
    assert.equal(result.downloads[0]?.status, 'denied', reason);
    assert.deepEqual(await readdir(root), ['sample.txt']);
    await observer.dispose();
  }
});

test('unbound downloads are deleted even after overlapping dialog actions finish out of order', async t => {
  const root = await workspace(t);
  const page = new EventEmitter();
  const observer = new BrowserObserver(page as never);
  t.after(() => observer.dispose());
  const a = observer.withDownloadCapture(() => Files.open(root), undefined, () => once(page, 'action'));
  const b = observer.withDownloadCapture(undefined, undefined, () => once(page, 'dialog-done'));
  page.emit('action');
  await a;
  page.emit('dialog-done');
  await b;
  const download = fakeDownload();
  const deleted = once(download.done, 'delete', { signal: AbortSignal.timeout(2000) });
  page.emit('download', download);
  await deleted;
  assert.deepEqual(await readdir(root), ['sample.txt']);
});

test('workspace download rejects a linked destination directory and cleans up', async t => {
  const root = await workspace(t);
  const outside = await workspace(t);
  await symlink(outside, path.join(root, 'crossnode-downloads'), 'junction');
  const page = new EventEmitter();
  const observer = new BrowserObserver(page as never);
  t.after(() => observer.dispose());
  const download = fakeDownload();
  const deleted = once(download.done, 'delete');
  const result = await observer.withDownloadCapture(() => Files.open(root), undefined,
    async () => { page.emit('download', download); });
  await deleted;
  assert.equal(result.downloads[0]?.status, 'failed');
  assert.deepEqual(await readdir(outside), ['sample.txt']);
});

test('direct upload revalidates files after resolving a slow page target', async t => {
  const root = await workspace(t);
  let sent = false;
  const ctx = context({
    uploadRoot: root,
    page: { locator: () => ({
      count: async () => 1,
      elementHandle: async () => ({
        evaluateHandle: async () => {
          await link(path.join(root, 'sample.txt'), path.join(root, 'alias.txt'));
          return {
            asElement: () => ({ setInputFiles: async () => { sent = true; } }),
            dispose: async () => {},
          };
        },
        dispose: async () => {},
      }),
    }) },
  });
  await assert.rejects(executeBrowserStep(ctx, { action: 'upload', paths: ['sample.txt'] }),
    { code: 'PATH_UNSUPPORTED' });
  assert.equal(sent, false);
});

test('an unobserved download is cancelled and deleted even outside a page lease', async () => {
  const context = new EventEmitter();
  guardUnobservedDownloads(context as never);
  const download = fakeDownload();
  const events: string[] = [];
  download.done.on('cancel', () => events.push('cancel'));
  const deleted = once(download.done, 'delete', { signal: AbortSignal.timeout(2000) });
  context.emit('download', { ...download, page: () => new EventEmitter() });
  await deleted;
  assert.deepEqual(events, ['cancel']);
});

test('oversized downloads and failed actions remove temporary files without publishing', async t => {
  const root = await workspace(t);
  const page = new EventEmitter();
  const observer = new BrowserObserver(page as never);
  t.after(() => observer.dispose());
  const chunk = Buffer.alloc(1024 * 1024);
  const large = fakeDownload();
  large.createReadStream = async () => Readable.from(Array(Math.floor(maxRpcAttachmentBytes / chunk.length) + 1).fill(chunk));
  const deleted = once(large.done, 'delete');
  const result = await observer.withDownloadCapture(() => Files.open(root), undefined,
    async () => { page.emit('download', large); });
  await deleted;
  assert.equal(result.downloads[0]?.status, 'failed');
  assert.match(result.downloads[0]?.error ?? '', /limit/);

  const interrupted = fakeDownload();
  const cleaned = once(interrupted.done, 'delete');
  await assert.rejects(observer.withDownloadCapture(() => Files.open(root), undefined, async () => {
    page.emit('download', interrupted);
    throw new Error('interrupted');
  }), /interrupted/);
  await cleaned;
  assert.deepEqual(await readdir(root), ['sample.txt']);
});

test('revocation before a binary commit leaves neither a destination nor a staged file', async t => {
  const root = await workspace(t);
  const files = await Files.open(root);
  await assert.rejects(files.writeBinary('export.txt', Buffer.from('data'), {
    beforeCommit: () => { throw new CrossnodeError('SCOPE_DENIED', 'Grant revoked'); },
  }), { code: 'SCOPE_DENIED' });
  assert.deepEqual(await readdir(root), ['sample.txt']);
});
