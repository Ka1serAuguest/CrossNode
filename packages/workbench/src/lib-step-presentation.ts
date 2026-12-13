import type { Step } from './lib-steps.ts';

/**
 * The concise line for one operation row: a short past-tense verb, the thing it acted on
 * reduced to what a reader scans for (file names, a command's programs, a query), and a
 * status only when something went wrong. Everything left out stays in the row's tooltip
 * and in its expanded detail; nothing here changes what the step recorded.
 *
 * Operation rows are English by design (see `opT`), so these labels are not localized.
 */
export type StepObject =
  | { kind: 'files'; items: { label: string; full: string }[]; more: number }
  | { kind: 'code'; text: string; full: string }
  | { kind: 'text'; text: string }
  | { kind: 'query'; query: string; scope?: string };

export type ConciseStep = {
  verb: string;
  object?: StepObject;
  /** Shown only for steps that did not simply succeed. */
  status?: string;
  /** The untrimmed call and outcome, for the row's tooltip. */
  full: string;
};

type Rec = Record<string, any>;
const isRec = (value: unknown): value is Rec =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const str = (value: unknown) => (typeof value === 'string' ? value : '');

const VERBS: Record<string, [done: string, active: string]> = {
  read: ['Read', 'Reading'],
  list: ['Listed', 'Listing'],
  search: ['Searched', 'Searching'],
  run: ['Ran', 'Running'],
  edit: ['Edited', 'Editing'],
  write: ['Wrote', 'Writing'],
  preview: ['Previewed', 'Previewing'],
  restore: ['Restored', 'Restoring'],
  view: ['Viewed', 'Viewing'],
  check: ['Checked', 'Checking'],
  open: ['Opened', 'Opening'],
  click: ['Clicked', 'Clicking'],
  fill: ['Filled', 'Filling'],
  select: ['Selected', 'Selecting'],
  press: ['Pressed', 'Pressing'],
  capture: ['Captured', 'Capturing'],
  stop: ['Stopped', 'Stopping'],
  extract: ['Extracted frames from', 'Extracting frames from'],
  install: ['Installed', 'Installing'],
  release: ['Released', 'Releasing'],
};

// ---------- paths ----------

export function baseName(path: string) {
  const trimmed = path.replace(/[\\/]+$/, '');
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return cut < 0 ? trimmed : trimmed.slice(cut + 1);
}

function parentAndBase(path: string) {
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  return parts.slice(-2).join('/');
}

/** File names that occur under more than one path in a group; those keep their folder. */
export function ambiguousNames(steps: Step[]): Set<string> {
  const seen = new Map<string, Set<string>>();
  for (const step of steps)
    for (const file of step.files ?? []) {
      const name = baseName(file);
      if (!seen.has(name)) seen.set(name, new Set());
      seen.get(name)!.add(file.replace(/\\/g, '/'));
    }
  return new Set([...seen].filter(([, paths]) => paths.size > 1).map(([name]) => name));
}

const MAX_FILES = 3;
function files(paths: string[], ambiguous: ReadonlySet<string>): StepObject | undefined {
  if (!paths.length) return undefined;
  return {
    kind: 'files',
    items: paths.slice(0, MAX_FILES).map((full) => {
      const name = baseName(full);
      return { label: ambiguous.has(name) ? parentAndBase(full) : name, full };
    }),
    more: Math.max(0, paths.length - MAX_FILES),
  };
}

function shortUrl(url: string) {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/\/$/, '');
    return parsed.host + (path.length > 40 ? path.slice(0, 39) + '…' : path);
  } catch {
    return url;
  }
}

// ---------- commands ----------

/** Plumbing that formats, filters or navigates rather than doing the work itself. */
const PLUMBING = new Set([
  'echo', 'printf', 'write-host', 'write-output', 'out-string', 'out-null', 'out-file', 'select-object',
  'format-table', 'format-list', 'where-object', 'foreach-object', 'sort-object', 'measure-object',
  'tee-object', 'join-path', 'resolve-path', 'split-path', 'exit', 'return', 'cd', 'set-location',
  'push-location', 'pop-location', 'pushd', 'popd', 'true', 'false', 'set', 'export', 'source', 'sleep',
  'start-sleep', 'clear', 'cls', 'head', 'tail', 'sort', 'uniq', 'wc', 'xargs', 'tee', 'cat', 'less', 'more',
  'new-object', '%', '?',
]);
const KEYWORDS = new Set([
  'if', 'elseif', 'else', 'foreach', 'for', 'while', 'do', 'until', 'switch', 'try', 'catch', 'finally',
  'function', 'param', 'then', 'fi', 'done', 'case', 'esac', 'in', 'begin', 'process', 'end', 'trap',
]);
/** CLIs whose first word after the program says what they do: `git status`, `npm run check`. */
const SUBCOMMANDS = new Set([
  'npm', 'pnpm', 'yarn', 'npx', 'bunx', 'git', 'gh', 'docker', 'kubectl', 'cargo', 'go', 'dotnet', 'pip',
  'pip3', 'uv', 'poetry', 'make', 'gradle', 'mvn', 'az', 'aws', 'gcloud', 'brew', 'apt', 'apt-get', 'winget',
  'choco', 'bun', 'deno', 'conda', 'terraform', 'helm', 'rustup',
]);
/** Interpreters whose script names the work: `node build.ts`, `python -m pytest`. */
const RUNNERS = new Set(['node', 'python', 'python3', 'py', 'tsx', 'ts-node', 'ruby', 'perl', 'php', 'bash', 'sh', 'zsh', 'pwsh', 'powershell']);
/** File housekeeping around the real work; listed after it, so `node build.ts` leads. */
const HOUSEKEEPING = new Set([
  'new-item', 'copy-item', 'remove-item', 'move-item', 'rename-item', 'get-childitem', 'get-item', 'test-path',
  'get-content', 'set-content', 'add-content', 'mkdir', 'cp', 'rm', 'mv', 'ls', 'dir', 'touch', 'chmod',
]);
const MODE_FLAGS = new Set(['--test', '-e', '--eval', '-p', '--print', '-c', '--check', '-Command', '-File', '--version']);
const CMDLET = /\b([A-Z][a-z]+-[A-Z][A-Za-z]+)\b/;
const SHORT_COMMAND = 72;

/** Split a shell script at `;`, newlines, pipes and `&&`/`||`, ignoring anything in quotes. */
export function splitStatements(script: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote = '';
  for (let index = 0; index < script.length; index++) {
    const char = script[index];
    if (quote) {
      current += char;
      if ((char === '`' || char === '\\') && quote === '"' && index + 1 < script.length) current += script[++index];
      else if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'") { quote = char; current += char; continue; }
    const pair = script.slice(index, index + 2);
    if (pair === '&&' || pair === '||') { out.push(current); current = ''; index++; continue; }
    if (char === ';' || char === '\n' || char === '\r' || char === '|') { out.push(current); current = ''; continue; }
    current += char;
  }
  out.push(current);
  return out.map((part) => part.trim()).filter(Boolean);
}

function tokens(segment: string): string[] {
  const out: string[] = [];
  const pattern = /"((?:[^"`\\]|[`\\].)*)"|'([^']*)'|(\S+)/g;
  for (let match = pattern.exec(segment); match; match = pattern.exec(segment))
    out.push(match[1] ?? match[2] ?? match[3]);
  return out;
}

const program = (token: string) => baseName(token).replace(/\.(exe|cmd|bat)$/i, '');

/** The program a statement runs, with the word that says what for; '' for plumbing. */
export function commandHead(segment: string): string {
  let text = segment.trim()
    .replace(/^(?:[A-Za-z_]\w*=\S*\s+)+/, '') // POSIX env prefix: `FOO=1 npm test`
    .replace(/^\$[\w:]+\s*\+?=\s*/, '') // PowerShell assignment keeps its right side: `$files = Get-ChildItem …`
    .replace(/^(?:\[[\w.]+\]\s*)+/, '') // `[bool](…)`
    .replace(/^[&@(!{]+\s*/, '') // call operator, sub-expressions, script blocks
    .replace(/^\.\s+/, ''); // dot-sourcing
  const first = tokens(text)[0] ?? '';
  const keyword = KEYWORDS.has(first.toLowerCase().replace(/[({].*$/, ''));
  // A quoted program path (`"C:\Program Files\nodejs\node.exe" build.ts`) is still a program;
  // any other quoted text (`$b = '.scratch/x'`) is a value, not something that runs.
  const quotedProgram = /^["']/.test(text) && /\.(?:exe|cmd|bat|com)$/i.test(first);
  if (/^[A-Za-z_]\w*=/.test(first)) return ''; // a bare assignment runs nothing
  // An expression or control statement: name the cmdlet inside it, if it runs one.
  if (!first || keyword || !quotedProgram && /^["'$(\d-]/.test(text)) {
    const cmdlet = CMDLET.exec(text)?.[1];
    return cmdlet && !PLUMBING.has(cmdlet.toLowerCase()) ? cmdlet : '';
  }
  const [head, ...args] = tokens(text);
  const name = program(head);
  if (!name || PLUMBING.has(name.toLowerCase()) || /^[^A-Za-z.]/.test(name)) return '';
  const words = args.filter((arg) => !arg.startsWith('-') && !/^\d?[<>*]/.test(arg));
  if (SUBCOMMANDS.has(name.toLowerCase())) {
    const [sub, next] = words;
    if (!sub) return name;
    return ['run', 'exec', 'run-script', 'compose', 'x', 'dlx'].includes(sub) && next ? `${name} ${sub} ${next}` : `${name} ${sub}`;
  }
  if (RUNNERS.has(name.toLowerCase())) {
    const flag = args[0]?.startsWith('-') ? args[0].replace(/=.*$/, '') : '';
    if (flag === '-m' && args[1]) return `${name} -m ${args[1]}`;
    // A mode flag (`node --test`, `python -c`) names the work better than any later argument.
    if (MODE_FLAGS.has(flag) || flag && !words.length) return `${name} ${flag}`;
    const script = words[0];
    return script ? `${name} ${baseName(script)}` : name;
  }
  return name;
}

/**
 * A command as a reader wants it: a short one as typed; a script as the programs it runs
 * (`node build.ts, node shot.ts`), so a ten-statement PowerShell block does not fill the row.
 */
export function summarizeCommand(script: string): string {
  const text = script.trim();
  const statements = splitStatements(text);
  if (statements.length <= 1 && text.length <= SHORT_COMMAND) return text;
  const heads: string[] = [];
  for (const statement of statements) {
    const head = commandHead(statement);
    if (head && !heads.includes(head)) heads.push(head);
  }
  if (!heads.length) {
    const line = text.split('\n')[0];
    return line.length > SHORT_COMMAND ? line.slice(0, SHORT_COMMAND - 1) + '…' : line;
  }
  // Real work first (stable within each rank), housekeeping after.
  const ranked = heads
    .map((head, index) => ({ head, index, rank: HOUSEKEEPING.has(head.split(' ')[0].toLowerCase()) ? 1 : 0 }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((item) => item.head);
  return ranked.length > 3 ? ranked.slice(0, 2).join(', ') + ` +${ranked.length - 2}` : ranked.join(', ');
}

/** The script a command step ran: a shell's `-Command` text, or `program args…`. */
function commandScript(step: Step, input: Rec): string {
  if (str(input.script)) return str(input.script);
  if (str(input.command)) return str(input.command);
  if (str(input.CommandLine)) return str(input.CommandLine);
  if (str(input.executable)) {
    const args: string[] = Array.isArray(input.args) ? input.args.map(String) : [];
    const shell = /^(?:.*[\\/])?(?:powershell|pwsh|cmd|bash|sh|zsh)(?:\.exe)?$/i.test(str(input.executable));
    const flag = args.findIndex((arg) => ['-command', '-c', '/c', '-lc'].includes(arg.toLowerCase()));
    if (shell && flag >= 0 && flag === args.length - 2) return args[flag + 1];
    return [program(str(input.executable)), ...args].join(' ');
  }
  return step.target;
}

// ---------- status ----------

function exitCode(step: Step) {
  return /Exit code (-?\d+)/.exec(step.failure?.reason ?? '')?.[1] ?? /Exit code (-?\d+)/.exec(step.detail ?? '')?.[1];
}

/**
 * Success stays silent. Anything else keeps its cause on the row, because a failure is rare
 * and is exactly what the reader needs without hovering: "Exit 1 · Build failed: 3 errors",
 * "Failed · Page changed; action not performed". The row ellipsizes; the tooltip has it all.
 */
function statusOf(step: Step): string | undefined {
  if (step.status === 'ok' || step.status === 'running') return undefined;
  const reason = step.failure?.reason ?? step.detail ?? '';
  if (step.status === 'failed') {
    const code = exitCode(step);
    if (code && (!step.failure || step.failure.category === 'command_failed')) {
      // "Exit code 1 · Build failed" → "Exit 1 · Build failed"; the icon already says it failed.
      const rest = reason.replace(/^Exit code -?\d+(?:\s*·\s*)?/, '').trim();
      return 'Exit ' + code + (rest ? ' · ' + rest : '');
    }
  }
  const label = step.failure?.label ?? (step.status === 'failed' ? 'Failed' : step.status === 'waiting' ? 'Pending'
    : step.status === 'declined' ? 'Denied' : 'Incomplete');
  return reason && reason !== label && step.status !== 'declined' ? `${label} · ${reason}` : label;
}

// ---------- the line ----------

function describe(step: Step, ambiguous: ReadonlySet<string>): { op: string; verb?: string; object?: StepObject } {
  const tool = (step.toolName ?? '').replace(/^mcp__crossnode__|^crossnode_|^mcp_crossnode_/, '');
  const input: Rec = isRec(step.input) ? step.input : {};
  const target = (step.target ?? '').split('\n')[0].trim();
  const text = (value: string): StepObject | undefined => (value ? { kind: 'text', text: value } : undefined);
  const query = (q: string, scope: string): StepObject | undefined =>
    q ? { kind: 'query', query: q, ...(scope ? { scope: baseName(scope) || scope } : {}) } : text(target);
  const fileObject = files(step.files ?? [], ambiguous) ?? text(target);
  if (step.kind === 'command' && step.action === 'command_start' || ['Bash', 'PowerShell', 'run_command'].includes(tool)) {
    // An agent's own description already reads as a sentence ("Run the unit tests"); no verb.
    const description = str(input.description).trim();
    if (description) return { op: '', verb: '', object: text(description) };
    const script = commandScript(step, input);
    return { op: 'run', object: script ? { kind: 'code', text: summarizeCommand(script), full: script } : undefined };
  }
  switch (tool) {
    case 'files_read': case 'Read': case 'view_file': case 'documents_read': case 'media_read':
      return { op: 'read', object: fileObject };
    case 'files_stat':
      return { op: 'check', object: fileObject };
    case 'images_read':
      return { op: 'view', object: fileObject };
    case 'video_frames':
      return { op: 'extract', object: fileObject };
    case 'files_list': case 'LS': case 'list_dir': case 'list_directory':
      return { op: 'list', object: text(target) };
    case 'Glob': case 'find_by_name':
      return { op: 'search', object: query(str(input.pattern) || str(input.Pattern), str(input.path) || str(input.SearchDirectory)) };
    case 'files_search': case 'Grep': case 'grep_search':
      return { op: 'search', object: query(str(input.query) || str(input.pattern) || str(input.Query), str(input.path) || str(input.glob) || str(input.SearchPath)) };
    case 'rules_read':
      return { op: 'read', object: text(target) };
    case 'skills_read':
      return { op: 'read', object: text(target ? 'skill ' + target : 'skill') };
    case 'git_status':
      return { op: 'check', object: text('git status') };
    case 'git_diff':
      return { op: 'view', object: text('git diff') };
    case 'changes_preview':
      return { op: 'preview', object: fileObject };
    case 'changes_restore':
      return { op: 'restore', object: fileObject };
    case 'changes_get':
      return { op: 'view', object: text('changes') };
    case 'Write': case 'write_to_file':
      return { op: 'write', object: fileObject };
    case 'commands_status':
      return { op: 'check', object: text('command status') };
    case 'commands_output':
      return { op: 'read', object: text('command output') };
    case 'commands_cancel':
      return { op: 'stop', object: text('command') };
    case 'browser_open': case 'browser_navigate': case 'WebFetch': case 'read_url_content':
      return { op: 'open', object: text(shortUrl(str(input.url) || str(input.Url) || target)) };
    case 'browser_snapshot':
      return { op: 'read', object: text('page') };
    case 'browser_screenshot':
      return { op: 'capture', object: text('page') };
    case 'browser_tabs':
      return { op: 'list', object: text('browser tabs') };
    case 'browser_release':
      return { op: 'release', object: text('browser') };
    case 'browser_action': {
      const action = str(input.action).toLowerCase();
      const selector = str(input.selector);
      return { op: VERBS[action] ? action : 'click', object: selector ? { kind: 'code', text: selector, full: selector } : undefined };
    }
    case 'WebSearch': case 'search_web':
      return { op: 'search', object: query(str(input.query), '') };
    case 'workspace_info':
      return { op: 'check', object: text('workspace') };
    case 'operations_get': case 'operations_lookup':
      return { op: 'check', object: text('operation') };
    case 'skills_install':
      return { op: 'install', object: text(target) };
  }
  switch (step.kind) {
    case 'change': return { op: 'edit', object: fileObject };
    case 'read': return { op: 'read', object: fileObject };
    case 'search': return { op: 'search', object: text(target) };
    case 'command': return { op: 'run', object: target ? { kind: 'code', text: summarizeCommand(target), full: target } : undefined };
    default: return { op: '', verb: step.verb, object: text(target) };
  }
}

export function objectText(object: StepObject | undefined): string {
  if (!object) return '';
  switch (object.kind) {
    case 'files': return object.items.map((item) => item.label).join(', ') + (object.more ? ` +${object.more}` : '');
    case 'code': case 'text': return object.text;
    case 'query': return `"${object.query}"` + (object.scope ? ` in ${object.scope}` : '');
  }
}

/** The concise row for an action step; thinking and session notices keep their own form. */
export function conciseStep(step: Step, ambiguous: ReadonlySet<string> = new Set()): ConciseStep | null {
  if (step.kind === 'thinking') return null;
  const { op, verb, object } = describe(step, ambiguous);
  const pair = VERBS[op];
  const label = pair ? pair[step.status === 'running' ? 1 : 0] : verb ?? step.verb;
  const status = statusOf(step);
  const reason = step.failure ? [step.failure.label, step.failure.reason].filter(Boolean).join(' · ') : step.detail ?? '';
  const fullTarget = object?.kind === 'code' ? object.full
    : object?.kind === 'files' ? (step.files ?? []).join(', ') : objectText(object) || step.target;
  return {
    verb: label,
    ...(object ? { object } : {}),
    ...(status ? { status } : {}),
    full: [[label, fullTarget].filter(Boolean).join(' '), reason].filter(Boolean).join('\n'),
  };
}
