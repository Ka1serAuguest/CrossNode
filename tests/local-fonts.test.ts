import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createFixture } from '../scripts/fixture.ts';
import { Host } from '../packages/p0-host/src/host.ts';
import { WorkbenchServer } from '../packages/workbench/server.ts';
import {
  buildLocalFontsCss,
  candidateLocalFontDirs,
  resolveLocalFontFile,
} from '../packages/workbench/local-fonts.ts';

async function tempStateDir(t: test.TestContext): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-local-fonts-'));
  const realRoot = await fs.realpath(root);
  const stateDir = path.join(realRoot, 'state');
  await fs.mkdir(stateDir, { recursive: true });
  t.after(async () => {
    await fs.rm(realRoot, { recursive: true, force: true });
  });
  return stateDir;
}

test('buildLocalFontsCss returns clean comment when no optional fonts are installed', async (t) => {
  const stateDir = await tempStateDir(t);
  const css = await buildLocalFontsCss(stateDir, {});
  assert.doesNotMatch(css, /@font-face/);
  assert.match(css, /No optional local fonts installed/);
});

test('buildLocalFontsCss emits paired 100-499 and 500-900 Anthropic Serif CJK plus Sans CJK rules', async (t) => {
  const stateDir = await tempStateDir(t);
  const fontsDir = path.join(stateDir, 'fonts');
  await fs.mkdir(fontsDir, { recursive: true });
  await fs.writeFile(path.join(fontsDir, 'AnthropicSerifWebText-CJK-Only.ttf'), Buffer.alloc(1024, 1));
  await fs.writeFile(path.join(fontsDir, 'AnthropicSerifWebText-CJK-Only-Bold.ttf'), Buffer.alloc(2048, 2));
  await fs.writeFile(path.join(fontsDir, 'AnthropicSans-Regular-CJK.ttf'), Buffer.alloc(1536, 3));

  const css = await buildLocalFontsCss(stateDir, {});
  assert.match(css, /font-family: 'Anthropic Serif CJK';[\s\S]*AnthropicSerifWebText-CJK-Only\.ttf\?v=[\s\S]*font-weight: 100 499;/);
  assert.match(css, /font-family: 'Anthropic Serif CJK';[\s\S]*AnthropicSerifWebText-CJK-Only-Bold\.ttf\?v=[\s\S]*font-weight: 500 900;/);
  assert.match(css, /font-family: 'Anthropic Serif CJK Upright';/);
  assert.match(css, /font-family: 'Anthropic Sans CJK';[\s\S]*AnthropicSans-Regular-CJK\.ttf\?v=[\s\S]*font-weight: 400;/);
  assert.doesNotMatch(css.split("font-family: 'Anthropic Sans CJK'")[0] ?? '', /unicode-range:/);
  assert.match(css, /font-family: 'Anthropic Sans CJK';[\s\S]*unicode-range: U\+0000-024F/);
});

test('resolveLocalFontFile rejects unknown filenames, path traversal, empty files, and symlinks', async (t) => {
  const stateDir = await tempStateDir(t);
  const fontsDir = path.join(stateDir, 'fonts');
  await fs.mkdir(fontsDir, { recursive: true });
  const outsideFile = path.join(stateDir, 'outside.ttf');
  await fs.writeFile(outsideFile, Buffer.alloc(512, 9));
  await fs.writeFile(path.join(fontsDir, 'evil.ttf'), Buffer.alloc(512, 7));
  await fs.writeFile(path.join(fontsDir, 'AnthropicSans-Regular-CJK.ttf'), Buffer.alloc(0));

  assert.equal(await resolveLocalFontFile(stateDir, 'evil.ttf', {}), null);
  assert.equal(await resolveLocalFontFile(stateDir, '../outside.ttf', {}), null);
  assert.equal(await resolveLocalFontFile(stateDir, 'AnthropicSerifWebText-CJK-Only.ttf/../../x', {}), null);
  // Empty 0-byte font file is ignored.
  assert.equal(await resolveLocalFontFile(stateDir, 'AnthropicSans-Regular-CJK.ttf', {}), null);

  // Symlink escape check (skip on Windows if symlink creation lacks privilege).
  const symlinkPath = path.join(fontsDir, 'AnthropicSerifWebText-CJK-Only.ttf');
  let symlinkCreated = false;
  try {
    await fs.symlink(outsideFile, symlinkPath);
    symlinkCreated = true;
  } catch {
    symlinkCreated = false;
  }
  if (symlinkCreated) {
    assert.equal(await resolveLocalFontFile(stateDir, 'AnthropicSerifWebText-CJK-Only.ttf', {}), null);
  }
});

test('candidateLocalFontDirs supports explicit CROSSNODE_LOCAL_FONTS_DIR and parent fonts fallback', async (t) => {
  const stateDir = await tempStateDir(t);
  const parentFonts = path.join(path.dirname(stateDir), 'fonts');
  await fs.mkdir(parentFonts, { recursive: true });
  await fs.writeFile(path.join(parentFonts, 'anthropic-sans-latin-400.woff2'), Buffer.alloc(64, 4));

  const resolved = await resolveLocalFontFile(stateDir, 'anthropic-sans-latin-400.woff2', {});
  assert.ok(resolved);
  assert.equal(resolved.spec.mime, 'font/woff2');
  assert.equal(resolved.size, 64);

  const css = await buildLocalFontsCss(stateDir, {});
  assert.match(css, /unicode-range: U\+0000-024F/);

  const customDir = path.join(path.dirname(stateDir), 'custom-fonts');
  const dirs = candidateLocalFontDirs(stateDir, { CROSSNODE_LOCAL_FONTS_DIR: customDir });
  assert.equal(dirs[0], path.resolve(customDir));
});

test('WorkbenchServer serves /api/v1/local-fonts.css and streams local fonts with auth, ETag 304, and strict allowlist', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-local-fonts-http-'));
  const realRoot = await fs.realpath(root);
  const f = await createFixture(path.join(realRoot, 'fixture'));
  const fontsDir = path.join(f.config.state_dir, 'fonts');
  await fs.mkdir(fontsDir, { recursive: true });
  const payload = Buffer.alloc(512 * 1024, 0x42);
  await fs.writeFile(path.join(fontsDir, 'AnthropicSerifWebText-CJK-Only.ttf'), payload);
  await fs.writeFile(path.join(fontsDir, 'AnthropicSerifWebText-CJK-Only-Bold.ttf'), Buffer.alloc(4096, 0x43));
  await fs.writeFile(path.join(fontsDir, 'AnthropicSans-Regular-CJK.ttf'), Buffer.alloc(4096, 0x44));
  await fs.writeFile(path.join(fontsDir, 'not-allowlisted.ttf'), Buffer.alloc(128, 0x45));

  const host = await Host.open(f.config);
  await host.listen();
  const server = new WorkbenchServer(host, {
    connectionServiceDirectory: path.join(realRoot, 'service'),
    allowQuotaReads: false,
  });
  const launch = await server.listen();
  const login = await fetch(launch.launch_url, { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;

  t.after(async () => {
    await server.close();
    await host.close();
    await fs.rm(realRoot, { recursive: true, force: true });
  });

  // Unauthenticated CSS and binary requests are rejected with 401
  assert.equal((await fetch(`${launch.endpoint}/api/v1/local-fonts.css`)).status, 401);
  assert.equal(
    (await fetch(`${launch.endpoint}/api/v1/local-fonts/AnthropicSerifWebText-CJK-Only.ttf`)).status,
    401,
  );

  // Authenticated stylesheet works with session cookie alone (no X-Crossnode-Control header)
  const cssRes = await fetch(`${launch.endpoint}/api/v1/local-fonts.css`, { headers: { cookie } });
  assert.equal(cssRes.status, 200);
  assert.match(cssRes.headers.get('content-type') ?? '', /^text\/css/);
  const cssText = await cssRes.text();
  assert.match(cssText, /font-family: 'Anthropic Serif CJK'/);
  assert.match(cssText, /font-family: 'Anthropic Sans CJK'/);

  // Authenticated font binary streams all 512 KiB cleanly and supports ETag 304
  const fontRes = await fetch(
    `${launch.endpoint}/api/v1/local-fonts/AnthropicSerifWebText-CJK-Only.ttf`,
    { headers: { cookie } },
  );
  assert.equal(fontRes.status, 200);
  assert.equal(fontRes.headers.get('content-type'), 'font/ttf');
  const etag = fontRes.headers.get('etag');
  assert.ok(etag);
  const body = Buffer.from(await fontRes.arrayBuffer());
  assert.equal(body.byteLength, payload.byteLength);
  assert.equal(body.equals(payload), true);

  const notModified = await fetch(
    `${launch.endpoint}/api/v1/local-fonts/AnthropicSerifWebText-CJK-Only.ttf`,
    { headers: { cookie, 'if-none-match': etag } },
  );
  assert.equal(notModified.status, 304);

  // HEAD request returns headers with empty body
  const headRes = await fetch(
    `${launch.endpoint}/api/v1/local-fonts/AnthropicSerifWebText-CJK-Only.ttf`,
    { method: 'HEAD', headers: { cookie } },
  );
  assert.equal(headRes.status, 200);
  assert.equal(Number(headRes.headers.get('content-length')), payload.byteLength);

  // Unknown and traversal paths are refused with 404
  assert.equal(
    (await fetch(`${launch.endpoint}/api/v1/local-fonts/not-allowlisted.ttf`, { headers: { cookie } })).status,
    404,
  );
  assert.equal(
    (await fetch(`${launch.endpoint}/api/v1/local-fonts/..%2Fcatalogue.sqlite`, { headers: { cookie } })).status,
    404,
  );
});
