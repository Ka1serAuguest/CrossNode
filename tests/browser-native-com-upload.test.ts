import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, rm, readFile, access, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NativeComDriver } from '../packages/coordinator/src/browser-native-com.ts';
import { testBrowser } from './helpers/browser.ts';

test('native upload resolves targets in Edge, sends paths only, rechecks links and cleans owner staging', async t => {
  const browser = await testBrowser(t);
  if (!browser) return;
  const page = await browser.newPage();
  const origin = 'https://chatgpt.com';
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: `
    <section><label for="f">Choose</label><input type="file" id="f"></section>
    <div><button>Open</button></div><textarea></textarea><div id="zone"></div>
    <div id="shadow"></div><div contenteditable="true" id="prompt-textarea"></div>
    <script>document.querySelector('#shadow').attachShadow({mode:'open'}).innerHTML='<input type="file" id="inner">'</script>` }));
  await page.goto(origin);
  const root = await mkdtemp(path.join(tmpdir(), 'native-upload-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'sample.txt');
  await writeFile(file, 'sample');
  let swap = false;
  let rejectUpload = false;
  const requests: { files: string[]; mode: string; click_x?: number; click_y?: number; target_script?: string }[] = [];
  const errors: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      let text = '';
      for await (const chunk of req) text += chunk;
      const body = JSON.parse(text);
      assert.equal(body.browser_id, 'tab');
      if (req.url === '/v1/state') return res.end(JSON.stringify({ url: origin }));
      if (req.url === '/v1/eval') {
        const result = await page.evaluate(body.script);
        if (swap) await link(file, path.join(root, 'alias.txt'));
        return res.end(JSON.stringify({ result_json: JSON.stringify(result) }));
      }
      assert.equal(req.url, '/v1/upload');
      requests.push(body);
      assert.equal(body.data, undefined);
      if (body.files.length) assert.equal(await readFile(body.files[0], 'utf8'), 'sample');
      if (body.mode === 'file_chooser') {
        assert.ok(body.click_x > 0 && body.click_y > 0);
        assert.equal(body.target_script, undefined);
      } else {
        assert.equal(await page.evaluate('(' + body.target_script + ') instanceof Element'), true);
      }
      if (rejectUpload) res.statusCode = 400;
      res.end('{}');
    } catch (error) {
      errors.push(error);
      res.statusCode = 500;
      res.end('{}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const driver = new NativeComDriver({ browserId: 'tab', projectId: 'project', origin,
    nativeUrl: 'http://127.0.0.1:' + address.port, token: randomUUID(), width: 800, height: 600 });
  await driver.refreshState();
  const events: string[] = [];
  const ctx = { uploadRoot: root, onUpload: (event: { state: string }) => events.push(event.state) };
  for (const [selector, mode, expected] of [
    ['#f', 'input', 'input'], ['button', 'file_chooser', 'file_chooser'], ['#zone', 'drop', 'drop'],
    ['textarea', 'paste', 'paste'], ['label', 'auto', 'input'], ['#inner', 'auto', 'input'],
    ['button', 'auto', 'file_chooser'], ['textarea', 'auto', 'paste'], ['#zone', 'auto', 'drop'],
  ] as const) {
    await driver.executeStep({ action: 'upload', selector, paths: [file], upload_mode: mode }, () => {}, ctx);
    assert.equal(requests.at(-1)?.mode, expected);
    assert.deepEqual(requests.at(-1)?.files, [file]);
    assert.deepEqual(events.slice(-2), ['uploading', 'done']);
    assert.equal(driver.state().upload?.state, 'done');
  }
  const batch = await driver.executeBatch({ steps: [
    { action: 'drop_files', paths: [file], selector: '#zone' }, { action: 'upload', paths: [], selector: '#f' },
  ] }, undefined, ctx);
  assert.equal(batch.outcomes.filter(step => step.status === 'succeeded').length, 2);
  assert.equal(requests.at(-2)?.mode, 'drop');
  assert.deepEqual(requests.at(-1)?.files, []);
  const count = requests.length;
  swap = true;
  await assert.rejects(driver.executeStep({ action: 'upload', paths: [file], selector: '#f' }, () => {}, ctx),
    { code: 'PATH_UNSUPPORTED' });
  swap = false;
  assert.equal(requests.length, count);
  assert.equal(events.at(-1), 'error');
  assert.equal(driver.state().upload?.state, 'error');
  const owner = await driver.takeControl('owner');
  for (rejectUpload of [false, true]) {
    const pending = driver.attachFiles({
      project_id: 'project', target: { kind: 'conversation', id: 'chat' }, browser_id: 'tab',
      owner_id: 'owner', control_epoch: owner.control_epoch, viewport_epoch: owner.viewport_epoch,
      page_revision: driver.state().page_revision, mode: 'paste',
      files: [{ name: 'sample.txt', data: Buffer.from('sample').toString('base64') }],
    });
    if (rejectUpload) await assert.rejects(pending, { code: 'INVALID_REQUEST' });
    else await pending;
    assert.equal(requests.at(-1)?.mode, 'paste');
    const staged = requests.at(-1)!.files[0];
    assert.notEqual(staged, file);
    await assert.rejects(access(path.dirname(staged)), { code: 'ENOENT' });
  }
  assert.deepEqual(errors, []);
});
