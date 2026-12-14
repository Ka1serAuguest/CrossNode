import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contextContinuationState, conversationContextError, requiresNewContextForError, isEmptyPrelaunchConfigurationRejection,
  configurationRejectionTitle } from '../packages/workbench/src/lib-context-continuation.ts';
import type { AssistantOutput } from '../packages/contracts/src/assistant-output.ts';

test('a recorded configuration rejection stays retryable after refresh instead of requiring a new native context', () => {
  for (const key of ['errorCode', 'latestErrorCode'] as const) {
    const result = contextContinuationState({ status: 'failed', unavailable: false, [key]: 'AGENT_PROFILE_CHANGED' });
    assert.equal(result.needsNewContext, false);
    assert.equal(result.retryableConfiguration, true);
  }
  assert.equal(requiresNewContextForError('AGENT_PROFILE_CHANGED'), false);
  assert.deepEqual(contextContinuationState({ status: 'idle', unavailable: false }), {
    needsNewContext: false, retryableConfiguration: false,
  });
});

test('verified interruption candidates keep the original context while unrelated context failures stay explicit', () => {
  const contextRecovery = { available: true };
  assert.equal(contextContinuationState({status:'unknown', unavailable:false, contextRecovery}).needsNewContext, false);
  assert.equal(contextContinuationState({status:'unknown', unavailable:false, contextRecovery,
    errorCode:'CONVERSATION_RESULT_UNKNOWN'}).needsNewContext, false);
  assert.equal(contextContinuationState({status:'unknown', unavailable:false, contextRecovery,
    errorCode:'NODE_CONFIG_CHANGED'}).needsNewContext, true);
  assert.equal(contextContinuationState({status:'unknown', unavailable:false,
    contextRecovery:{available:false}}).needsNewContext, true);
  assert.equal(contextContinuationState({status:'unknown', unavailable:false,
    contextRecovery:{available:false,reason:'uncertain_input'}}).needsNewContext, false);
});

test('missing context, unknown execution, changed node and changed permissions preserve the explicit reset requirement', () => {
  for (const code of ['CONVERSATION_CONTEXT_UNAVAILABLE', 'CONVERSATION_RESULT_UNKNOWN', 'EXTENSIONS_CHANGED', 'NODE_CONFIG_CHANGED']) {
    const result = contextContinuationState({ status: 'failed', unavailable: false,
      errorCode: 'AGENT_PROFILE_CHANGED', latestErrorCode: code });
    assert.equal(result.needsNewContext, true, code);
    assert.equal(result.retryableConfiguration, false, code);
  }
  assert.equal(contextContinuationState({ status: 'unknown', unavailable: false,
    latestErrorCode: 'AGENT_PROFILE_CHANGED' }).needsNewContext, true);
  assert.equal(contextContinuationState({ status: 'failed', unavailable: true,
    latestErrorCode: 'AGENT_PROFILE_CHANGED' }).needsNewContext, true);
});

test('a forked conversation ignores inherited errors but preserves errors from its own native continuation', () => {
  const inherited = { conversation_id: 'source', error: { code: 'CONVERSATION_CONTEXT_UNAVAILABLE' },
    session: { result: { error: { code: 'NODE_CONFIG_CHANGED' } } } };
  const fork = { id: 'fork', forked: true };
  const state = (turn: typeof inherited | undefined) => contextContinuationState({ status: 'idle', unavailable: false,
    latestErrorCode: conversationContextError(fork.id, turn) });
  assert.equal(state(inherited).needsNewContext, false, 'visible source history cannot force a new context in the child');
  assert.equal(state(undefined).needsNewContext, false, 'an empty native branch starts without opting into a reset');
  assert.equal(state({ ...inherited, conversation_id: fork.id }).needsNewContext, true);
  assert.equal(conversationContextError(fork.id, { conversation_id: fork.id,
    session: { result: { error: { code: 'CONVERSATION_CONTEXT_UNAVAILABLE' } } } }), 'CONVERSATION_CONTEXT_UNAVAILABLE');
  assert.equal(conversationContextError(fork.id, { conversation_id: fork.id, session: { result: 'unavailable' } }), undefined);
  assert.equal(conversationContextError(fork.id, { conversation_id: fork.id, session: { result: { error: { code: 0 } } } }), undefined);
});

test('a pending native fork can retry old missing-context failures without opting into a reset', () => {
  const pendingFork = { status: 'failed', unavailable: true, nativeForkPending: true,
    unavailableErrorCode: 'CONVERSATION_CONTEXT_UNAVAILABLE',
    errorCode: 'CONVERSATION_CONTEXT_UNAVAILABLE', latestErrorCode: 'CONVERSATION_CONTEXT_UNAVAILABLE' };
  assert.equal(contextContinuationState(pendingFork).needsNewContext, false);
  assert.equal(contextContinuationState({ ...pendingFork, errorCode: undefined, latestErrorCode: undefined }).needsNewContext,
    false, 'a remembered prelaunch error can retry even after the transient action error clears');
  assert.equal(contextContinuationState({ ...pendingFork, nativeForkPending: false }).needsNewContext, true);
  assert.equal(contextContinuationState({ ...pendingFork, nativeForkPending: undefined }).needsNewContext, true);
  assert.equal(contextContinuationState({ ...pendingFork, status: 'unknown' }).needsNewContext, true);
  assert.equal(contextContinuationState({ ...pendingFork, unavailableErrorCode: undefined }).needsNewContext, true,
    'an unspecified sticky failure is not treated as the old missing-context error');
  for (const code of ['CONVERSATION_RESULT_UNKNOWN', 'EXTENSIONS_CHANGED', 'NODE_CONFIG_CHANGED']) {
    for (const key of ['unavailableErrorCode', 'errorCode', 'latestErrorCode'] as const) {
      assert.equal(contextContinuationState({ ...pendingFork, [key]: code }).needsNewContext, true, `${key}: ${code}`);
    }
  }
});

test('only confirmed empty configuration rejections suppress the misleading interrupted-reply note', () => {
  const output: AssistantOutput = { version: 1, messages: [], final_message_id: null, status: 'interrupted', truncated: false };
  const turn = { status: 'failed', error: { code: 'AGENT_PROFILE_CHANGED' }, session: null,
    assistant_text: '', assistant_output: output };
  assert.equal(isEmptyPrelaunchConfigurationRejection(turn), true);
  const nativeError = { code: 'NATIVE_CONFIG_CHANGED', message: 'The referenced native configuration changed.' };
  assert.equal(isEmptyPrelaunchConfigurationRejection({ ...turn, error: nativeError }), true);
  assert.equal(isEmptyPrelaunchConfigurationRejection({ ...turn, error: nativeError, assistant_text: '已收到' }), false);
  assert.match(configurationRejectionTitle(nativeError), /重新加载并保存成员档案/);
  assert.equal(isEmptyPrelaunchConfigurationRejection({ ...turn, session: { result: { model_started: false } } }), true);
  for (const patch of [
    { session: { result: { model_started: true } } },
    { session: { result: {} } },
    { status: 'unknown' },
    { assistant_text: '已经收到的内容' },
    { error: { code: 'NETWORK_ERROR' } },
    { assistant_output: { ...output, rebuilding: true } },
    { assistant_output: { ...output, messages: [{ id: 'part', text: '正文', channel: 'answer' as const, status: 'partial' as const, basis: 'protocol' as const }] } },
    { assistant_output: { ...output, images: [{ id: 'image', status: 'generating' as const, started_at: '', updated_at: '' }] } },
  ]) assert.equal(isEmptyPrelaunchConfigurationRejection({ ...turn, ...patch }), false);
  const modern = { code: 'AGENT_PROFILE_CHANGED', message: '当前接口地址已改变，无法自动续接。' };
  assert.equal(configurationRejectionTitle(modern), modern.message);
  assert.equal(configurationRejectionTitle({ code: 'AGENT_PROFILE_CHANGED',
    message: 'Resume requires the same effective Agent runtime configuration. Start a new session after a runtime change.' }),
    'Agent 配置已更新，本轮未能续接原上下文。');
});

test('a later successful report clears the interruption without demanding a new context', () => {
  const state = contextContinuationState({ status: 'unknown', unavailable: false,
    contextRecovery: { available: false, reason: 'later_turn_succeeded' } });
  assert.equal(state.needsNewContext, false);
});
