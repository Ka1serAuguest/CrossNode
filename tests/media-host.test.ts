import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { Media } from '../packages/p0-host/src/media.ts';
import { Files } from '../packages/p0-host/src/files.ts';
import { Host } from '../packages/p0-host/src/host.ts';
import { createFixture } from '../scripts/fixture.ts';
import { publicError, toolSchemas } from '../packages/contracts/src/index.ts';
import { testPng } from './fixtures/png.ts';
import { MAX_MEDIA_IMAGE_BYTES, MAX_MEDIA_TOTAL_BYTES } from '../packages/mcp-bridge/src/content.ts';

async function setup(t: TestContext) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-media-host-'));
  const fixture = await createFixture(path.join(directory, 'fixture'));
  fixture.config.grants[0].modes = ['read'];
  fixture.config.grants[0].permission_mode = 'read_only';
  const host = await Host.open(fixture.config);
  t.after(async () => {
    await host.close();
    const real = await fs.realpath(directory);
    assert.equal(path.dirname(real), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(real).startsWith('crossnode-media-host-'));
    await fs.rm(real, { recursive: true });
  });
  const call = (tool: 'images_read' | 'video_frames', args: Record<string, unknown>) => host.invoke(fixture.token,
    { protocol_version: '0.1', tool, arguments: args }) as Promise<any>;
  return { ...fixture, directory, host, call };
}
function ffmpeg(args: string[], input?: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn(process.env.CROSSNODE_FFMPEG_PATH ?? process.env.FFMPEG_PATH ??
      (process.platform === 'win32' ? path.resolve('dist/native/media-tools/ffmpeg.exe') : 'ffmpeg'),
      ['-hide_banner', '-loglevel', 'error', '-y', ...args], { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    const output: Buffer[] = [], errors: Buffer[] = [];
    const timer = setTimeout(() => { child.kill(); reject(new Error('Fixture FFmpeg timed out.')); }, 15000);
    child.stdout.on('data', chunk => output.push(chunk)); child.stderr.on('data', chunk => errors.push(chunk));
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => { clearTimeout(timer); code === 0 ? resolve(Buffer.concat(output)) : reject(new Error(Buffer.concat(errors).toString())); });
    child.stdin.on('error', () => {}); child.stdin.end(input);
  });
}

test('read-only PNG reads preserve complete bytes and order without a decoder or execution permission', async t => {
  const f = await setup(t), bytes = testPng();
  await fs.writeFile(path.join(f.root, 'original.png'), bytes);
  await fs.writeFile(path.join(f.root, 'second.png'), testPng(128));
  const noDecoder = new Media(f.host.files, { ffmpeg: path.join(f.directory, 'missing.exe'), ffprobe: path.join(f.directory, 'missing.exe') });
  t.after(() => noDecoder.close());
  assert.deepEqual(Buffer.from((await noDecoder.images({ paths: ['original.png'] })).frames[0].image_base64, 'base64'), bytes);
  const result = await f.call('images_read', { paths: ['second.png', 'original.png'], max_width: 128 });
  assert.equal(result.execution_node_id, f.config.node_id);
  assert.deepEqual(result.data.frames.map((frame: any) => frame.source_path), ['second.png', 'original.png']);
  const frame = result.data.frames[1];
  assert.deepEqual(Buffer.from(frame.image_base64, 'base64'), bytes);
  assert.equal(frame.width, 1); assert.equal(frame.height, 1); assert.equal(frame.resized, false);
  assert.equal(f.host.store.db.prepare('SELECT COUNT(*) n FROM operations').get()!.n, 0, 'media reading does not launch command operations');
  f.host.config.grants[0].modes = [];
  await assert.rejects(f.call('images_read', { paths: ['original.png'] }), { code: 'SCOPE_DENIED' });
});

test('media reads retain workspace, binary integrity and explicit size/schema boundaries', async t => {
  const f = await setup(t);
  const large = testPng(1024 * 1024 + 1);
  await fs.writeFile(path.join(f.root, 'large.png'), large);
  const returned = (await f.call('images_read', { paths: ['large.png'] })).data.frames[0];
  assert.deepEqual(Buffer.from(returned.image_base64, 'base64'), large, 'ordinary images above the former 1 MiB cap retain their complete bytes');
  assert.equal(returned.encoding, 'original');
  assert.equal(returned.original_preserved, true);
  await fs.writeFile(path.join(f.root, 'bad.png'), testPng().subarray(0, -8));
  await assert.rejects(f.call('images_read', { paths: ['bad.png'] }), { code: 'INVALID_IMAGE_RESULT' });
  await fs.writeFile(path.join(f.root, '.env'), testPng());
  await fs.writeFile(path.join(f.root, 'playlist.mp4'), '#EXTM3U\nhttps://example.com/private.mp4\n');
  for (const target of ['../outside.png', '.env', 'C:/private.png', 'original.png:stream'])
    await assert.rejects(f.call('images_read', { paths: [target] }), { code: 'SCOPE_DENIED' });
  await assert.rejects(f.call('video_frames', { path: 'playlist.mp4', timestamps_ms: [0] }), { code: 'UNSUPPORTED_MEDIA_TYPE' });
  await fs.writeFile(path.join(f.root, 'plain.png'), testPng());
  await fs.link(path.join(f.root, 'plain.png'), path.join(f.root, 'linked.png'));
  await assert.rejects(f.call('images_read', { paths: ['linked.png'] }), { code: 'PATH_UNSUPPORTED' });
  for (const timestamps_ms of [[-1], [Infinity], [NaN], [86400001], [0, 1, 2, 3], [0.5]])
    assert.equal(toolSchemas.video_frames.safeParse({ path: 'test.mp4', timestamps_ms }).success, false);
  assert.equal(toolSchemas.images_read.safeParse({ paths: ['a.png'], max_width: 127 }).success, false);
  assert.equal(toolSchemas.images_read.safeParse({ paths: ['a.png'], detail: 'original' }).success, true);
  assert.equal(toolSchemas.video_frames.safeParse({ path: 'a.mp4', timestamps_ms: [0], detail: 'auto' }).success, true);
  assert.equal(toolSchemas.images_read.safeParse({ paths: ['a.png'], detail: 'low' }).success, false);
  assert.equal(toolSchemas.images_read.safeParse({ paths: ['a.png'], crop: { x: 0, y: 0, width: 0, height: 1 } }).success, false);
});

test('small JPEG and WebP retain dimensions; JPEG preserves bytes and explicit crop/resize retain their meaning', async t => {
  const f = await setup(t);
  for (const extension of ['jpg', 'webp'])
    await ffmpeg(['-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=1', '-frames:v', '1', path.join(f.root, 'source.' + extension)]);
  const original = await f.call('images_read', { paths: ['source.jpg', 'source.webp'] });
  assert.deepEqual(original.data.frames.map((frame: any) => [frame.width, frame.height, frame.resized]), [[320, 180, false], [320, 180, false]]);
  assert.equal(original.data.frames[0].mime_type, 'image/jpeg');
  assert.deepEqual(Buffer.from(original.data.frames[0].image_base64, 'base64'), await fs.readFile(path.join(f.root, 'source.jpg')));
  const resized = (await f.call('images_read', { paths: ['source.jpg'], max_width: 128 })).data.frames[0];
  assert.deepEqual([resized.width, resized.height, resized.resized], [128, 72, true]);
  const cropped = (await f.call('images_read', { paths: ['source.jpg'], crop: { x: 40, y: 20, width: 100, height: 80 } })).data.frames[0];
  assert.deepEqual([cropped.width, cropped.height, cropped.source_width, cropped.source_height], [100, 80, 320, 180]);
  await assert.rejects(f.call('images_read', { paths: ['source.jpg'], crop: { x: 300, y: 0, width: 30, height: 20 } }), { code: 'INVALID_REQUEST' });
  const missing = new Media(f.host.files, { ffprobe: path.join(f.directory, 'unavailable-ffprobe.exe') });
  t.after(() => missing.close());
  await assert.rejects(missing.images({ paths: ['source.jpg'], max_width: 128 }), { code: 'MEDIA_PROCESSOR_UNAVAILABLE' });
  await assert.rejects(missing.images({ paths: ['source.jpg'], max_width: 128 }), error => publicError(error).code === 'MEDIA_PROCESSOR_UNAVAILABLE');
});

test('byte-heavy images adapt without losing resolution and original-detail crops retain exact source pixels', { timeout: 60000 }, async t => {
  const f = await setup(t), width = 1600, height = 1000;
  const pixels = randomBytes(width * height * 3);
  const original = await ffmpeg(['-f', 'rawvideo', '-pix_fmt', 'rgb24', '-video_size', `${width}x${height}`,
    '-i', 'pipe:0', '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1'], pixels);
  assert.ok(original.length > MAX_MEDIA_IMAGE_BYTES, 'fixture genuinely exceeds the single-image transport budget');
  const target = path.join(f.root, 'dense.png'); await fs.writeFile(target, original);
  const frame = (await f.call('images_read', { paths: ['dense.png'] })).data.frames[0];
  assert.deepEqual([frame.source_width, frame.source_height, frame.width, frame.height, frame.resized], [width, height, width, height, false], 'encoding adaptation can retain every image pixel position');
  assert.equal(frame.mime_type, 'image/jpeg'); assert.equal(frame.encoding, 'jpeg');
  assert.ok(frame.bytes <= MAX_MEDIA_IMAGE_BYTES);
  assert.equal(frame.original_preserved, true); assert.equal(frame.source_bytes, original.length);
  assert.match(frame.guidance, /original.*coordinates/i);
  const decoded = await ffmpeg(['-f', 'image2pipe', '-i', 'pipe:0', '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], Buffer.from(frame.image_base64, 'base64'));
  let squaredError = 0;
  for (let i = 0; i < pixels.length; i++) squaredError += (pixels[i] - decoded[i]) ** 2;
  const psnr = 10 * Math.log10(255 ** 2 / (squaredError / pixels.length));
  assert.ok(psnr > 30, `JPEG viewing copy preserves high fidelity (${psnr.toFixed(2)} dB)`);
  await assert.rejects(f.call('images_read', { paths: ['dense.png'], detail: 'original' }), error => {
    const failure = publicError(error);
    return failure.code === 'OUTPUT_LIMIT' && /dense\.png/.test(failure.message) && /crop/.test(failure.message);
  });
  const crop = { x: 121, y: 137, width: 512, height: 384 };
  const cropped = (await f.call('images_read', { paths: ['dense.png'], crop })).data.frames[0];
  assert.deepEqual([cropped.width, cropped.height, cropped.resized, cropped.detail, cropped.mime_type], [crop.width, crop.height, false, 'original', 'image/png']);
  const actual = await ffmpeg(['-f', 'png_pipe', '-i', 'pipe:0', '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], Buffer.from(cropped.image_base64, 'base64'));
  const expected = Buffer.concat(Array.from({ length: crop.height }, (_, y) =>
    pixels.subarray(((crop.y + y) * width + crop.x) * 3, ((crop.y + y) * width + crop.x + crop.width) * 3)));
  assert.deepEqual(actual, expected, 'the detail crop is lossless and uses original image coordinates');
  assert.deepEqual(await fs.readFile(target), original, 'no viewing adaptation overwrites the source file');
  const batch = (await f.call('images_read', { paths: ['dense.png', 'dense.png', 'dense.png'] })).data.frames;
  assert.equal(batch.length, 3);
  assert.ok(batch.every((image: any) => image.bytes <= MAX_MEDIA_IMAGE_BYTES));
  assert.ok(batch.reduce((sum: number, image: any) => sum + image.bytes, 0) <= MAX_MEDIA_TOTAL_BYTES);
  assert.ok(batch.every((image: any) => image.width >= 960 && image.height >= 600), 'even an entropy-heavy multi-image request returns useful overviews');
  assert.ok(batch.every((image: any) => image.scale_x === image.width / width && image.scale_y === image.height / height), 'any further adaptation is explicitly disclosed');
});

test('automatic adaptation keeps transparent images as PNG with their alpha channel', { timeout: 60000 }, async t => {
  const f = await setup(t), width = 1600, height = 1000;
  const pixels = randomBytes(width * height * 4);
  for (let offset = 3; offset < pixels.length; offset += 4) pixels[offset] = Math.floor((offset / 4 % width) * 255 / (width - 1));
  const source = await ffmpeg(['-f', 'rawvideo', '-pix_fmt', 'rgba', '-video_size', `${width}x${height}`,
    '-i', 'pipe:0', '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1'], pixels);
  assert.ok(source.length > MAX_MEDIA_IMAGE_BYTES);
  await fs.writeFile(path.join(f.root, 'transparent.png'), source);
  const frame = (await f.call('images_read', { paths: ['transparent.png'] })).data.frames[0];
  assert.equal(frame.mime_type, 'image/png'); assert.equal(frame.encoding, 'lossless');
  assert.ok(frame.bytes <= MAX_MEDIA_IMAGE_BYTES);
  assert.equal(frame.resized, true, 'alpha images fit by declared scaling rather than losing transparency in JPEG');
  const rgba = await ffmpeg(['-f', 'png_pipe', '-i', 'pipe:0', '-frames:v', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'], Buffer.from(frame.image_base64, 'base64'));
  assert.equal(rgba.length, frame.width * frame.height * 4);
  assert.ok(rgba[3] < 10 && rgba[(frame.width - 1) * 4 + 3] > 245, 'the transparent-to-opaque ramp survives viewing adaptation');
  assert.deepEqual(await fs.readFile(path.join(f.root, 'transparent.png')), source);
});

test('large camera-resolution RGBA sources decode within the documented pixel bound', { timeout: 60000 }, async t => {
  const f = await setup(t);
  const source = await ffmpeg(['-f', 'lavfi', '-i', 'color=red:size=6000x4000:rate=1',
    '-frames:v', '1', '-pix_fmt', 'rgba', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1']);
  await fs.writeFile(path.join(f.root, 'camera.png'), source);
  const frame = (await f.call('images_read', { paths: ['camera.png'] })).data.frames[0];
  assert.deepEqual([frame.source_width, frame.source_height], [6000, 4000]);
  assert.equal(frame.resized, true);
  assert.ok(frame.width <= 2560 && frame.height <= 2560 && frame.width * frame.height <= 4_000_000);
  assert.ok(frame.bytes <= MAX_MEDIA_IMAGE_BYTES);
  assert.deepEqual(await fs.readFile(path.join(f.root, 'camera.png')), source);
});

test('one call budget covers probing and later frames, and failure codes remain visible to MCP callers', async t => {
  const f = await setup(t);
  await ffmpeg(['-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=1', '-frames:v', '1', path.join(f.root, 'source.jpg')]);
  const media = f.host.media as any, dimensions = media.dimensions.bind(media);
  const mock = t.mock.method(media, 'dimensions', async (...args: any[]) => {
    const result = await dimensions(...args);
    media.deadline = performance.now() - 1;
    return result;
  });
  await assert.rejects(f.call('images_read', { paths: ['source.jpg'], max_width: 128 }), error => publicError(error).code === 'MEDIA_TIMEOUT');
  mock.mock.restore();
  await fs.writeFile(path.join(f.root, 'plain.png'), testPng());
  assert.equal((await f.call('images_read', { paths: ['plain.png'] })).data.frames.length, 1, 'a failed budget does not poison later calls');
});

test('media results are withheld if read permission expires or is revoked during decoding', async t => {
  const f = await setup(t);
  await fs.writeFile(path.join(f.root, 'plain.png'), testPng());
  const images = f.host.media.images.bind(f.host.media), grant = f.host.config.grants[0], expires = grant.expires_at;
  let change: () => void = () => { grant.expires_at = new Date(0).toISOString(); };
  t.mock.method(f.host.media, 'images', async (input: unknown) => { const result = await images(input); change(); return result; });
  await assert.rejects(f.call('images_read', { paths: ['plain.png'] }), { code: 'GRANT_EXPIRED' });
  grant.expires_at = expires;
  change = () => f.host.store.revoke(grant.id, 'owner_revoked');
  await assert.rejects(f.call('images_read', { paths: ['plain.png'] }), { code: 'GRANT_REVOKED' });
  assert.equal(f.host.store.db.prepare("SELECT COUNT(*) n FROM events WHERE kind='media.read'").get()!.n, 0);
});

test('MP4 frame reads preserve request ordering, real frame colours and source PTS without loading the video as text', async t => {
  const f = await setup(t);
  const video = path.join(f.root, 'colours.mp4');
  await ffmpeg(['-f', 'lavfi', '-i', 'color=red:size=160x90:rate=10:duration=1',
    '-f', 'lavfi', '-i', 'color=green:size=160x90:rate=10:duration=1',
    '-f', 'lavfi', '-i', 'color=blue:size=160x90:rate=10:duration=1',
    '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0,format=yuv420p[v]', '-map', '[v]', '-c:v', 'libx264', '-movflags', '+faststart', video]);
  const frames = (await f.call('video_frames', { path: 'colours.mp4', timestamps_ms: [2000, 0, 1000] })).data.frames;
  assert.deepEqual(frames.map((frame: any) => frame.requested_timestamp_ms), [2000, 0, 1000]);
  assert.deepEqual(frames.map((frame: any) => frame.source_pts_ms), [2000, 0, 1000]);
  for (let index = 0; index < frames.length; index++) {
    const frame = frames[index];
    assert.deepEqual([frame.width, frame.height, frame.resized], [160, 90, false]);
    const rgb = await ffmpeg(['-f', 'png_pipe', '-i', 'pipe:0', '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], Buffer.from(frame.image_base64, 'base64'));
    const expectedChannel = [2, 0, 1][index];
    assert.ok(rgb[expectedChannel] > 80, 'the sampled frame has the expected dominant colour');
    assert.ok([0, 1, 2].filter(channel => channel !== expectedChannel).every(channel => rgb[channel] < 10));
  }
  await assert.rejects(f.call('video_frames', { path: 'colours.mp4', timestamps_ms: [3000] }), { code: 'MEDIA_FRAME_UNAVAILABLE' });
});

test('media identity changes are rejected and Host shutdown closes active decoding', async t => {
  const f = await setup(t), target = path.join(f.root, 'source.jpg');
  await ffmpeg(['-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=1', '-frames:v', '1', target]);
  const media = f.host.media as any, run = media.run.bind(media);
  const mock = t.mock.method(media, 'run', async (...args: any[]) => {
    const result = await run(...args);
    if (args[0] === 'ffmpeg') await fs.appendFile(target, 'changed');
    return result;
  });
  await assert.rejects(f.call('images_read', { paths: ['source.jpg'], max_width: 128 }), { code: 'VERSION_CONFLICT' });
  mock.mock.restore();
  const pending = f.call('images_read', { paths: ['source.jpg'], max_width: 128 });
  const cancelled = assert.rejects(pending, { code: 'CANCELLED' });
  for (let attempt = 0; attempt < 100 && !media.busy; attempt++) await new Promise(resolve => setTimeout(resolve, 1));
  const queued = assert.rejects(f.host.media.images({ paths: ['source.jpg'] }), { code: 'CANCELLED' });
  for (let attempt = 0; attempt < 100 && media.children.size === 0; attempt++) await new Promise(resolve => setTimeout(resolve, 1));
  assert.ok(media.children.size > 0, 'a real decoder process is active before shutdown');
  await f.host.close();
  await cancelled;
  await queued;
  assert.equal(media.children.size, 0);
});

test('images_read decodes static VP8X WebP files cleanly under modern FFmpeg', async (t) => {
  const f = await setup(t);
  const srcWebp = path.resolve('docs/assets/hero-dark.webp');
  await fs.copyFile(srcWebp, path.join(f.root, 'hero-dark.webp'));
  const result = await f.call('images_read', { paths: ['hero-dark.webp'], detail: 'auto' });
  assert.equal(result.data.frames.length, 1);
  assert.ok(result.data.frames[0].width > 100 && result.data.frames[0].height > 100);
  assert.ok(result.data.frames[0].mime_type === 'image/png' || result.data.frames[0].mime_type === 'image/jpeg');
});
