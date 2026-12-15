import assert from 'node:assert/strict';
import test from 'node:test';
import { antigravityMediaBlocks } from '../packages/agent-host/src/antigravity-runtime.ts';
import { canInlineMedia } from '../packages/agent-host/src/image-input.ts';

const files = ['audio/wav', 'video/mp4', 'application/pdf'].map((mime_type, i) =>
  ({ mime_type, id: String(i), bytes: 3, data: 'YWJj' }));
test('ACP multimodal blocks preserve artifact identity and MIME types', () => {
  const resources = files.map(file => ({ type: 'resource', resource: {
    uri: 'crossnode://artifact/' + file.id, mimeType: file.mime_type, blob: file.data,
  } }));
  assert.deepEqual(antigravityMediaBlocks(files, { audio: true, embeddedContext: true }),
    [{ type: 'audio', mimeType: 'audio/wav', data: 'YWJj' }, ...resources.slice(1)]);
  assert.deepEqual(antigravityMediaBlocks(files, { embeddedContext: true }), resources);
});
test('unsupported or oversized media remain artifact-only', () => {
  const mib = 1024 * 1024;
  assert.deepEqual(antigravityMediaBlocks(files, undefined), []);
  assert.deepEqual(antigravityMediaBlocks(files, {}), []);
  assert.deepEqual(antigravityMediaBlocks([{ ...files[0], bytes: 21 * mib }], { audio: true }), []);
  assert.equal(canInlineMedia('video/mp4', 20 * mib, 30 * mib), true);
  assert.equal(canInlineMedia('video/mp4', 20 * mib, 30 * mib + 1), false);
});
