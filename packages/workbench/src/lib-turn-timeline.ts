import type { AssistantOutputMessage } from '../../contracts/src/assistant-output.ts';
import type { ReplyTimelinePart } from './lib-interjection-transcript.ts';
import { stepSequence, type Step } from './lib-steps.ts';

export type TimelineSegment =
  | { kind: 'message'; id: string; message: AssistantOutputMessage; progress: boolean; original: boolean }
  | { kind: 'text'; id: string; text: string }
  /**
   * One work block: the thoughts and operations between two pieces of visible text, in order.
   * It reads as a single line (the current thought or action, then a summary), so a long run of
   * think/act beats never stacks up and then collapses under the reader.
   */
  | { kind: 'steps'; id: string; steps: Step[] }
  /** The turn's plan, placed where it was first written; the card shows its latest state. */
  | { kind: 'plan'; id: string }
  | Exclude<ReplyTimelinePart, { kind: 'reply' }>;

export interface LiveTimelinePulse {
  /** All currently running non-thinking tool steps in execution order. */
  runningTools: Step[];
  /** Latest meaningful heading/line from the newest thinking step, if any. */
  latestThought: { id: string; summary: string } | null;
  /** Up to 2 most recent settled non-thinking steps so live progress reads continuously. */
  recentSteps: Step[];
}

export function extractLatestThoughtSummary(detail: string | undefined): string {
  if (!detail) return '';
  const lines = detail
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return '';
  const latestHeading = [...lines]
    .reverse()
    .find((line) => /^\*\*[^*]+\*\*/.test(line) || /^#{1,3}\s+/.test(line));
  const raw = latestHeading ?? lines.at(-1) ?? '';
  const cleaned = raw
    .replace(/^#{1,3}\s+/, '')
    .replace(/^\*\*(.+?)\*\*.*$/, '$1')
    .trim();
  const text = cleaned || raw;
  const chars = Array.from(text);
  return chars.length > 96 ? chars.slice(0, 96).join('').trimEnd() + '…' : text;
}

/** Distill an in-progress turn's steps into active parallel tool pills, latest thought, and 1–2 recent beats. */
export function extractLiveTimelinePulse(steps: readonly Step[]): LiveTimelinePulse {
  const runningTools: Step[] = [];
  const settledActions: Step[] = [];
  let latestThought: { id: string; summary: string } | null = null;
  for (const step of steps) {
    if (step.kind === 'thinking') {
      const summary = extractLatestThoughtSummary(step.detail);
      if (summary) latestThought = { id: step.id, summary };
      continue;
    }
    if (step.status === 'running') {
      runningTools.push(step);
    } else {
      settledActions.push(step);
    }
  }
  return {
    runningTools,
    latestThought,
    recentSteps: settledActions.slice(-2),
  };
}

/** Preserve the text slices around user input, then merge in the operations on the same event clock. */
export function timelineSegments(parts: ReplyTimelinePart[], steps: Step[],
  plan?: { id: string; sequence: number } | null): TimelineSegment[] {
  const firstPosition = new Map<string, number>();
  let finalMessageId: string | null = null;
  for (const part of parts) {
    if (part.kind !== 'reply') continue;
    finalMessageId = part.output?.final_message_id ?? finalMessageId;
    for (const message of part.output?.messages ?? []) {
      if (message.event_sequence !== undefined && !firstPosition.has(message.id)) {
        firstPosition.set(message.id, message.event_sequence);
      }
    }
  }
  const operations: Array<{ step?: Step; plan?: string; sequence: number }> = steps.map(step => {
    const sequence = stepSequence.get(step) ?? 0;
    const before = step.beforeMessageId && firstPosition.get(step.beforeMessageId);
    // Claude can deliver the thinking summary in a snapshot after streaming its associated text.
    return { step, sequence: typeof before === 'number' ? Math.min(sequence, before - 0.5) : sequence };
  });
  if (plan) operations.push({ plan: plan.id, sequence: plan.sequence });
  operations.sort((a, b) => a.sequence - b.sequence);

  const segments: TimelineSegment[] = [];
  let cursor = 0;
  const addOperations = (through: number, beforeText = false) => {
    while (cursor < operations.length) {
      const { step, plan: planId, sequence } = operations[cursor];
      if (sequence > through || beforeText && sequence === through) break;
      cursor++;
      if (planId !== undefined) {
        segments.push({ kind: 'plan', id: planId });
        continue;
      }
      if (!step) continue;
      if (step.kind === 'thinking' && !step.detail) continue;
      const last = segments.at(-1);
      if (last?.kind === 'steps') last.steps.push(step);
      else segments.push({ kind: 'steps', id: step.id, steps: [step] });
    }
  };

  let fragment = 'head';
  for (const [index, part] of parts.entries()) {
    if (part.kind !== 'reply') {
      segments.push(part);
      fragment = `${part.kind}:${part.item.id}`;
      continue;
    }
    const output = part.render_output ?? part.output;
    const messages = output?.messages.filter(message => message.text.trim()) ?? [];
    const next = parts[index + 1];
    const lastPosition = messages.findLast(message => message.event_sequence !== undefined)?.event_sequence;
    const limit = !next ? Infinity : next.kind !== 'reply' ? next.sequence ?? lastPosition ?? -Infinity : -Infinity;
    for (const message of messages) {
      const final = message.id === finalMessageId;
      const progress = !final && (message.channel === 'progress' || !!finalMessageId && message.channel === 'answer');
      // Older records don't contain text positions. Keep the progress before the operations
      // and the answer after them, using recorded input boundaries wherever available.
      if (message.event_sequence !== undefined) {
        addOperations(Math.min(limit, message.event_sequence), message.event_sequence <= limit);
      } else if (!progress) {
        addOperations(limit);
      }
      segments.push({ kind: 'message', id: `${fragment}:${message.id}`, message, progress,
        original: !final && message.channel === 'unclassified' && message.basis === 'legacy' });
    }
    addOperations(limit);
    if (!output && part.text) segments.push({ kind: 'text', id: fragment, text: part.render_text ?? part.text });
  }
  return segments;
}
