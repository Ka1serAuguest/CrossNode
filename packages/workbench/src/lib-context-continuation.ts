import { t as tr } from './lib-i18n.ts';
import { errorPresentation } from './lib-failure-presentation.ts';
import type { AssistantOutput } from '../../contracts/src/assistant-output.ts';

const NEW_CONTEXT_ERRORS = new Set([
  'CONVERSATION_CONTEXT_UNAVAILABLE',
  'CONVERSATION_RESULT_UNKNOWN',
  'EXTENSIONS_CHANGED',
  'NODE_CONFIG_CHANGED',
]);

/** A rejected compatibility check says nothing about whether the old native context still exists. */
export const requiresNewContextForError = (code?: string) => !!code && NEW_CONTEXT_ERRORS.has(code);

/** Display-only ancestry must not dictate whether this conversation can continue. */
export function conversationContextError(conversationId: string, turn?: {
  conversation_id: string;
  error?: { code?: string } | null;
  session?: { result?: unknown } | null;
}) {
  if (!turn || turn.conversation_id !== conversationId) return undefined;
  if (turn.error?.code) return turn.error.code;
  const result = turn.session?.result;
  if (!result || typeof result !== 'object' || !('error' in result)) return undefined;
  const error = result.error;
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code : undefined;
}

export function contextContinuationState({ status, unavailable, unavailableErrorCode, errorCode, latestErrorCode, nativeForkPending, contextRecovery }: {
  status: string;
  unavailable: boolean;
  unavailableErrorCode?: string;
  errorCode?: string;
  latestErrorCode?: string;
  nativeForkPending?: boolean;
  contextRecovery?: { available: boolean; reason?: string };
}) {
  const retryableForkError = (code?: string) => nativeForkPending && code === 'CONVERSATION_CONTEXT_UNAVAILABLE';
  const preserved = contextRecovery?.available || contextRecovery?.reason === 'uncertain_input' ||
    contextRecovery?.reason === 'later_turn_succeeded';
  const recoverable = (code?: string) => preserved && code === 'CONVERSATION_RESULT_UNKNOWN';
  const needsNewContext = (status === 'unknown' && !preserved) ||
    (unavailable && !retryableForkError(unavailableErrorCode) && !recoverable(unavailableErrorCode)) ||
    (requiresNewContextForError(errorCode) && !retryableForkError(errorCode) && !recoverable(errorCode)) ||
    (requiresNewContextForError(latestErrorCode) && !retryableForkError(latestErrorCode) && !recoverable(latestErrorCode));
  return {
    needsNewContext,
    retryableConfiguration: !needsNewContext &&
      (errorCode === 'AGENT_PROFILE_CHANGED' || latestErrorCode === 'AGENT_PROFILE_CHANGED'),
  };
}

/** Suppress only an empty synthetic interruption, never any text, image, or unknown execution. */
export function isEmptyPrelaunchConfigurationRejection(turn: {
  status: string;
  error?: { code: string } | null;
  session?: { result?: unknown } | null;
  assistant_text: string;
  assistant_output?: AssistantOutput;
}) {
  if (turn.status !== 'failed' ||
      (turn.error?.code !== 'AGENT_PROFILE_CHANGED' && turn.error?.code !== 'NATIVE_CONFIG_CHANGED')) return false;
  if (turn.session && (turn.session.result as { model_started?: boolean } | null)?.model_started !== false) return false;
  return !turn.assistant_text.trim() && !turn.assistant_output?.rebuilding &&
    !turn.assistant_output?.images?.length && !turn.assistant_output?.messages.some(message => message.text.trim());
}

export function configurationRejectionTitle(error: { code: string; message: string }) {
  if (error.code === 'NATIVE_CONFIG_CHANGED')
    return tr("原生配置已变化。请核对连接和工具设置，重新加载并保存成员档案后再发送。",
      "Native configuration changed. Review the connection and tools, reload and save the Agent profile, then send again.");
  if (error.code === 'AGENT_PROFILE_CHANGED' && error.message.startsWith('Resume requires the same effective Agent runtime configuration.'))
    return tr("Agent 配置已更新，本轮未能续接原上下文。", "Agent settings changed. This turn could not resume the previous context.");
  const failure = errorPresentation(error);
  return failure ? failure.label + '：' + failure.reason : error.message;
}
