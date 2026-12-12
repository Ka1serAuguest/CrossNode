import type { AssistantOutput } from '../../contracts/src/assistant-output.ts';
import {
  extractNextStepsFromText as contractExtractNextStepsFromText,
  MAX_NEXT_STEP_LABEL_CHARS,
  MAX_NEXT_STEPS,
  sameNextSteps,
  sanitizeNextSteps,
  stripStreamingNextStepsSuffix as contractStripStreamingNextStepsSuffix,
  type NextStepKind,
  type NextStepSuggestion,
} from '../../contracts/src/next-steps.ts';

/**
 * Workbench-side next-step helpers. Parsing and stripping are the shared contract implementation,
 * re-exported from one place so the timeline, the interleaved reply and the chat renderer can
 * never drift into a version that lets a raw control marker reach the DOM.
 */
export {
  MAX_NEXT_STEP_LABEL_CHARS,
  MAX_NEXT_STEPS,
  sameNextSteps,
  sanitizeNextSteps,
  type NextStepKind,
  type NextStepSuggestion,
};

export const extractNextStepsFromText = contractExtractNextStepsFromText;
export const stripStreamingNextStepsSuffix = contractStripStreamingNextStepsSuffix;

const NON_COMPLETED_TURN_STATUSES = new Set([
  'failed',
  'error',
  'cancelled',
  'canceled',
  'interrupted',
  'stopped',
  'running',
  'queued',
  'spawning',
  'pending',
]);

export function normalizeVisibleNextSteps(
  raw: ReadonlyArray<NextStepSuggestion> | undefined | null,
): NextStepSuggestion[] {
  if (!raw || raw.length === 0) return [];
  return sanitizeNextSteps(raw);
}

/**
 * Strip trailing partial/unclosed/closed next-steps markers from every message inside an
 * `AssistantOutput` view so neither streaming nor legacy rendering paths can leak control tags.
 */
export function sanitizeAssistantOutputForDisplay(
  output: AssistantOutput | undefined,
): AssistantOutput | undefined {
  if (!output || !Array.isArray(output.messages) || output.messages.length === 0) return output;
  let changed = false;
  const messages = output.messages.map((msg) => {
    const clean = contractStripStreamingNextStepsSuffix(msg.text);
    if (clean === msg.text) return msg;
    changed = true;
    return { ...msg, text: clean };
  });
  return changed ? { ...output, messages } : output;
}

/**
 * Pure visibility predicate for post-turn next-step suggestions:
 *  - Only shown on the latest visible turn when settled cleanly (`assistant_output.status === 'completed'`).
 *  - Never shown on cancelled/failed/interrupted turns, active/pending sends, read-only/archived chats, or Swarm workers.
 *  - Immediately invalidated when the user sends a new message (`dismissedTurnId === latestTurnId` or `pendingSend`).
 */
export function shouldShowNextSteps(options: {
  suggestions: ReadonlyArray<NextStepSuggestion> | undefined | null;
  latestTurnId?: string | null;
  dismissedTurnId?: string | null;
  turnOutputStatus?: string | null;
  turnStatus?: string | null;
  sessionActive: boolean;
  pendingSend: boolean;
  readOnly: boolean;
  isSwarmWorker: boolean;
}): boolean {
  if (!options.latestTurnId) return false;
  if (options.dismissedTurnId && options.dismissedTurnId === options.latestTurnId) return false;
  if (options.sessionActive || options.pendingSend || options.readOnly || options.isSwarmWorker) {
    return false;
  }
  if (options.turnOutputStatus !== 'completed') return false;
  if (options.turnStatus && NON_COMPLETED_TURN_STATUSES.has(options.turnStatus)) return false;
  return normalizeVisibleNextSteps(options.suggestions).length > 0;
}
