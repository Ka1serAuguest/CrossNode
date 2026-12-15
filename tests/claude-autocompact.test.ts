import assert from 'node:assert/strict';
import test from 'node:test';
import { claudeAutoCompactArgs } from '../packages/agent-host/src/claude-runtime.ts';

test('native Claude compact window requires advertised support and at least 100k tokens', async () => {
  const supported = ['-e', "console.log('  --autocompact <auto|tokens>')", '--'];
  const args = (tokens?: number, cli = supported) => claudeAutoCompactArgs(process.execPath, cli,
    process.env, tokens ? { mode: 'window', window_tokens: tokens } : undefined);
  assert.deepEqual(await args(), []);
  assert.deepEqual(await args(99999), []);
  assert.deepEqual(await args(100000), ['--autocompact', '100000']);
  assert.deepEqual(await args(180000), ['--autocompact', '180000']);
  assert.deepEqual(await args(150000, ['-e', "console.log('--other')", '--']), []);
});
