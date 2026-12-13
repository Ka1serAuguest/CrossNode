import { parsePatch } from 'diff';
import { parseToolResultJson } from './lib-browser-tool-error.ts';
import { diffLines, type DiffLine } from './lib-diff.ts';
import type { Step } from './lib-steps.ts';

/**
 * What an expanded step shows, read from the call it made, the way CCD does: a command as
 * `$ command` with its output beneath, an edit as its line diff, a search as its matches per
 * file, a read as the text it returned. Anything else (and the raw request/response of any
 * failure) stays available as data; nothing here is inferred beyond the recorded call.
 */
export type StepView =
  | { kind: 'command'; script: string; output?: string }
  | { kind: 'diff'; files: { path: string; hunks: DiffLine[][]; truncated: boolean }[] }
  | { kind: 'search'; query: string; scope?: string; groups: { path: string; lines: { line?: number; text: string }[] }[]; text?: string }
  | { kind: 'read'; files: { path: string; start: number; text: string; truncated: boolean }[] };

type Rec = Record<string, any>;
const isRec = (value: unknown): value is Rec =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const str = (value: unknown) => (typeof value === 'string' ? value : '');
const lf = (value: string) => value.replace(/\r\n?/g, '\n');

const DIFF_LINES = 400;
const READ_LINES = 80;
const SEARCH_LINES = 120;
const SHELLS = /^(?:.*[\\/])?(?:powershell|pwsh|cmd|bash|sh|zsh)(?:\.exe)?$/i;
const SCRIPT_FLAGS = new Set(['-command', '-c', '/c', '-lc']);

/** The tool's own response body: Crossnode wraps it in `{ data }`, Claude may pass JSON text. */
function responseData(result: unknown): Rec | undefined {
  let value = result;
  if (typeof value === 'string') {
    try { value = parseToolResultJson(value); } catch { return; }
  }
  if (!isRec(value)) return;
  return isRec(value.data) ? value.data : value;
}

function quote(arg: string) {
  return /^[\w@%+=:,./\\-]+$/.test(arg) ? arg : JSON.stringify(arg);
}

/** `executable args…` as typed; a shell given `-Command <script>` shows just the script. */
export function commandLine(executable: string, args: string[]): string {
  if (SHELLS.test(executable)) {
    const flag = args.findIndex(arg => SCRIPT_FLAGS.has(arg.toLowerCase()));
    if (flag >= 0 && flag === args.length - 2) return args[flag + 1];
  }
  const name = executable.split(/[\\/]/).pop() ?? executable;
  return [name.replace(/\.exe$/i, ''), ...args.map(quote)].join(' ');
}

function hunks(pairs: { before: string; after: string }[]) {
  let budget = DIFF_LINES;
  let truncated = false;
  const out: DiffLine[][] = [];
  for (const { before, after } of pairs) {
    if (budget <= 0) { truncated = true; break; }
    const removed = before ? lf(before).split('\n').map(text => ({ op: '-' as const, text })) : [];
    const added = after ? lf(after).replace(/\n$/, '').split('\n').map(text => ({ op: '+' as const, text })) : [];
    // A new file is all additions; an edit is its line diff (or both sides if too large to diff).
    const lines = !before || !after ? [...removed, ...added] : diffLines(lf(before), lf(after)) ?? [...removed, ...added];
    // Replacements carry only the edited region; whole files keep three lines of context.
    const shown = trimContext(lines, 3);
    if (shown.length > budget) truncated = true;
    out.push(shown.slice(0, budget));
    budget -= shown.length;
  }
  return { hunks: out.filter(lines => lines.length), truncated };
}

function trimContext(lines: DiffLine[], context: number): DiffLine[] {
  const changed = lines.map((line, index) => line.op === ' ' ? -1 : index).filter(index => index >= 0);
  if (!changed.length) return [];
  const keep = new Set<number>();
  for (const index of changed)
    for (let near = index - context; near <= index + context; near++) if (near >= 0 && near < lines.length) keep.add(near);
  return lines.filter((_, index) => keep.has(index));
}

function patchHunks(diff: string, kindType = '') {
  const normalized = lf(diff);
  if (!normalized.trim()) return { hunks: [] as DiffLine[][], truncated: false };
  let budget = DIFF_LINES;
  let truncated = false;
  const out: DiffLine[][] = [];
  try {
    for (const patch of parsePatch(normalized)) {
      for (const hunk of patch.hunks) {
        if (budget <= 0) { truncated = true; break; }
        const lines: DiffLine[] = [];
        for (const raw of hunk.lines) {
          if (raw.startsWith('\\')) continue;
          const prefix = raw[0];
          if (prefix === '+' || prefix === '-' || prefix === ' ')
            lines.push({ op: prefix, text: raw.slice(1) });
          else
            lines.push({ op: ' ', text: raw });
        }
        if (!lines.length) continue;
        if (lines.length > budget) truncated = true;
        out.push(lines.slice(0, budget));
        budget -= lines.length;
      }
    }
  } catch {
    // Fall back to line-based parsing below.
  }
  if (!out.length) {
    const rawLines = normalized.replace(/\n$/, '').split('\n');
    const body = rawLines.filter((line) =>
      !line.startsWith('diff --git ') && !line.startsWith('index ') &&
      !line.startsWith('--- ') && !line.startsWith('+++ ') && !line.startsWith('\\'),
    );
    const hasDiffPrefix = body.length > 0 && body.every((line) => line === '' || /^[ +\-]/.test(line));
    const lines: DiffLine[] = hasDiffPrefix
      ? body.map((line) => {
          const prefix = line[0];
          return prefix === '+' || prefix === '-' || prefix === ' '
            ? { op: prefix, text: line.slice(1) }
            : { op: ' ', text: line };
        })
      : kindType === 'add'
        ? rawLines.map((text) => ({ op: '+' as const, text }))
        : kindType === 'delete'
          ? rawLines.map((text) => ({ op: '-' as const, text }))
          : [];
    if (lines.length) {
      if (lines.length > budget) truncated = true;
      out.push(lines.slice(0, budget));
    }
  }
  return { hunks: out, truncated };
}

function clipLines(text: string, max: number) {
  const lines = lf(text).replace(/\n$/, '').split('\n');
  return { text: lines.slice(0, max).join('\n'), truncated: lines.length > max };
}

export function stepView(step: Step): StepView | null {
  const name = step.toolName ?? '';
  const input: Rec = isRec(step.input) ? step.input : {};
  if (step.kind === 'command' && step.action === 'command_start') {
    const script = name === 'Bash' || name === 'PowerShell' || name === 'commandExecution' ? str(input.command) || step.target
      : str(input.script) ? str(input.script)
        : str(input.executable) ? commandLine(str(input.executable), Array.isArray(input.args) ? input.args.map(String) : [])
          : step.target;
    if (!script) return null;
    const output = step.output ?? (typeof step.result === 'string' && (name === 'Bash' || name === 'PowerShell') ? step.result : undefined);
    return { kind: 'command', script, ...(output?.trim() ? { output: lf(output).replace(/\n+$/, '') } : {}) };
  }
  if (step.kind === 'change') {
    if (name === 'changes_apply' || name === 'changes_preview') {
      const files = (Array.isArray(input.files) ? input.files : []).filter(isRec).map((file: Rec) => {
        const pairs = Array.isArray(file.replacements)
          ? file.replacements.filter(isRec).map((r: Rec) => ({ before: str(r.old_text), after: str(r.new_text) }))
          : typeof file.content === 'string' ? [{ before: '', after: file.content }] : [];
        return { path: str(file.path), ...hunks(pairs) };
      }).filter((file: { path: string; hunks: DiffLine[][] }) => file.path && file.hunks.length);
      return files.length ? { kind: 'diff', files } : null;
    }
    if (name === 'Edit' || name === 'Write' || name === 'MultiEdit') {
      const path = str(input.file_path) || str(input.path);
      const pairs = name === 'Write' ? [{ before: '', after: str(input.content) }]
        : name === 'MultiEdit' && Array.isArray(input.edits)
          ? input.edits.filter(isRec).map((e: Rec) => ({ before: str(e.old_string), after: str(e.new_string) }))
          : [{ before: str(input.old_string), after: str(input.new_string) }];
      const diff = hunks(pairs);
      return path && diff.hunks.length ? { kind: 'diff', files: [{ path, ...diff }] } : null;
    }
    if (name === 'fileChange' || Array.isArray(input.changes)) {
      const files = (Array.isArray(input.changes) ? input.changes : []).filter(isRec).map((file: Rec) => {
        const path = str(file.path);
        const kindType = isRec(file.kind) ? str(file.kind.type) : str(file.kind);
        return { path, ...patchHunks(str(file.diff), kindType) };
      }).filter((file: { path: string; hunks: DiffLine[][] }) => file.path && file.hunks.length);
      return files.length ? { kind: 'diff', files } : null;
    }
    return null;
  }
  if (step.kind === 'search' && (name === 'files_search' || name === 'Grep')) {
    const query = str(input.query) || str(input.pattern);
    if (!query) return null;
    const scope = str(input.path) || str(input.glob) || undefined;
    const data = responseData(step.result);
    const groups: { path: string; lines: { line?: number; text: string }[] }[] = [];
    let count = 0;
    for (const match of Array.isArray(data?.matches) ? data.matches.filter(isRec) : []) {
      if (count++ >= SEARCH_LINES) break;
      const path = str(match.path);
      const group = groups.at(-1)?.path === path ? groups.at(-1)! : (groups.push({ path, lines: [] }), groups.at(-1)!);
      group.lines.push({ ...(typeof match.line === 'number' ? { line: match.line } : {}), text: str(match.text) });
    }
    const text = !groups.length && typeof step.result === 'string' && !data ? clipLines(step.result, SEARCH_LINES).text : undefined;
    return { kind: 'search', query, ...(scope ? { scope } : {}), groups, ...(text?.trim() ? { text } : {}) };
  }
  if (step.kind === 'read' && (name === 'files_read' || name === 'Read')) {
    const data = responseData(step.result);
    const files = Array.isArray(data?.files)
      ? data.files.filter(isRec).filter((file: Rec) => typeof file.content === 'string')
        .map((file: Rec) => ({ path: str(file.path),
          start: typeof file.range?.start_line === 'number' ? file.range.start_line : 1, ...clipLines(file.content, READ_LINES) }))
      // Claude's Read already numbers its lines.
      : name === 'Read' && typeof step.result === 'string' ? [{ path: str(input.file_path), start: 0, ...clipLines(step.result, READ_LINES) }] : [];
    return files.length ? { kind: 'read', files } : null;
  }
  return null;
}
