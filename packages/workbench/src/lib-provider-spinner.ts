import type { StepEvent } from './lib-steps.ts';
import { resolveEnglishSpinnerLabel, type SpinnerActivityLike } from './lib-agent-activity.ts';

/** The live status line of Codex (the ink point), DeepSeek (the halftone whale), and MiniMax (the waveform emblem). */

export const CODEX_SPINNER_VERBS: readonly string[] = ['Thinking', 'Reasoning', 'Considering'];
export const DSH_SPINNER_VERBS: readonly string[] = ['Surfacing', 'Plankton-sifting', 'Schooling'];
export const MINIMAX_SPINNER_VERBS: readonly string[] = ['Resonating', 'Harmonizing', 'Modulating', 'Synthesizing'];
export const GROK_SPINNER_VERBS: readonly string[] = ['Grokking', 'Orbiting', 'Reasoning', 'Computing'];

/** What the glyph draws. Only recorded phases pick a shape; anything else reads as thinking. */
export type SpinnerShape = 'think' | 'read' | 'run' | 'edit' | 'reply';

const SHAPES: Record<string, SpinnerShape> = {
  reading: 'read',
  searching: 'read',
  browsing: 'read',
  transferring_images: 'read',
  running_command: 'run',
  testing: 'run',
  building: 'run',
  editing: 'edit',
  responding: 'reply',
};

export function spinnerShape(activity?: SpinnerActivityLike | null): SpinnerShape {
  return SHAPES[activity?.phase?.trim() ?? ''] ?? 'think';
}

const PLAYFUL_PHASES = new Set(['thinking', 'waiting_model', 'working', '']);

/** Concrete statuses in English; one turn-stable verb while the model is only thinking. */
export function resolveProviderSpinnerText(
  verbs: readonly string[],
  seed: string,
  activity?: SpinnerActivityLike | null,
): string {
  const phase = activity?.phase?.trim() ?? '';
  const english = resolveEnglishSpinnerLabel(activity);
  // Transport waits and inactivity notices are not evidence of reasoning.
  if (english && (activity?.transport || !PLAYFUL_PHASES.has(phase) || english === 'Waiting for activity')) return english;
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return verbs[(hash >>> 0) % verbs.length];
}

export type ProviderTurnTokens = { inputTokens: number; outputTokens: number };

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/** Codex reports each model request in `thread/tokenUsage/updated.last`; the turn is their sum. */
export function extractCodexTurnTokens(events: readonly StepEvent[]): ProviderTurnTokens {
  const turns = new Set<string>();
  const requests = new Map<string, { turn: string; input: number; output: number }>();
  for (const event of events) {
    const native = record(record(event.payload)?.native);
    const params = record(native?.params);
    if (!native || !params) continue;
    if (native.method === 'turn/started') {
      const id = record(params.turn)?.id;
      if (typeof id === 'string') turns.add(id);
      continue;
    }
    if (native.method !== 'thread/tokenUsage/updated') continue;
    const usage = record(params.tokenUsage);
    const last = record(usage?.last);
    if (!last) continue;
    const turn = typeof params.turnId === 'string' ? params.turnId : '';
    // A repeated notification carries the same counters and must not count twice.
    requests.set(JSON.stringify([turn, last, usage?.total ?? null]), {
      turn,
      input: count(last.inputTokens),
      output: count(last.outputTokens),
    });
  }
  let inputTokens = 0;
  let outputTokens = 0;
  for (const request of requests.values()) {
    // A resumed thread can report the previous turn late.
    if (turns.size && request.turn && !turns.has(request.turn)) continue;
    inputTokens = Math.max(inputTokens, request.input);
    outputTokens += request.output;
  }
  return { inputTokens, outputTokens };
}

/** One finished DSH model request, keyed so that replays do not count twice. */
export type DshRequestUsage = { key: string; input: number; output: number };

export function readDshUsage(payload: unknown): DshRequestUsage | null {
  const root = record(payload);
  const native = record(root?.native);
  if (native?.method !== 'session.event') return null;
  const event = record(record(native.params)?.event);
  if (!event || (event.type !== 'assistant/message' && event.type !== 'assistant/attempt')) return null;
  const data = record(event.data);
  let usage = record(data?.usage);
  if (!usage && Array.isArray(data?.stream)) {
    for (const row of data.stream) {
      const chunk = record(record(row)?.chunk);
      if (chunk?.type === 'usage') usage = record(chunk.usage) ?? usage;
    }
  }
  if (!usage) return null;
  const input = count(usage.inputTokens) + count(usage.cacheReadTokens) + count(usage.cacheWriteTokens);
  const output = count(usage.outputTokens);
  if (!input && !output) return null;
  return { key: typeof event.seq === 'number' ? `seq:${event.seq}` : JSON.stringify([data?.turn, data?.step, input, output]), input, output };
}

/* DSH carries usage on `message.delta` rows, which step pages leave out. They are picked off the
   live stream as they pass, and kept outside React so a remounted turn keeps its count. */
const dshStreamUsage = new Map<string, Map<string, DshRequestUsage>>();
const DSH_SESSION_LIMIT = 40;

export function captureDshUsage(sessionId: string, payload: unknown): boolean {
  const usage = readDshUsage(payload);
  if (!usage) return false;
  let requests = dshStreamUsage.get(sessionId);
  if (!requests) {
    dshStreamUsage.set(sessionId, (requests = new Map()));
    if (dshStreamUsage.size > DSH_SESSION_LIMIT) dshStreamUsage.delete(dshStreamUsage.keys().next().value!);
  }
  if (requests.has(usage.key)) return false;
  requests.set(usage.key, usage);
  return true;
}

export function extractDshTurnTokens(sessionId: string, events: readonly StepEvent[]): ProviderTurnTokens {
  const requests = new Map(dshStreamUsage.get(sessionId));
  // Failed attempts stay ordinary native events, so the step pages do hold them.
  for (const event of events) {
    const usage = readDshUsage(event.payload);
    if (usage) requests.set(usage.key, usage);
  }
  let inputTokens = 0;
  let outputTokens = 0;
  for (const request of requests.values()) {
    inputTokens = Math.max(inputTokens, request.input);
    outputTokens += request.output;
  }
  return { inputTokens, outputTokens };
}

function readUsageCounts(usage: Record<string, unknown> | null): ProviderTurnTokens {
  if (!usage) return { inputTokens: 0, outputTokens: 0 };
  const inputTokens =
    count(usage.input_tokens) +
    count(usage.inputTokens) +
    count(usage.prompt_tokens) +
    count(usage.promptTokens) +
    count(usage.cache_read_input_tokens) +
    count(usage.cacheReadTokens) +
    count(usage.cache_creation_input_tokens) +
    count(usage.cacheWriteTokens);
  const outputTokens =
    count(usage.output_tokens) +
    count(usage.outputTokens) +
    count(usage.completion_tokens) +
    count(usage.completionTokens);
  return { inputTokens, outputTokens };
}

/** Reads token usage from MiniMax native notifications (`crossnode/minimax` `turn_finished.usage`,
 *  ACP `session/update` `usage_update`, or generic `inputTokens`/`outputTokens` payloads). */
export function readMinimaxUsage(payload: unknown): ProviderTurnTokens | null {
  const root = record(payload);
  if (!root) return null;
  const native = record(root.native);
  const params = record(native?.params);
  const update = record(params?.update);
  const candidates: Array<Record<string, unknown> | null> = [
    record(root.usage),
    record(native?.usage),
    record(params?.usage),
    record(record(params?.data)?.usage),
    record(update?.usage),
  ];
  if (native?.method === 'session/update' && update?.sessionUpdate === 'usage_update') {
    candidates.push(update);
  }
  let inputTokens = 0;
  let outputTokens = 0;
  for (const candidate of candidates) {
    const parsed = readUsageCounts(candidate);
    if (parsed.inputTokens > inputTokens) inputTokens = parsed.inputTokens;
    if (parsed.outputTokens > outputTokens) outputTokens = parsed.outputTokens;
  }
  if (!inputTokens && !outputTokens && native?.method === 'session/update' && update?.sessionUpdate === 'usage_update') {
    const used = count(update.used);
    if (used > 0) inputTokens = used;
  }
  if (!inputTokens && !outputTokens) return null;
  return { inputTokens, outputTokens };
}

const minimaxStreamUsage = new Map<string, ProviderTurnTokens>();
const MINIMAX_SESSION_LIMIT = 40;

export function captureMinimaxUsage(sessionId: string, payload: unknown): boolean {
  const usage = readMinimaxUsage(payload);
  if (!usage) return false;
  const prev = minimaxStreamUsage.get(sessionId);
  const nextInput = Math.max(prev?.inputTokens ?? 0, usage.inputTokens);
  const nextOutput = Math.max(prev?.outputTokens ?? 0, usage.outputTokens);
  if (prev && prev.inputTokens === nextInput && prev.outputTokens === nextOutput) return false;
  minimaxStreamUsage.set(sessionId, { inputTokens: nextInput, outputTokens: nextOutput });
  if (minimaxStreamUsage.size > MINIMAX_SESSION_LIMIT) {
    minimaxStreamUsage.delete(minimaxStreamUsage.keys().next().value!);
  }
  return true;
}

/** Reads token usage from Grok Build native traffic: the `_x.ai/session_notification` `turn_completed`
 *  usage, the `session/prompt` result `_meta` counters, or an ACP `session/update` `usage_update`. Grok spells
 *  its counters in camelCase (`inputTokens`, `outputTokens`); snake_case is accepted for forwarded copies. */
export function readGrokUsage(payload: unknown): ProviderTurnTokens | null {
  const root = record(payload);
  if (!root) return null;
  const native = record(root.native);
  const params = record(native?.params);
  const update = record(params?.update);
  const notification = record(params?.notification) ?? record(params?.event);
  const result = record(native?.result);
  const candidates: Array<Record<string, unknown> | null> = [
    record(root.usage),
    record(native?.usage),
    record(params?.usage),
    record(record(params?.data)?.usage),
    record(notification?.usage),
    record(record(notification?.data)?.usage),
    record(update?.usage),
    record(result?._meta),
    record(record(result?._meta)?.usage),
  ];
  if (native?.method === 'session/update' && update?.sessionUpdate === 'usage_update') candidates.push(update);
  let inputTokens = 0;
  let outputTokens = 0;
  for (const candidate of candidates) {
    const parsed = readUsageCounts(candidate);
    if (parsed.inputTokens > inputTokens) inputTokens = parsed.inputTokens;
    if (parsed.outputTokens > outputTokens) outputTokens = parsed.outputTokens;
  }
  if (!inputTokens && !outputTokens) return null;
  return { inputTokens, outputTokens };
}

const grokStreamUsage = new Map<string, ProviderTurnTokens>();
const GROK_SESSION_LIMIT = 40;

export function captureGrokUsage(sessionId: string, payload: unknown): boolean {
  const usage = readGrokUsage(payload);
  if (!usage) return false;
  const prev = grokStreamUsage.get(sessionId);
  const nextInput = Math.max(prev?.inputTokens ?? 0, usage.inputTokens);
  const nextOutput = Math.max(prev?.outputTokens ?? 0, usage.outputTokens);
  if (prev && prev.inputTokens === nextInput && prev.outputTokens === nextOutput) return false;
  grokStreamUsage.set(sessionId, { inputTokens: nextInput, outputTokens: nextOutput });
  if (grokStreamUsage.size > GROK_SESSION_LIMIT) grokStreamUsage.delete(grokStreamUsage.keys().next().value!);
  return true;
}

/** Extracts Grok turn token counters from step events and any captured live stream usage. */
export function extractGrokTurnTokens(events: readonly StepEvent[], sessionId?: string): ProviderTurnTokens {
  const cached = sessionId ? grokStreamUsage.get(sessionId) : undefined;
  let inputTokens = cached?.inputTokens ?? 0;
  let outputTokens = cached?.outputTokens ?? 0;
  for (const event of events) {
    const usage = readGrokUsage(event.payload);
    if (!usage) continue;
    if (usage.inputTokens > inputTokens) inputTokens = usage.inputTokens;
    if (usage.outputTokens > outputTokens) outputTokens = usage.outputTokens;
  }
  return { inputTokens, outputTokens };
}

/** Extracts MiniMax turn token counters from step events and any captured live stream usage. */
export function extractMinimaxTurnTokens(
  events: readonly StepEvent[],
  sessionId?: string,
): ProviderTurnTokens {
  const cached = sessionId ? minimaxStreamUsage.get(sessionId) : undefined;
  let inputTokens = cached?.inputTokens ?? 0;
  let outputTokens = cached?.outputTokens ?? 0;
  for (const event of events) {
    const usage = readMinimaxUsage(event.payload);
    if (!usage) continue;
    if (usage.inputTokens > inputTokens) inputTokens = usage.inputTokens;
    if (usage.outputTokens > outputTokens) outputTokens = usage.outputTokens;
  }
  return { inputTokens, outputTokens };
}
