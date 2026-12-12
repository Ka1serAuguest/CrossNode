/**
 * Shared post-turn next-step suggestion contract and zero-dependency parser/stripper
 * used by both coordinator projections and workbench streaming/final chat views.
 *
 * Redline guarantees:
 *  - Zero raw marker leakage during streaming (even across arbitrary 1-char chunk splits).
 *  - Malformed or truncated trailing control markers are silently stripped, never leaked.
 *  - Max 4 deduplicated suggestions, each label <= 40 chars.
 */

export type NextStepKind = 'send' | 'prefill';

export interface NextStepSuggestion {
  id: string;
  label: string;
  prompt: string;
  kind?: NextStepKind;
}

export const NEXT_STEPS_MARKER_PREFIX = '<!-- crossnode:next_steps';
export const MAX_NEXT_STEPS = 4;
export const MAX_NEXT_STEP_LABEL_CHARS = 40;
const MAX_NEXT_STEP_PROMPT_CHARS = 1000;
const MAX_NEXT_STEPS_PAYLOAD_CHARS = 8192;

const HTML_OPEN_RE = /<!--\s*crossnode:next_steps\b/gi;
const FENCED_OPEN_RE = /```crossnode[:-]next[-_]steps\b/gi;
const HTML_CLOSED_TAIL_RE = /^<!--\s*crossnode:next_steps\b((?:(?!-->)[\s\S])*)-->\s*$/i;
const FENCED_CLOSED_TAIL_RE = /^```(?:crossnode[:-]next[-_]steps)\s*\r?\n([\s\S]*?)\r?\n```\s*$/i;
const HTML_UNCLOSED_TAIL_RE = /^<!--\s*crossnode:next_steps\b((?:(?!-->)[\s\S])*)$/i;
const FENCED_UNCLOSED_TAIL_RE = /^```(?:crossnode[:-]next[-_]steps)\b([\s\S]*)$/i;

const PARTIAL_MARKER_CANONICAL_PREFIXES = [
  '<!-- crossnode:next_steps',
  '<!--crossnode:next_steps',
  '```crossnode:next_steps',
  '```crossnode-next-steps',
] as const;

type Rec = Record<string, unknown>;
const isRec = (value: unknown): value is Rec =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function cleanBounded(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.replace(/\s+/g, ' ').trim();
  if (!trimmed) return '';
  if (trimmed.length <= maxChars) return trimmed;
  return trimmed.slice(0, Math.max(1, maxChars - 1)).trimEnd() + '…';
}

function cleanPrompt(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  return trimmed.length > MAX_NEXT_STEP_PROMPT_CHARS
    ? trimmed.slice(0, MAX_NEXT_STEP_PROMPT_CHARS).trimEnd()
    : trimmed;
}

/** Validate and normalize up to 4 deduplicated next-step suggestions. */
export function sanitizeNextSteps(raw: unknown): NextStepSuggestion[] {
  const list = Array.isArray(raw)
    ? raw
    : isRec(raw) && Array.isArray(raw.suggestions)
      ? raw.suggestions
      : isRec(raw) && Array.isArray(raw.next_steps)
        ? raw.next_steps
        : null;
  if (!list) return [];
  const out: NextStepSuggestion[] = [];
  const seenPrompts = new Set<string>();
  for (const entry of list) {
    if (!isRec(entry)) continue;
    const rawLabel = cleanBounded(entry.label ?? entry.title, MAX_NEXT_STEP_LABEL_CHARS);
    const rawPrompt = cleanPrompt(entry.prompt ?? entry.text ?? rawLabel);
    const label = rawLabel || cleanBounded(rawPrompt, MAX_NEXT_STEP_LABEL_CHARS);
    if (!label || !rawPrompt) continue;
    const dedupeKey = rawPrompt.replace(/\s+/g, ' ').toLowerCase();
    if (seenPrompts.has(dedupeKey)) continue;
    seenPrompts.add(dedupeKey);
    const kind: NextStepKind | undefined =
      entry.kind === 'prefill' ? 'prefill' : entry.kind === 'send' ? 'send' : undefined;
    out.push({
      id: `next:${out.length + 1}`,
      label,
      prompt: rawPrompt,
      ...(kind ? { kind } : {}),
    });
    if (out.length >= MAX_NEXT_STEPS) break;
  }
  return out;
}

/**
 * True when `prefix` ends inside an unclosed triple-backtick code fence or an
 * unclosed same-line inline backtick span (e.g. `` `<!-- crossnode:next_steps` ``).
 */
function endsInsideCode(prefix: string): boolean {
  let insideFence = false;
  const lines = prefix.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      insideFence = !insideFence;
      continue;
    }
    if (insideFence) continue;
    if (i === lines.length - 1) {
      let j = 0;
      let openTicks = 0;
      while (j < line.length) {
        if (line[j] !== '`') {
          j++;
          continue;
        }
        let run = 0;
        while (j < line.length && line[j] === '`') {
          run++;
          j++;
        }
        if (openTicks === 0) openTicks = run;
        else if (openTicks === run) openTicks = 0;
      }
      if (openTicks > 0) return true;
    }
  }
  return insideFence;
}

function collectMatchStarts(text: string, re: RegExp): number[] {
  const starts: number[] = [];
  re.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match.index !== undefined) starts.push(match.index);
    if (match[0].length === 0) re.lastIndex++;
  }
  return starts;
}

/**
 * Find the start offset of a trailing partial prefix of a controlled next-steps marker
 * (e.g. `<`, `<!--`, `<!-- crossnode:ne`, ```crossnode-next`) outside code fences/inline code.
 */
function findPartialMarkerTailStart(text: string): number {
  const maxPrefixLen = 28;
  const searchFrom = Math.max(0, text.length - maxPrefixLen);
  for (let i = searchFrom; i < text.length; i++) {
    const ch = text[i];
    if (ch !== '<' && ch !== '`') continue;
    const tail = text.slice(i);
    const normalized = tail.toLowerCase().replace(/^<!--\s+/, '<!-- ');
    const isPartial = PARTIAL_MARKER_CANONICAL_PREFIXES.some((candidate) =>
      candidate.startsWith(normalized),
    );
    if (!isPartial) continue;
    const prefix = text.slice(0, i);
    if (!endsInsideCode(prefix)) return i;
  }
  return -1;
}

function parseNextStepsBody(
  cleanText: string,
  rawBody: string | undefined,
): { text: string; nextSteps: NextStepSuggestion[] } {
  const body = rawBody?.trim() ?? '';
  if (!body || body.length > MAX_NEXT_STEPS_PAYLOAD_CHARS) {
    return { text: cleanText, nextSteps: [] };
  }
  try {
    const parsed: unknown = JSON.parse(body);
    return { text: cleanText, nextSteps: sanitizeNextSteps(parsed) };
  } catch {
    return { text: cleanText, nextSteps: [] };
  }
}

/**
 * Extract and strip a trailing controlled next-steps block from a settled assistant message.
 * Scans right-to-left so earlier code-fence or inline-backtick examples never block stripping
 * of a real trailing marker, and inline backtick mentions never truncate following prose.
 * Any matched trailing controlled marker (valid, malformed, empty, or truncated) outside code
 * is ALWAYS stripped from `text` so raw control tags can never leak to the UI.
 */
export function extractNextStepsFromText(text: string): {
  text: string;
  nextSteps: NextStepSuggestion[];
} {
  if (!text) return { text, nextSteps: [] };

  // A provider may append another segment after a control comment.
  const embedded = /<!--\s*crossnode:next_steps\b([\s\S]*?)-->/gi;
  let found = false;
  let suggestions: NextStepSuggestion[] = [];
  const visible = text.replace(embedded, (match, body, index) => {
    if (endsInsideCode(text.slice(0, index))) return match;
    found = true;
    suggestions = parseNextStepsBody('', body).nextSteps;
    return '';
  });
  if (found) return { text: visible.trimEnd(), nextSteps: suggestions };
  const htmlStarts = collectMatchStarts(text, HTML_OPEN_RE);
  for (let i = htmlStarts.length - 1; i >= 0; i--) {
    const start = htmlStarts[i]!;
    const prefix = text.slice(0, start);
    if (endsInsideCode(prefix)) continue;
    const tail = text.slice(start);
    const closed = HTML_CLOSED_TAIL_RE.exec(tail);
    if (closed) {
      return parseNextStepsBody(prefix.trimEnd(), closed[1]);
    }
    if (HTML_UNCLOSED_TAIL_RE.test(tail)) {
      return { text: prefix.trimEnd(), nextSteps: [] };
    }
  }

  const fencedStarts = collectMatchStarts(text, FENCED_OPEN_RE);
  for (let i = fencedStarts.length - 1; i >= 0; i--) {
    const start = fencedStarts[i]!;
    const prefix = text.slice(0, start);
    if (endsInsideCode(prefix)) continue;
    const tail = text.slice(start);
    const closed = FENCED_CLOSED_TAIL_RE.exec(tail);
    if (closed && !/\r?\n```/.test(closed[1] ?? '')) {
      return parseNextStepsBody(prefix.trimEnd(), closed[1]);
    }
    if (FENCED_UNCLOSED_TAIL_RE.test(tail) && !/\r?\n```\s*(?:\r?\n|$)/.test(tail)) {
      return { text: prefix.trimEnd(), nextSteps: [] };
    }
  }

  return { text, nextSteps: [] };
}

/**
 * Strip any closed, unclosed, or partial trailing next-steps marker during streaming
 * so raw control comments/JSON never flicker in the chat viewport across chunk splits.
 */
export function stripStreamingNextStepsSuffix(text: string): string {
  if (!text) return text;
  let current = extractNextStepsFromText(text).text;
  const partialStart = findPartialMarkerTailStart(current);
  if (partialStart >= 0) {
    current = current.slice(0, partialStart).trimEnd();
  }
  return current;
}

export function sameNextSteps(
  a: ReadonlyArray<NextStepSuggestion> | undefined,
  b: ReadonlyArray<NextStepSuggestion> | undefined,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (
      left[i]!.id !== right[i]!.id ||
      left[i]!.label !== right[i]!.label ||
      left[i]!.prompt !== right[i]!.prompt ||
      left[i]!.kind !== right[i]!.kind
    ) {
      return false;
    }
  }
  return true;
}

/** Hold ambiguous comment prefixes until the next delta, before journaling or fan-out. */
export class NextStepsStream {
  private pending = new Map<string, string>();

  project(id: string, kind: string, payload: unknown): unknown {
    if (kind.startsWith('session.') && /^session\.(succeeded|failed|cancelled|unknown|cleaned_up)$/.test(kind))
      this.pending.delete(id);
    if (kind !== 'message.delta' || !isRec(payload) || typeof payload.text !== 'string') return payload;
    const chunk = payload.text;
    const combined = (this.pending.get(id) ?? '') + chunk;
    const start = combined.search(/<!--\s*crossnode:next_steps\b/i);
    const open = start >= 0 && combined.indexOf('-->', start) < 0;
    const partial = open ? start : combined.lastIndexOf('<');
    const hold = open || (partial >= 0 &&
      '<!-- crossnode:next_steps'.startsWith(combined.slice(partial).toLowerCase().replace(/^<!--\s*/, '<!-- ')));
    if (hold) this.pending.set(id, combined.slice(partial, partial + MAX_NEXT_STEPS_PAYLOAD_CHARS));
    else this.pending.delete(id);
    const ready = hold ? combined.slice(0, partial) : combined;
    const { text, nextSteps } = extractNextStepsFromText(ready);
    if (text === chunk && !nextSteps.length) return payload;
    // Native frames mirror the chunk. Keep equality checks in provider projectors intact.
    const clean = (value: unknown): unknown => {
      if (typeof value === 'string') return value === chunk ? text : extractNextStepsFromText(value).text;
      if (Array.isArray(value)) return value.map(clean);
      if (isRec(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clean(item)]));
      return value;
    };
    return { ...payload, text, ...(payload.native ? { native: clean(payload.native) } : {}),
      ...(nextSteps.length ? { next_steps: nextSteps } : {}) };
  }
}
