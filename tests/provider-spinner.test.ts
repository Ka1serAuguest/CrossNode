import test from 'node:test';
import assert from 'node:assert/strict';
import {
  captureDshUsage,
  CODEX_SPINNER_VERBS,
  DSH_SPINNER_VERBS,
  extractCodexTurnTokens,
  extractDshTurnTokens,
  resolveProviderSpinnerText,
  spinnerShape,
} from '../packages/workbench/src/lib-provider-spinner.ts';
import type { StepEvent } from '../packages/workbench/src/lib-steps.ts';

const events = (...natives: unknown[]) =>
  natives.map((native, index) => ({ sequence: index + 1, kind: 'native.event', payload: { native } })) as unknown as StepEvent[];

test('Codex and DeepSeek status lines draw recorded work and keep one verb while thinking', () => {
  assert.equal(spinnerShape({ phase: 'searching' }), 'read');
  assert.equal(spinnerShape({ phase: 'testing' }), 'run');
  assert.equal(spinnerShape({ phase: 'editing' }), 'edit');
  assert.equal(spinnerShape({ phase: 'responding' }), 'reply');
  assert.equal(spinnerShape({ phase: 'preparing_runtime' }), 'think');
  assert.equal(spinnerShape(null), 'think');

  const verb = resolveProviderSpinnerText(CODEX_SPINNER_VERBS, 'session-1', { phase: 'thinking', label: '思考中' });
  assert.ok(CODEX_SPINNER_VERBS.includes(verb));
  assert.equal(resolveProviderSpinnerText(CODEX_SPINNER_VERBS, 'session-1', { phase: 'waiting_model' }), verb);
  assert.equal(resolveProviderSpinnerText(CODEX_SPINNER_VERBS, 's', { phase: 'waiting_model', transport: 'https' }), 'Waiting for model');
  assert.equal(resolveProviderSpinnerText(CODEX_SPINNER_VERBS, 's', { phase: 'waiting_model', transport: 'retry', label: 'Codex 正在重连' }), 'Codex reconnecting');
  assert.ok(DSH_SPINNER_VERBS.includes(resolveProviderSpinnerText(DSH_SPINNER_VERBS, 'session-1', null)));
  assert.equal(resolveProviderSpinnerText(DSH_SPINNER_VERBS, 's', { phase: 'running_command', label: '执行命令' }), 'Running command');
  assert.equal(resolveProviderSpinnerText(DSH_SPINNER_VERBS, 's', { phase: 'responding', label: '正在回答' }), 'Responding');
  assert.equal(resolveProviderSpinnerText(DSH_SPINNER_VERBS, 's', { phase: 'waiting_model', label: '等待新活动' }), 'Waiting for activity');
});

test('Codex turn tokens add each request once and skip another turn', () => {
  const usage = (turnId: string, output: number, total: number) => ({
    method: 'thread/tokenUsage/updated',
    params: { turnId, tokenUsage: { last: { inputTokens: 900, outputTokens: output }, total: { totalTokens: total } } },
  });
  assert.deepEqual(
    extractCodexTurnTokens(events(
      usage('old', 500, 1),
      { method: 'turn/started', params: { turn: { id: 'now' } } },
      usage('now', 20, 2),
      usage('now', 20, 2),
      usage('now', 30, 3),
    )),
    { inputTokens: 900, outputTokens: 50 },
  );
});

test('DSH turn tokens come from the live stream and from failed attempts in the step events', () => {
  const native = (seq: number, type: string, data: unknown) => ({
    method: 'session.event',
    params: { event: { seq, type, data } },
  });
  const answer = native(4, 'assistant/message', { usage: { inputTokens: 100, cacheReadTokens: 30, outputTokens: 40 } });
  assert.equal(captureDshUsage('dsh-a', { native: answer }), true);
  assert.equal(captureDshUsage('dsh-a', { native: answer }), false);
  assert.equal(captureDshUsage('dsh-a', { native: { method: 'crossnode/assistantStream', params: {} } }), false);
  const attempt = native(5, 'assistant/attempt', { stream: [{ chunk: { type: 'usage', usage: { inputTokens: 200, outputTokens: 5 } } }] });
  assert.deepEqual(extractDshTurnTokens('dsh-a', events(attempt)), { inputTokens: 200, outputTokens: 45 });
  assert.deepEqual(extractDshTurnTokens('dsh-b', []), { inputTokens: 0, outputTokens: 0 });
});
