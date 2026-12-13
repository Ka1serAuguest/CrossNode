import * as fs from 'node:fs/promises';
import type { Stats } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fail } from '../../contracts/src/index.ts';

let diffModule: typeof import('diff') | undefined;
function loadDiff(): typeof import('diff') {
  return (diffModule ??= createRequire(import.meta.url)('diff') as typeof import('diff'));
}
import type { FileChange, FileDelete } from '../../contracts/src/index.ts';
import { canonical, hash } from './hash.ts';
import ignore from 'ignore';
import type { Ignore } from 'ignore';
import type { Store } from './store.ts';

/** Count real body lines; file headers and `++`/`--` content are handled by the parser. */
export function diffLineStats(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const patch of loadDiff().parsePatch(diff))
    for (const hunk of patch.hunks)
      for (const line of hunk.lines) {
        if (line.startsWith('+')) additions++;
        else if (line.startsWith('-')) deletions++;
      }
  return { additions, deletions };
}

const MAX_FILE = 2 * 1024 * 1024;
const MAX_BATCH_FILES = 30;
const MAX_SEARCH_FILES = 10_000;
const MAX_SEARCH_BYTES = 64 * 1024 * 1024;
const SEARCH_CONCURRENCY = 16;

const envFilePattern = /^\.env(?:\..*)?$/i;
const forbidden =
  /^(?:\.env(?:\..*)?|\.git|\.ssh|\.aws|\.azure|\.gnupg|\.kube|\.crossnode|id_rsa|id_ed25519|credentials(?:\..*)?)$/i;
// Safe public templates checked into repositories (never real secrets).
const safeEnvTemplate = /^\.env\.(?:example|sample|template|schema|defaults?)$/i;
// Safe read-only Git metadata files that may be read/statted directly in workspace.
// `.git/config`, `.git/hooks/**`, `.git/objects/**`, etc. remain strictly excluded.
const SAFE_GIT_METADATA_FILES = new Set([
  'HEAD',
  'COMMIT_EDITMSG',
  'MERGE_MSG',
  'MERGE_HEAD',
  'REBASE_HEAD',
  'CHERRY_PICK_HEAD',
  'ORIG_HEAD',
  'packed-refs',
]);
// Credential storage remains excluded, but a source module named after its
// domain (credentials.ts, credentials.test.py, etc.) is an ordinary project file.
const credentialSource =
  /^credentials(?:\.[a-z0-9_-]+)*\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts|py|pyi|java|kt|kts|cs|go|rs|rb|php|swift|c|h|cc|hh|cpp|hpp|cxx|hxx|m|mm|vue|svelte|sh|bash|ps1|cmd|bat)$/i;
const externalBrowserSecret =
  /^(?:login data|cookies|local state|web data|key4\.db|logins\.json|cert9\.db)$/i;
const ignored = new Set(['node_modules', 'dist', 'target', 'coverage', '.next']);
const binarySearchExtension =
  /\.(?:png|jpe?g|gif|webp|ico|bmp|tiff?|avif|mp4|webm|mov|avi|mkv|mp3|wav|ogg|flac|woff2?|ttf|otf|eot|pdf|zip|gz|tar|7z|rar|bz2|xz|exe|dll|so|dylib|pdb|obj|o|a|lib|class|jar|pyc|pyo|wasm|node|sqlite3?|db|db-wal|db-shm|bin|dat|psd|ai|sketch|xlsx|docx|pptx)$/i;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const gb18030Decoder = new TextDecoder('gb18030', { fatal: true });
const utf16leDecoder = new TextDecoder('utf-16le', { fatal: true });
const utf16beDecoder = new TextDecoder('utf-16be', { fatal: true });

export interface FileReadRange {
  start_line?: number;
  end_line?: number;
  /** Absolute UTF-16 offset. A continuation must supply the original expected_hash. */
  start_offset?: number;
  max_chars?: number;
  expected_hash?: string;
  line_numbers?: boolean;
}
export interface FileReplacements {
  path: string;
  expected_hash: string;
  replacements: Array<{ old_text: string; new_text: string; replace_all?: boolean }>;
}
export type FileMutation = FileChange | FileReplacements | FileDelete;
export interface ListOptions {
  pattern?: string;
  include_ignored?: boolean;
}
export interface SearchOptions {
  path?: string;
  case_sensitive?: boolean;
  regex?: boolean;
  glob?: string;
  context_lines?: number;
  include_ignored?: boolean;
  cursor?: string;
}
export interface FileStatEntry {
  path: string;
  exists: boolean;
  kind: 'file' | 'directory' | 'missing';
  size: number | null;
  mtime_ms: number | null;
  hash: string | null;
  hash_omitted_reason?: 'exceeds_max_file_bytes' | 'disabled';
  external?: true;
}
export interface RelativePathOptions {
  /** Permit explicit direct reads/stats on safe read-only `.git/` metadata paths. */
  allowSafeGitMetadata?: boolean;
  /** Permit explicit workspace-relative `.env*` files (per-project opt-in). */
  allowProjectEnvFiles?: boolean;
}
export interface FilesOptions {
  /** Per-project opt-in for explicit workspace-relative `.env*` reads/stats/edits. */
  allowProjectEnvFiles?: boolean | (() => boolean);
}
export interface ExternalAccessOptions {
  protectedDirs?: string[];
}
export interface MutationAccessOptions extends ExternalAccessOptions {
  allowExternal?: boolean;
}
export interface PreparedChange {
  path: string;
  before: Buffer | null;
  after: Buffer | null;
  expected: string | null;
  diff: string;
  external?: true;
}

export function inside(root: string, target: string) {
  const relative = path.relative(root, target);
  return (
    relative === '' ||
    (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))
  );
}
function identity(stat: { dev: number; ino: number }) {
  return `${stat.dev}:${stat.ino}`;
}
function comparePathSegments(a: string, b: string): number {
  if (a === b) return 0;
  const pa = a ? a.split('/') : [];
  const pb = b ? b.split('/') : [];
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if (pa[i] !== pb[i]) return pa[i].localeCompare(pb[i]);
  }
  return pa.length - pb.length;
}
function dirBeforeCursor(relDir: string, afterParts: string[]): boolean {
  if (!relDir || !afterParts.length) return false;
  const relParts = relDir.split('/');
  const len = Math.min(relParts.length, afterParts.length);
  for (let i = 0; i < len; i++) {
    if (relParts[i] !== afterParts[i]) return relParts[i].localeCompare(afterParts[i]) < 0;
  }
  return false;
}
async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx], idx);
    }
  };
  const count = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: count }, () => worker()));
  return results;
}
function isSensitiveSegment(
  part: string,
  isLeaf: boolean,
  options?: { allowProjectEnvFiles?: boolean },
): boolean {
  if (/\.(pem|key|pfx|p12)$/i.test(part)) return true;
  if (!forbidden.test(part)) return false;
  if (isLeaf && (credentialSource.test(part) || safeEnvTemplate.test(part))) return false;
  if (isLeaf && options?.allowProjectEnvFiles && envFilePattern.test(part)) return false;
  return true;
}

function isSafeGitMetadataPath(parts: readonly string[]): boolean {
  if (parts.length < 2 || parts[0] !== '.git') return false;
  if (parts.length === 2) return SAFE_GIT_METADATA_FILES.has(parts[1]);
  if (parts.length === 3 && parts[1] === 'info' && parts[2] === 'exclude') return true;
  if (parts[1] === 'refs') {
    const sub = parts.slice(2);
    return (
      sub.length > 0 &&
      sub.every(
        (part, index) =>
          !part.startsWith('.') &&
          !part.includes('..') &&
          !isSensitiveSegment(part, index === sub.length - 1),
      )
    );
  }
  return false;
}

export function relativePath(
  input: string,
  allowRoot = false,
  options?: RelativePathOptions,
) {
  if (input === '' && allowRoot) return '';
  if (
    !input ||
    path.win32.isAbsolute(input) ||
    path.posix.isAbsolute(input) ||
    /[\x00-\x1f:*?"<>|]/.test(input)
  )
    fail('SCOPE_DENIED', 'Use an ordinary project-relative path.');
  let normalized = input.replaceAll('\\', '/');
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  while (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  if (normalized === '' || normalized === '.') {
    if (allowRoot) return '';
    fail('SCOPE_DENIED', 'This path is not permitted.');
  }
  const parts = normalized.split('/');
  if (
    parts.length > 50 ||
    parts.some(
      (part) =>
        !part ||
        part === '.' ||
        part === '..' ||
        /[. ]$/.test(part) ||
        /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part),
    )
  )
    fail('SCOPE_DENIED', 'This path is not permitted.');
  if (options?.allowSafeGitMetadata && isSafeGitMetadataPath(parts)) {
    return parts.join('/');
  }
  if (parts.some((part, index) => isSensitiveSegment(part, index === parts.length - 1, options)))
    fail('SCOPE_DENIED', 'Sensitive paths are excluded from the P0 workspace.');
  return parts.join('/');
}

function isSensitiveExternalPath(realTarget: string, protectedDirs: string[] = []): boolean {
  const normalizedTarget = path.resolve(realTarget);
  const compareTarget =
    process.platform === 'win32' ? normalizedTarget.toLowerCase() : normalizedTarget;
  for (const dir of protectedDirs) {
    if (!dir) continue;
    const resolvedDir = path.resolve(dir);
    const compareDir = process.platform === 'win32' ? resolvedDir.toLowerCase() : resolvedDir;
    if (inside(compareDir, compareTarget)) return true;
  }
  const parsed = path.parse(normalizedTarget);
  const rest = normalizedTarget.slice(parsed.root.length).replaceAll('\\', '/');
  const parts = rest.split('/').filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const isLeaf = i === parts.length - 1;
    if (isSensitiveSegment(part, isLeaf)) return true;
    if (isLeaf && externalBrowserSecret.test(part)) return true;
  }
  return false;
}

function validateExternalAbsolutePath(input: string): string {
  if (!path.isAbsolute(input))
    fail('INVALID_REQUEST', 'External access requires an absolute path.');
  if (/[\x00-\x1f]/.test(input))
    fail('SCOPE_DENIED', 'Invalid characters in path.');
  if (process.platform === 'win32' && !/^[a-zA-Z]:[\\/]/.test(input))
    fail('PATH_UNSUPPORTED', 'Only local drive paths are supported for external file mutations.');
  const resolved = path.resolve(input);
  if (process.platform === 'win32' && !/^[a-zA-Z]:[\\/]/.test(resolved))
    fail('PATH_UNSUPPORTED', 'Only local drive paths are supported for external file mutations.');
  const parsed = path.parse(resolved);
  let rest = resolved.slice(parsed.root.length).replaceAll('\\', '/');
  while (rest.length > 0 && rest.endsWith('/')) rest = rest.slice(0, -1);
  if (!rest) fail('SCOPE_DENIED', 'This path is not permitted.');
  const parts = rest.split('/');
  if (
    parts.some(
      (part) =>
        !part ||
        part === '.' ||
        part === '..' ||
        /[:*?"<>|]/.test(part) ||
        /[. ]$/.test(part) ||
        /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part),
    )
  )
    fail('SCOPE_DENIED', 'This path is not permitted.');
  return resolved;
}

/** Strict UTF-8 text validation used for writes. */
function text(bytes: Buffer) {
  if (bytes.includes(0))
    fail('PATH_UNSUPPORTED', 'Binary files are not supported by the text tools.');
  try {
    return utf8Decoder.decode(bytes);
  } catch {
    fail('PATH_UNSUPPORTED', 'Only valid UTF-8 text is supported for edits.');
  }
}

/** Read-only text decoder supporting UTF-8, UTF-16LE/BE (BOM), and strict GB18030 fallback. */
export function decodeTextBytes(bytes: Buffer): {
  content: string;
  encoding: 'utf-8' | 'utf-16le' | 'utf-16be' | 'gb18030';
  bom: boolean;
} {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    try {
      return { content: utf16leDecoder.decode(bytes.subarray(2)), encoding: 'utf-16le', bom: true };
    } catch {
      fail('PATH_UNSUPPORTED', 'Binary or invalid UTF-16LE file is not supported by text tools.');
    }
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    try {
      return { content: utf16beDecoder.decode(bytes.subarray(2)), encoding: 'utf-16be', bom: true };
    } catch {
      fail('PATH_UNSUPPORTED', 'Binary or invalid UTF-16BE file is not supported by text tools.');
    }
  }
  if (bytes.includes(0))
    fail('PATH_UNSUPPORTED', 'Binary files are not supported by the text tools.');
  try {
    const content = utf8Decoder.decode(bytes);
    return { content, encoding: 'utf-8', bom: content.startsWith('\uFEFF') };
  } catch {
    try {
      const content = gb18030Decoder.decode(bytes);
      return { content, encoding: 'gb18030', bom: false };
    } catch {
      fail('PATH_UNSUPPORTED', 'Only valid UTF-8, UTF-16, or GB18030 text is supported.');
    }
  }
}

/** Convert simple glob patterns (*, **, ?, {a,b}) into a safe RegExp without ReDoS. */
export function compileGlob(pattern: string): {
  match: (relPath: string) => boolean;
} {
  const normalized = pattern.trim().replaceAll('\\', '/').replace(/^\.\//, '');
  if (!normalized) fail('INVALID_REQUEST', 'Glob pattern cannot be empty.');
  const matchBasename = !normalized.includes('/');
  let out = '^';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '{') {
      const close = normalized.indexOf('}', i + 1);
      if (close > i + 1 && !normalized.slice(i + 1, close).includes('{')) {
        const alts = normalized
          .slice(i + 1, close)
          .split(',')
          .map((item) => item.replace(/[.+^$|()[\]\\]/g, '\\$&'));
        out += '(?:' + alts.join('|') + ')';
        i = close;
      } else {
        out += '\\{';
      }
    } else {
      out += ch.replace(/[.+^$|()[\]\\]/g, '\\$&');
    }
  }
  out += '$';
  const flags = process.platform === 'win32' ? 'i' : '';
  const regex = new RegExp(out, flags);
  return {
    match(relPath: string) {
      const clean = relPath.replaceAll('\\', '/');
      if (matchBasename) {
        const slash = clean.lastIndexOf('/');
        const base = slash >= 0 ? clean.slice(slash + 1) : clean;
        return regex.test(base) || regex.test(clean);
      }
      return regex.test(clean);
    },
  };
}

function prefixLineNumbers(slice: string, startLine: number): string {
  if (!slice) return slice;
  const parts = slice.split('\n');
  const endsWithNewline = slice.endsWith('\n');
  const limit = endsWithNewline ? parts.length - 1 : parts.length;
  const out: string[] = [];
  for (let i = 0; i < limit; i++) {
    out.push(`${startLine + i}: ${parts[i]}`);
  }
  return endsWithNewline ? out.join('\n') + '\n' : out.join('\n');
}

interface IgnoreLayer {
  prefix: string;
  matcher: Ignore;
}

function makeIgnoreMatcher(layers: IgnoreLayer[]) {
  return (name: string, directory: boolean) => {
    let excluded = false;
    for (const layer of layers) {
      const prefix = layer.prefix ? layer.prefix + '/' : '';
      if (prefix && !name.startsWith(prefix)) continue;
      const relative = name.slice(prefix.length) + (directory ? '/' : '');
      if (!relative) continue;
      const match = layer.matcher.test(relative);
      if (match.ignored) excluded = true;
      else if (match.unignored) excluded = false;
    }
    return excluded;
  };
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while (pos <= haystack.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) break;
    count++;
    pos = idx + 1;
  }
  return count;
}

function applyLiteralReplacement(
  content: string,
  oldText: string,
  newText: string,
  replaceAll: boolean,
  filePath: string,
): string {
  const tryApply = (source: string, find: string, insert: string) => {
    const first = source.indexOf(find);
    if (first < 0) return { found: false as const, result: source };
    if (replaceAll) {
      return { found: true as const, result: source.split(find).join(insert) };
    }
    if (source.indexOf(find, first + 1) >= 0) {
      const occurrences = countOccurrences(source, find);
      fail(
        'INVALID_REQUEST',
        `Literal old_text matched ${occurrences} times in ${filePath} (including overlaps). Add more surrounding context or set replace_all: true.`,
      );
    }
    return {
      found: true as const,
      result: source.slice(0, first) + insert + source.slice(first + find.length),
    };
  };

  // 1. Exact byte-for-byte literal match first.
  const exact = tryApply(content, oldText, newText);
  if (exact.found) return exact.result;

  // 2. CRLF-tolerant fallback: when editing CRLF files with LF old_text, match in
  // LF-normalized view and restore the file's original CRLF endings for new_text.
  if (content.includes('\r\n') && oldText.includes('\n') && !oldText.includes('\r\n')) {
    const normalizedOld = oldText.replace(/\r?\n/g, '\n');
    const normalizedNew = newText.replace(/\r?\n/g, '\n');
    const normalizedContent = content.replaceAll('\r\n', '\n');
    const first = normalizedContent.indexOf(normalizedOld);
    if (first >= 0) {
      const crlfOld = normalizedOld.replaceAll('\n', '\r\n');
      const crlfNew = normalizedNew.replaceAll('\n', '\r\n');
      const crlfAttempt = tryApply(content, crlfOld, crlfNew);
      if (crlfAttempt.found) return crlfAttempt.result;
      const normalizedAttempt = tryApply(normalizedContent, normalizedOld, normalizedNew);
      if (normalizedAttempt.found) return normalizedAttempt.result.replaceAll('\n', '\r\n');
    }
  }

  fail(
    'VERSION_CONFLICT',
    `The literal old_text no longer occurs in ${filePath} (file hash matched; check indentation or context).`,
  );
}

/** Stream-read a line range from files larger than MAX_FILE without loading whole file into RAM. */
async function readLargeFileRange(
  displayPath: string,
  filename: string,
  fileSize: number,
  options: FileReadRange,
) {
  const startLine = options.start_line ?? 1;
  const maxChars = options.max_chars ?? 16384;
  if (options.start_offset !== undefined || options.expected_hash !== undefined)
    fail(
      'OUTPUT_LIMIT',
      'Files larger than 2 MiB support line-range reads (start_line/end_line) without whole-file hash continuation.',
    );
  const requestedEndLine = options.end_line ?? startLine + 199;
  const handle = await fs.open(filename, 'r');
  try {
    const chunkBuf = Buffer.alloc(65536);
    const streamDecoder = new TextDecoder('utf-8', { fatal: false });
    let lineNum = 1;
    let pending = '';
    let collected = '';
    let truncated = false;
    let firstChunk = true;
    let bom = false;
    let hasCRLF = false;
    let reachedEOF = false;
    let actualEndLine = startLine;

    while (true) {
      const { bytesRead } = await handle.read(chunkBuf, 0, chunkBuf.length, null);
      if (bytesRead === 0) {
        reachedEOF = true;
        pending += streamDecoder.decode();
      } else {
        const slice = chunkBuf.subarray(0, bytesRead);
        if (firstChunk) {
          firstChunk = false;
          if (slice.subarray(0, Math.min(8192, slice.length)).includes(0))
            fail('PATH_UNSUPPORTED', 'Binary files are not supported by the text tools.');
          if (slice.length >= 3 && slice[0] === 0xef && slice[1] === 0xbb && slice[2] === 0xbf)
            bom = true;
        }
        pending += streamDecoder.decode(slice, { stream: true });
      }

      let nlIndex = pending.indexOf('\n');
      while (nlIndex >= 0) {
        const line = pending.slice(0, nlIndex + 1);
        pending = pending.slice(nlIndex + 1);
        if (!hasCRLF && line.endsWith('\r\n')) hasCRLF = true;
        if (lineNum >= startLine && lineNum <= requestedEndLine) {
          if (collected.length + line.length > maxChars) {
            const room = Math.max(0, maxChars - collected.length);
            if (room > 0) collected += line.slice(0, room);
            truncated = true;
            actualEndLine = lineNum;
            break;
          }
          collected += line;
          actualEndLine = lineNum;
        }
        lineNum++;
        if (lineNum > requestedEndLine) {
          truncated = !reachedEOF || pending.length > 0;
          break;
        }
        nlIndex = pending.indexOf('\n');
      }

      if (truncated || lineNum > requestedEndLine) break;
      if (reachedEOF) {
        if (pending.length > 0 && lineNum >= startLine && lineNum <= requestedEndLine) {
          if (collected.length + pending.length > maxChars) {
            collected += pending.slice(0, Math.max(0, maxChars - collected.length));
            truncated = true;
          } else {
            collected += pending;
          }
          actualEndLine = lineNum;
        }
        break;
      }
    }

    if (lineNum < startLine && !collected)
      fail('INVALID_REQUEST', 'The requested start line is outside this file.');

    const outputContent = options.line_numbers
      ? prefixLineNumbers(collected, startLine)
      : collected;
    return {
      path: displayPath,
      content: outputContent,
      hash: null as string | null,
      bytes: fileSize,
      encoding: 'utf-8' as const,
      bom,
      line_endings: (hasCRLF ? 'crlf' : 'lf') as 'crlf' | 'lf',
      large_file: true,
      total_lines: null as number | null,
      total_chars: null as number | null,
      range: {
        start_line: startLine,
        end_line: Math.max(startLine, actualEndLine),
        start_offset: 0,
        end_offset: collected.length,
        requested_start_line: startLine,
        requested_end_line: requestedEndLine,
        offset_unit: 'utf16_code_units' as const,
      },
      truncated,
      next_offset: null as number | null,
      next_line: truncated ? actualEndLine + 1 : null,
    };
  } finally {
    await handle.close();
  }
}

export class Files {
  root: string;
  rootIdentity: string;
  private allowProjectEnvFilesResolver: () => boolean;
  constructor(root: string, rootIdentity: string, options: FilesOptions = {}) {
    this.root = root;
    this.rootIdentity = rootIdentity;
    this.allowProjectEnvFilesResolver = () => false;
    this.setPolicy(options);
  }
  static async open(root: string, options: FilesOptions = {}) {
    if (!path.isAbsolute(root)) fail('INVALID_CONFIG', 'Workspace root must be absolute.');
    if (process.platform === 'win32' && !/^[a-zA-Z]:[\\/]/.test(root))
      fail(
        'PATH_UNSUPPORTED',
        'P0 supports local drive-letter workspaces, not UNC or device paths.',
      );
    const resolved = path.resolve(root);
    const actual = await fs.realpath(resolved);
    const stat = await fs.lstat(resolved);
    if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(resolved, actual) !== '')
      fail('PATH_UNSUPPORTED', 'Workspace root must be a real directory, not a link.');
    return new Files(resolved, identity(stat), options);
  }
  setPolicy(options: FilesOptions = {}) {
    const opt = options.allowProjectEnvFiles;
    this.allowProjectEnvFilesResolver = typeof opt === 'function' ? opt : () => Boolean(opt);
  }
  inheritedPolicy(): FilesOptions {
    return { allowProjectEnvFiles: () => this.envFilesAllowed() };
  }
  private envFilesAllowed(): boolean {
    return this.allowProjectEnvFilesResolver();
  }
  private readPathOptions(): RelativePathOptions {
    return {
      allowSafeGitMetadata: true,
      allowProjectEnvFiles: this.envFilesAllowed(),
    };
  }
  private mutationPathOptions(): RelativePathOptions {
    return {
      allowSafeGitMetadata: false,
      allowProjectEnvFiles: this.envFilesAllowed(),
    };
  }
  async rootCheck() {
    const stat = await fs.lstat(this.root);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      identity(stat) !== this.rootIdentity ||
      path.relative(this.root, await fs.realpath(this.root)) !== ''
    )
      fail('SCOPE_DENIED', 'Workspace identity changed. Register it again.');
  }
  private async resolveVerified(
    input: string,
    allowMissing = false,
    allowRoot = false,
    options: { allowInWorkspaceSymlink?: boolean; pathOptions?: RelativePathOptions } = {},
  ): Promise<{ path: string; stat: Stats | null }> {
    const relative = relativePath(input, allowRoot, options.pathOptions);
    await this.rootCheck();
    let current = this.root;
    let lastStat: Stats | null = null;
    let verifiedCanonical = true;
    const parts = relative ? relative.split('/') : [];
    for (let index = 0; index < parts.length; index++) {
      const parent = current;
      current = path.join(current, parts[index]);
      let stat;
      try {
        stat = await fs.lstat(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        if (allowMissing) {
          if (!verifiedCanonical) {
            const actualParent = await fs.realpath(parent);
            if (!inside(this.root, actualParent) || path.relative(parent, actualParent) !== '')
              fail('SCOPE_DENIED', 'Resolved path left the workspace.');
          }
          return { path: path.join(this.root, ...parts), stat: null };
        }
        fail(
          'NOT_FOUND',
          index < parts.length - 1
            ? 'Parent directory does not exist: ' + parts.slice(0, index + 1).join('/')
            : 'Requested file does not exist: ' + relative,
        );
      }
      if (stat.isSymbolicLink()) {
        if (!options.allowInWorkspaceSymlink)
          fail('PATH_UNSUPPORTED', 'Linked or special files are not supported.');
        const actual = await fs.realpath(current).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT')
            fail('NOT_FOUND', 'Symlink target does not exist: ' + relative);
          throw error;
        });
        if (!inside(this.root, actual))
          fail('PATH_UNSUPPORTED', 'Linked or special files are not supported.');
        const targetRel = path.relative(this.root, actual);
        relativePath(targetRel, true, options.pathOptions);
        const actualStat = await fs.lstat(actual);
        if (
          (!actualStat.isDirectory() && !actualStat.isFile()) ||
          (actualStat.isFile() && actualStat.nlink !== 1)
        )
          fail('PATH_UNSUPPORTED', 'Linked or special files are not supported.');
        if (index < parts.length - 1 && !actualStat.isDirectory())
          fail('PATH_UNSUPPORTED', 'Parent is not a directory.');
        current = actual;
        lastStat = actualStat;
        verifiedCanonical = true;
        continue;
      }
      if ((!stat.isDirectory() && !stat.isFile()) || (stat.isFile() && stat.nlink !== 1))
        fail('PATH_UNSUPPORTED', 'Linked or special files are not supported.');
      if (index < parts.length - 1 && !stat.isDirectory())
        fail('PATH_UNSUPPORTED', 'Parent is not a directory.');
      lastStat = stat;
      verifiedCanonical = false;
    }
    if (parts.length > 0 && !verifiedCanonical) {
      const actual = await fs.realpath(current);
      if (!inside(this.root, actual) || path.relative(current, actual) !== '')
        fail('SCOPE_DENIED', 'Resolved path left the workspace.');
    }
    return { path: current, stat: lastStat };
  }
  async resolve(
    input: string,
    allowMissing = false,
    allowRoot = false,
    options: { allowInWorkspaceSymlink?: boolean; pathOptions?: RelativePathOptions } = {},
  ) {
    return (await this.resolveVerified(input, allowMissing, allowRoot, options)).path;
  }
  private async readBytesFromVerified(
    input: string,
    verified: { path: string; stat: Stats | null },
    maxBytes = MAX_FILE,
    options: { allowInWorkspaceSymlink?: boolean; pathOptions?: RelativePathOptions } = {},
  ): Promise<Buffer> {
    const filename = verified.path;
    const before = verified.stat ?? (await fs.lstat(filename));
    const limit = maxBytes;
    const limitLabel =
      limit % (1024 * 1024) === 0 ? `${limit / (1024 * 1024)} MiB` : `${limit} bytes`;
    if (!before.isFile() || before.size > limit)
      fail('OUTPUT_LIMIT', `Read requires a regular file of at most ${limitLabel}.`);
    const handle = await fs.open(filename, 'r');
    try {
      const opened = await handle.stat();
      if (identity(opened) !== identity(before) || opened.nlink !== 1)
        fail('VERSION_CONFLICT', 'File identity changed while opening.');
      const output = Buffer.alloc(Math.min(before.size + 1, limit + 1));
      let count = 0;
      while (count < output.length) {
        const result = await handle.read(output, count, output.length - count, null);
        if (!result.bytesRead) break;
        count += result.bytesRead;
      }
      if (count > limit) fail('OUTPUT_LIMIT', 'File grew beyond the read limit.');
      const afterResolved = await this.resolveVerified(input, false, false, options);
      const after = afterResolved.stat ?? (await fs.lstat(afterResolved.path));
      if (
        identity(after) !== identity(opened) ||
        after.size !== count ||
        after.mtimeMs !== opened.mtimeMs
      )
        fail('VERSION_CONFLICT', 'File changed while reading.');
      return output.subarray(0, count);
    } finally {
      await handle.close();
    }
  }
  async readBytes(
    input: string,
    maxBytes = MAX_FILE,
    options: { allowInWorkspaceSymlink?: boolean; pathOptions?: RelativePathOptions } = {},
  ): Promise<Buffer> {
    const verified = await this.resolveVerified(input, false, false, options);
    return this.readBytesFromVerified(input, verified, maxBytes, options);
  }
  classifyMutationPath(
    input: string,
    options: MutationAccessOptions = {},
  ): { external: boolean; path: string } {
    const pathOptions = this.mutationPathOptions();
    if (!path.isAbsolute(input))
      return { external: false, path: relativePath(input, false, pathOptions) };
    if (!options.allowExternal)
      return { external: false, path: relativePath(input, false, pathOptions) };
    const resolved = validateExternalAbsolutePath(input);
    const compareRoot = process.platform === 'win32' ? this.root.toLowerCase() : this.root;
    const compareTarget = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (inside(compareRoot, compareTarget)) {
      const rel = path.relative(this.root, resolved).replaceAll('\\', '/');
      return { external: false, path: relativePath(rel, false, pathOptions) };
    }
    if (isSensitiveExternalPath(resolved, options.protectedDirs))
      fail('SCOPE_DENIED', 'Sensitive paths and Crossnode state directories are excluded.');
    return { external: true, path: resolved };
  }
  async resolveExternalForMutation(
    input: string,
    allowMissing = false,
    options: ExternalAccessOptions = {},
  ): Promise<string> {
    const resolved = validateExternalAbsolutePath(input);
    if (isSensitiveExternalPath(resolved, options.protectedDirs))
      fail('SCOPE_DENIED', 'Sensitive paths and Crossnode state directories are excluded.');
    let existing = resolved;
    const missingParts: string[] = [];
    while (true) {
      try {
        await fs.lstat(existing);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        const parent = path.dirname(existing);
        if (parent === existing)
          fail('NOT_FOUND', 'Requested path does not exist on the execution node: ' + input);
        missingParts.unshift(path.basename(existing));
        existing = parent;
      }
    }
    if (missingParts.length > 0 && !allowMissing)
      fail('NOT_FOUND', 'Requested path does not exist on the execution node: ' + input);
    const realAncestor = await fs.realpath(existing);
    const candidate = missingParts.length
      ? path.join(realAncestor, ...missingParts)
      : realAncestor;
    if (isSensitiveExternalPath(candidate, options.protectedDirs))
      fail('SCOPE_DENIED', 'Sensitive paths and Crossnode state directories are excluded.');
    if (missingParts.length === 0) {
      const stat = await fs.lstat(resolved);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1)
        fail('PATH_UNSUPPORTED', 'Linked or special files are not supported.');
      return realAncestor;
    }
    const stat = await fs.stat(realAncestor);
    if (!stat.isDirectory()) fail('PATH_UNSUPPORTED', 'Parent is not a directory.');
    return candidate;
  }
  async readExternalBytesForMutation(
    input: string,
    options: ExternalAccessOptions = {},
    maxBytes = MAX_FILE,
  ): Promise<Buffer> {
    const filename = await this.resolveExternalForMutation(input, false, options);
    const before = await fs.lstat(filename);
    const limit = maxBytes;
    const limitLabel =
      limit % (1024 * 1024) === 0 ? `${limit / (1024 * 1024)} MiB` : `${limit} bytes`;
    if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1)
      fail('PATH_UNSUPPORTED', 'Linked or special files are not supported.');
    if (before.size > limit)
      fail('OUTPUT_LIMIT', `Read requires a regular file of at most ${limitLabel}.`);
    const handle = await fs.open(filename, 'r');
    try {
      const opened = await handle.stat();
      if (identity(opened) !== identity(before) || opened.nlink !== 1)
        fail('VERSION_CONFLICT', 'File identity changed while opening.');
      const output = Buffer.alloc(Math.min(before.size + 1, limit + 1));
      let count = 0;
      while (count < output.length) {
        const result = await handle.read(output, count, output.length - count, null);
        if (!result.bytesRead) break;
        count += result.bytesRead;
      }
      if (count > limit) fail('OUTPUT_LIMIT', 'File grew beyond the read limit.');
      const afterFilename = await this.resolveExternalForMutation(input, false, options);
      const after = await fs.lstat(afterFilename);
      if (
        afterFilename !== filename ||
        identity(after) !== identity(opened) ||
        after.size !== count ||
        after.mtimeMs !== opened.mtimeMs
      )
        fail('VERSION_CONFLICT', 'File changed while reading.');
      return output.subarray(0, count);
    } finally {
      await handle.close();
    }
  }
  async readBytesForMutation(
    input: string,
    options: MutationAccessOptions = {},
    maxBytes = MAX_FILE,
  ): Promise<Buffer> {
    const target = this.classifyMutationPath(input, options);
    return target.external
      ? this.readExternalBytesForMutation(target.path, options, maxBytes)
      : this.readBytes(target.path, maxBytes, { pathOptions: this.mutationPathOptions() });
  }
  async statOne(input: string, includeHash = true): Promise<FileStatEntry> {
    const pathOptions = this.readPathOptions();
    const display = relativePath(input, true, pathOptions);
    let verified: { path: string; stat: Stats | null };
    try {
      verified = await this.resolveVerified(display, false, true, {
        allowInWorkspaceSymlink: true,
        pathOptions,
      });
    } catch (error) {
      if ((error as { code?: string }).code === 'NOT_FOUND') {
        return { path: display, exists: false, kind: 'missing', size: null, mtime_ms: null, hash: null };
      }
      throw error;
    }
    const stat = verified.stat ?? (await fs.lstat(verified.path));
    if (stat.isDirectory()) {
      return {
        path: display,
        exists: true,
        kind: 'directory',
        size: 0,
        mtime_ms: Math.round(stat.mtimeMs),
        hash: null,
      };
    }
    if (!stat.isFile()) fail('PATH_UNSUPPORTED', 'Linked or special files are not supported.');
    if (!includeHash) {
      return {
        path: display,
        exists: true,
        kind: 'file',
        size: stat.size,
        mtime_ms: Math.round(stat.mtimeMs),
        hash: null,
        hash_omitted_reason: 'disabled',
      };
    }
    if (stat.size > MAX_FILE) {
      return {
        path: display,
        exists: true,
        kind: 'file',
        size: stat.size,
        mtime_ms: Math.round(stat.mtimeMs),
        hash: null,
        hash_omitted_reason: 'exceeds_max_file_bytes',
      };
    }
    const bytes = await this.readBytesFromVerified(display, verified, MAX_FILE, {
      allowInWorkspaceSymlink: true,
      pathOptions,
    });
    return {
      path: display,
      exists: true,
      kind: 'file',
      size: bytes.length,
      mtime_ms: Math.round(stat.mtimeMs),
      hash: hash(bytes),
    };
  }
  async statExternalOne(
    input: string,
    includeHash = true,
    options: ExternalAccessOptions = {},
  ): Promise<FileStatEntry> {
    let filename: string;
    try {
      filename = await this.resolveExternal(input, options);
    } catch (error) {
      if ((error as { code?: string }).code === 'NOT_FOUND') {
        return {
          path: input,
          exists: false,
          kind: 'missing',
          size: null,
          mtime_ms: null,
          hash: null,
          external: true,
        };
      }
      throw error;
    }
    const stat = await fs.stat(filename);
    if (stat.isDirectory()) {
      return {
        path: filename,
        exists: true,
        kind: 'directory',
        size: 0,
        mtime_ms: Math.round(stat.mtimeMs),
        hash: null,
        external: true,
      };
    }
    if (!stat.isFile()) fail('PATH_UNSUPPORTED', 'Linked or special files are not supported.');
    if (!includeHash) {
      return {
        path: filename,
        exists: true,
        kind: 'file',
        size: stat.size,
        mtime_ms: Math.round(stat.mtimeMs),
        hash: null,
        hash_omitted_reason: 'disabled',
        external: true,
      };
    }
    if (stat.size > MAX_FILE) {
      return {
        path: filename,
        exists: true,
        kind: 'file',
        size: stat.size,
        mtime_ms: Math.round(stat.mtimeMs),
        hash: null,
        hash_omitted_reason: 'exceeds_max_file_bytes',
        external: true,
      };
    }
    const bytes = await fs.readFile(filename);
    return {
      path: filename,
      exists: true,
      kind: 'file',
      size: bytes.length,
      mtime_ms: Math.round(stat.mtimeMs),
      hash: hash(bytes),
      external: true,
    };
  }
  async read(input: string, maxBytes = MAX_FILE) {
    const pathOptions = this.readPathOptions();
    const display = relativePath(input, false, pathOptions);
    const bytes = await this.readBytes(input, maxBytes, {
      allowInWorkspaceSymlink: true,
      pathOptions,
    });
    const decoded = decodeTextBytes(bytes);
    return {
      path: display,
      content: decoded.content,
      hash: hash(bytes),
      bytes: bytes.length,
      encoding: decoded.encoding,
      bom: decoded.bom,
      line_endings: decoded.content.includes('\r\n') ? 'crlf' : 'lf',
      truncated: false,
    };
  }
  async readConditional(input: string, ifNoneMatch: string, maxBytes = MAX_FILE) {
    const pathOptions = this.readPathOptions();
    const display = relativePath(input, false, pathOptions);
    const bytes = await this.readBytes(input, maxBytes, {
      allowInWorkspaceSymlink: true,
      pathOptions,
    });
    const version = hash(bytes);
    if (version === ifNoneMatch) {
      return {
        path: display,
        status: 'not_modified' as const,
        not_modified: true as const,
        hash: version,
        bytes: bytes.length,
      };
    }
    const decoded = decodeTextBytes(bytes);
    return {
      path: display,
      content: decoded.content,
      hash: version,
      bytes: bytes.length,
      encoding: decoded.encoding,
      bom: decoded.bom,
      line_endings: decoded.content.includes('\r\n') ? 'crlf' : 'lf',
      truncated: false,
    };
  }
  async readRange(input: string, options: FileReadRange = {}) {
    const startLine = options.start_line ?? 1;
    const maxChars = options.max_chars ?? 16384;
    if (
      !Number.isSafeInteger(startLine) ||
      startLine < 1 ||
      !Number.isSafeInteger(maxChars) ||
      maxChars < 1 ||
      maxChars > 65536 ||
      (options.end_line !== undefined &&
        (!Number.isSafeInteger(options.end_line) || options.end_line < startLine)) ||
      (options.start_offset !== undefined &&
        (!Number.isSafeInteger(options.start_offset) || options.start_offset < 0)) ||
      (options.expected_hash !== undefined && !/^sha256:[a-f0-9]{64}$/.test(options.expected_hash))
    )
      fail('INVALID_REQUEST', 'Invalid text range or version hash.');
    if (options.start_offset !== undefined && options.expected_hash === undefined)
      fail('INVALID_REQUEST', 'Range continuation requires the original file hash.');

    const pathOptions = this.readPathOptions();
    const display = relativePath(input, false, pathOptions);
    const verified = await this.resolveVerified(input, false, false, {
      allowInWorkspaceSymlink: true,
      pathOptions,
    });
    const stat = verified.stat ?? (await fs.lstat(verified.path));
    if (!stat.isFile()) fail('OUTPUT_LIMIT', 'Read requires a regular file.');
    if (stat.size > MAX_FILE) {
      return readLargeFileRange(display, verified.path, stat.size, options);
    }

    const bytes = await this.readBytesFromVerified(input, verified, MAX_FILE, {
      allowInWorkspaceSymlink: true,
      pathOptions,
    });
    return this.formatReadRange(display, bytes, options);
  }
  async readRangeConditional(input: string, options: FileReadRange, ifNoneMatch: string) {
    const startLine = options.start_line ?? 1;
    const maxChars = options.max_chars ?? 16384;
    if (
      !Number.isSafeInteger(startLine) ||
      startLine < 1 ||
      !Number.isSafeInteger(maxChars) ||
      maxChars < 1 ||
      maxChars > 65536 ||
      (options.end_line !== undefined &&
        (!Number.isSafeInteger(options.end_line) || options.end_line < startLine)) ||
      (options.start_offset !== undefined &&
        (!Number.isSafeInteger(options.start_offset) || options.start_offset < 0)) ||
      (options.expected_hash !== undefined && !/^sha256:[a-f0-9]{64}$/.test(options.expected_hash))
    )
      fail('INVALID_REQUEST', 'Invalid text range or version hash.');
    if (options.start_offset !== undefined && options.expected_hash === undefined)
      fail('INVALID_REQUEST', 'Range continuation requires the original file hash.');

    const pathOptions = this.readPathOptions();
    const display = relativePath(input, false, pathOptions);
    const verified = await this.resolveVerified(input, false, false, {
      allowInWorkspaceSymlink: true,
      pathOptions,
    });
    const stat = verified.stat ?? (await fs.lstat(verified.path));
    if (!stat.isFile()) fail('OUTPUT_LIMIT', 'Read requires a regular file.');
    if (stat.size > MAX_FILE) {
      return readLargeFileRange(display, verified.path, stat.size, options);
    }

    const bytes = await this.readBytesFromVerified(input, verified, MAX_FILE, {
      allowInWorkspaceSymlink: true,
      pathOptions,
    });
    const version = hash(bytes);
    if (version === ifNoneMatch) {
      return {
        path: display,
        status: 'not_modified' as const,
        not_modified: true as const,
        hash: version,
        bytes: bytes.length,
      };
    }
    return this.formatReadRange(display, bytes, options, version);
  }
  private formatReadRange(
    displayPath: string,
    bytes: Buffer,
    options: FileReadRange,
    precomputedHash?: string,
  ) {
    const startLine = options.start_line ?? 1;
    const maxChars = options.max_chars ?? 16384;
    const version = precomputedHash ?? hash(bytes);
    if (options.expected_hash !== undefined && options.expected_hash !== version)
      fail('VERSION_CONFLICT', 'File changed since the supplied range version.');
    const decoded = decodeTextBytes(bytes);
    const content = decoded.content;
    const starts = [0];
    for (let index = 0; index < content.length; index++)
      if (content[index] === '\n') starts.push(index + 1);
    if (startLine > starts.length)
      fail('INVALID_REQUEST', 'The requested start line is outside this file.');
    const endLine = Math.min(options.end_line ?? starts.length, starts.length);
    const rangeStart = starts[startLine - 1];
    const rangeEnd = starts[endLine] ?? content.length;
    const start = options.start_offset ?? rangeStart;
    if (start < rangeStart || start > rangeEnd)
      fail('INVALID_REQUEST', 'The continuation offset is outside the requested line range.');
    const end = Math.min(start + maxChars, rangeEnd);
    const truncated = end < rangeEnd;
    const lineAt = (offset: number) => {
      let low = 0;
      let high = starts.length;
      while (low + 1 < high) {
        const middle = Math.floor((low + high) / 2);
        if (starts[middle] <= offset) low = middle;
        else high = middle;
      }
      return low + 1;
    };
    const actualStartLine = lineAt(start);
    const rawSlice = content.slice(start, end);
    const outputContent = options.line_numbers
      ? prefixLineNumbers(rawSlice, actualStartLine)
      : rawSlice;
    return {
      path: displayPath,
      content: outputContent,
      hash: version,
      bytes: bytes.length,
      encoding: decoded.encoding,
      bom: decoded.bom,
      line_endings: content.includes('\r\n') ? 'crlf' : 'lf',
      total_lines: starts.length,
      total_chars: content.length,
      range: {
        start_line: actualStartLine,
        end_line: lineAt(end > start ? end - 1 : end),
        start_offset: start,
        end_offset: end,
        requested_start_line: startLine,
        requested_end_line: endLine,
        offset_unit: 'utf16_code_units' as const,
      },
      truncated,
      next_offset: truncated ? end : null,
      next_line: truncated ? lineAt(end) : null,
    };
  }

  /** Authorized full_access absolute read with mandatory sensitive-path & state_dir shielding. */
  private async resolveExternal(input: string, options: ExternalAccessOptions = {}) {
    if (!path.isAbsolute(input))
      fail('INVALID_REQUEST', 'External access requires an absolute path.');
    if (/[\x00-\x1f]/.test(input))
      fail('SCOPE_DENIED', 'Invalid characters in path.');
    const realTarget = await fs.realpath(input).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT')
        fail('NOT_FOUND', 'Requested path does not exist on the execution node: ' + input);
      throw error;
    });
    if (isSensitiveExternalPath(realTarget, options.protectedDirs))
      fail('SCOPE_DENIED', 'Sensitive paths and Crossnode state directories are excluded.');
    return realTarget;
  }
  /** Authorized external read-only file resolution rejecting symlinks, special files, sensitive paths, and state_dir. */
  async resolveExternalReadFile(input: string, options: ExternalAccessOptions = {}): Promise<string> {
    if (!path.isAbsolute(input))
      fail('INVALID_REQUEST', 'External access requires an absolute path.');
    if (/[\x00-\x1f]/.test(input))
      fail('SCOPE_DENIED', 'Invalid characters in path.');
    if (isSensitiveExternalPath(input, options.protectedDirs))
      fail('SCOPE_DENIED', 'Sensitive paths and Crossnode state directories are excluded.');
    const stat = await fs.lstat(input).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT')
        fail('NOT_FOUND', 'Requested path does not exist on the execution node: ' + input);
      throw error;
    });
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1)
      fail('PATH_UNSUPPORTED', 'Linked or special files are not supported.');
    const realTarget = await fs.realpath(input);
    if (isSensitiveExternalPath(realTarget, options.protectedDirs))
      fail('SCOPE_DENIED', 'Sensitive paths and Crossnode state directories are excluded.');
    return realTarget;
  }
  async readExternal(input: string, options: ExternalAccessOptions = {}, maxBytes = MAX_FILE) {
    const filename = await this.resolveExternal(input, options);
    const stat = await fs.stat(filename);
    if (!stat.isFile() || stat.size > maxBytes)
      fail('OUTPUT_LIMIT', `Read requires a regular file of at most ${maxBytes / (1024 * 1024)} MiB.`);
    const bytes = await fs.readFile(filename);
    const decoded = decodeTextBytes(bytes);
    return {
      path: filename,
      content: decoded.content,
      hash: hash(bytes),
      bytes: bytes.length,
      encoding: decoded.encoding,
      bom: decoded.bom,
      line_endings: decoded.content.includes('\r\n') ? 'crlf' : 'lf',
      truncated: false,
      external: true,
    };
  }
  async readExternalConditional(
    input: string,
    ifNoneMatch: string,
    options: ExternalAccessOptions = {},
    maxBytes = MAX_FILE,
  ) {
    const filename = await this.resolveExternal(input, options);
    const stat = await fs.stat(filename);
    if (!stat.isFile() || stat.size > maxBytes)
      fail('OUTPUT_LIMIT', `Read requires a regular file of at most ${maxBytes / (1024 * 1024)} MiB.`);
    const bytes = await fs.readFile(filename);
    const version = hash(bytes);
    if (version === ifNoneMatch) {
      return {
        path: filename,
        status: 'not_modified' as const,
        not_modified: true as const,
        hash: version,
        bytes: bytes.length,
        external: true as const,
      };
    }
    const decoded = decodeTextBytes(bytes);
    return {
      path: filename,
      content: decoded.content,
      hash: version,
      bytes: bytes.length,
      encoding: decoded.encoding,
      bom: decoded.bom,
      line_endings: decoded.content.includes('\r\n') ? 'crlf' : 'lf',
      truncated: false,
      external: true,
    };
  }
  async readRangeExternal(
    input: string,
    range: FileReadRange = {},
    options: ExternalAccessOptions = {},
  ) {
    const startLine = range.start_line ?? 1;
    const maxChars = range.max_chars ?? 16384;
    if (
      !Number.isSafeInteger(startLine) ||
      startLine < 1 ||
      !Number.isSafeInteger(maxChars) ||
      maxChars < 1 ||
      maxChars > 65536 ||
      (range.end_line !== undefined &&
        (!Number.isSafeInteger(range.end_line) || range.end_line < startLine)) ||
      (range.start_offset !== undefined &&
        (!Number.isSafeInteger(range.start_offset) || range.start_offset < 0)) ||
      (range.expected_hash !== undefined && !/^sha256:[a-f0-9]{64}$/.test(range.expected_hash))
    )
      fail('INVALID_REQUEST', 'Invalid text range or version hash.');
    if (range.start_offset !== undefined && range.expected_hash === undefined)
      fail('INVALID_REQUEST', 'Range continuation requires the original file hash.');
    const filename = await this.resolveExternal(input, options);
    const stat = await fs.stat(filename);
    if (!stat.isFile()) fail('OUTPUT_LIMIT', 'Read requires a regular file.');
    if (stat.size > MAX_FILE) {
      return { ...(await readLargeFileRange(filename, filename, stat.size, range)), external: true };
    }
    const bytes = await fs.readFile(filename);
    return { ...this.formatReadRange(filename, bytes, range), external: true };
  }
  async readRangeExternalConditional(
    input: string,
    range: FileReadRange,
    ifNoneMatch: string,
    options: ExternalAccessOptions = {},
  ) {
    const startLine = range.start_line ?? 1;
    const maxChars = range.max_chars ?? 16384;
    if (
      !Number.isSafeInteger(startLine) ||
      startLine < 1 ||
      !Number.isSafeInteger(maxChars) ||
      maxChars < 1 ||
      maxChars > 65536 ||
      (range.end_line !== undefined &&
        (!Number.isSafeInteger(range.end_line) || range.end_line < startLine)) ||
      (range.start_offset !== undefined &&
        (!Number.isSafeInteger(range.start_offset) || range.start_offset < 0)) ||
      (range.expected_hash !== undefined && !/^sha256:[a-f0-9]{64}$/.test(range.expected_hash))
    )
      fail('INVALID_REQUEST', 'Invalid text range or version hash.');
    if (range.start_offset !== undefined && range.expected_hash === undefined)
      fail('INVALID_REQUEST', 'Range continuation requires the original file hash.');
    const filename = await this.resolveExternal(input, options);
    const stat = await fs.stat(filename);
    if (!stat.isFile()) fail('OUTPUT_LIMIT', 'Read requires a regular file.');
    if (stat.size > MAX_FILE) {
      return { ...(await readLargeFileRange(filename, filename, stat.size, range)), external: true };
    }
    const bytes = await fs.readFile(filename);
    const version = hash(bytes);
    if (version === ifNoneMatch) {
      return {
        path: filename,
        status: 'not_modified' as const,
        not_modified: true as const,
        hash: version,
        bytes: bytes.length,
        external: true as const,
      };
    }
    return { ...this.formatReadRange(filename, bytes, range, version), external: true };
  }

  private async loadIgnoreLayer(dirAbs: string, relPrefix: string, budget: { bytes: number }) {
    const layers: IgnoreLayer[] = [];
    for (const name of ['.gitignore', '.crossnodeignore']) {
      const target = path.join(dirAbs, name);
      try {
        const stat = await fs.lstat(target);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 131072) continue;
        const contents = await fs.readFile(target);
        budget.bytes += contents.length;
        if (budget.bytes > 131072) fail('OUTPUT_LIMIT', 'Discovery ignore rules exceed 128 KiB.');
        layers.push({
          prefix: relPrefix,
          matcher: ignore({ ignorecase: process.platform === 'win32' }).add(text(contents)),
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          if ((error as { code?: string }).code === 'PATH_UNSUPPORTED') continue;
          throw error;
        }
      }
    }
    return layers;
  }

  private async discoveryRules(input: string, includeIgnored = false) {
    const layers: IgnoreLayer[] = [];
    const budget = { bytes: 0 };
    const ignores = makeIgnoreMatcher(layers);
    if (includeIgnored) return { layers, ignores, excluded_parent: false, budget };
    const parts = input ? relativePath(input).split('/') : [];
    for (let level = 0; level <= parts.length; level++) {
      const prefix = parts.slice(0, level).join('/');
      if (
        prefix &&
        (parts.slice(0, level).some((name) => ignored.has(name)) || ignores(prefix, true))
      )
        return { layers, ignores, excluded_parent: true, budget };
      const dirAbs = prefix ? path.join(this.root, ...parts.slice(0, level)) : this.root;
      layers.push(...(await this.loadIgnoreLayer(dirAbs, prefix, budget)));
    }
    return { layers, ignores, excluded_parent: false, budget };
  }

  async list(input: string, offset: number, limit: number, options: ListOptions = {}) {
    const scope = input ? relativePath(input, true) : '';
    const directory = await this.resolve(scope, false, true);
    if (!(await fs.stat(directory)).isDirectory())
      fail('PATH_UNSUPPORTED', 'Listing requires a directory.');
    const includeIgnored = options.include_ignored === true;
    const rules = await this.discoveryRules(scope, includeIgnored);
    if (rules.excluded_parent) return { entries: [], next_offset: null, ignored: true };

    if (options.pattern) {
      const matcher = compileGlob(options.pattern);
      const found: Array<{ path: string; kind: 'file' | 'directory' }> = [];
      let visited = 0;
      let truncated = false;
      const walk = async (dirAbs: string, relDir: string, layers: IgnoreLayer[], depth: number) => {
        if (depth > 20 || visited >= MAX_SEARCH_FILES) {
          truncated = true;
          return;
        }
        const localLayers = includeIgnored
          ? layers
          : relDir === scope
            ? layers
            : [...layers, ...(await this.loadIgnoreLayer(dirAbs, relDir, rules.budget))];
        const isIgnored = includeIgnored ? () => false : makeIgnoreMatcher(localLayers);
        let dirents;
        try {
          dirents = await fs.readdir(dirAbs, { withFileTypes: true });
        } catch {
          return;
        }
        dirents.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of dirents) {
          if (visited >= MAX_SEARCH_FILES) {
            truncated = true;
            return;
          }
          if (
            entry.isSymbolicLink() ||
            entry.name.startsWith('.crossnode-write-') ||
            (!includeIgnored && ignored.has(entry.name))
          )
            continue;
          const isDir = entry.isDirectory();
          const isFile = entry.isFile();
          if (!isDir && !isFile) continue;
          if (isSensitiveSegment(entry.name, !isDir)) continue;
          const rel = relDir ? relDir + '/' + entry.name : entry.name;
          if (!includeIgnored && isIgnored(rel, isDir)) continue;
          visited++;
          if (matcher.match(rel)) {
            found.push({ path: rel, kind: isDir ? 'directory' : 'file' });
          }
          if (isDir) {
            await walk(path.join(dirAbs, entry.name), rel, localLayers, depth + 1);
          }
        }
      };
      await walk(directory, scope, rules.layers, 0);
      found.sort((a, b) => a.path.localeCompare(b.path));
      return {
        entries: found.slice(offset, offset + limit),
        next_offset: offset + limit < found.length ? offset + limit : null,
        ...(truncated ? { truncated: true } : {}),
      };
    }

    const entries = await fs.readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const candidates: Array<{ entry: (typeof entries)[number]; relative: string; isDir: boolean }> = [];
    for (const entry of entries) {
      if (
        entry.isSymbolicLink() ||
        (!includeIgnored && ignored.has(entry.name)) ||
        entry.name.startsWith('.crossnode-write-')
      )
        continue;
      const isDir = entry.isDirectory();
      const isFile = entry.isFile();
      if (!isDir && !isFile) continue;
      if (isSensitiveSegment(entry.name, !isDir)) continue;
      const relative = scope ? scope + '/' + entry.name : entry.name;
      if (!includeIgnored && rules.ignores(relative, isDir)) continue;
      candidates.push({ entry, relative, isDir });
    }
    const accepted: Array<{ path: string; kind: 'file' | 'directory' }> = [];
    const needed = offset + limit + 1;
    const LIST_STAT_CONCURRENCY = 16;
    for (let i = 0; i < candidates.length && accepted.length < needed; i += LIST_STAT_CONCURRENCY) {
      const batch = candidates.slice(i, i + LIST_STAT_CONCURRENCY);
      const checked = await Promise.all(
        batch.map(async (item) => {
          if (item.isDir) return { path: item.relative, kind: 'directory' as const };
          try {
            const st = await fs.lstat(path.join(directory, item.entry.name));
            if (st.nlink !== 1) return null;
            return { path: item.relative, kind: 'file' as const };
          } catch {
            return null;
          }
        }),
      );
      for (const item of checked) {
        if (item) {
          accepted.push(item);
          if (accepted.length >= needed) break;
        }
      }
    }
    return {
      entries: accepted.slice(offset, offset + limit),
      next_offset: offset + limit < accepted.length ? offset + limit : null,
    };
  }

  async listExternal(
    input: string,
    offset: number,
    limit: number,
    options: ListOptions & ExternalAccessOptions = {},
  ) {
    const dirAbs = await this.resolveExternal(input, options);
    if (!(await fs.stat(dirAbs)).isDirectory())
      fail('PATH_UNSUPPORTED', 'Listing requires a directory.');
    const includeIgnored = options.include_ignored === true;
    const matcher = options.pattern ? compileGlob(options.pattern) : null;
    const entries: Array<{ path: string; kind: 'file' | 'directory' }> = [];
    let visited = 0;
    let truncated = false;
    const walk = async (currentAbs: string, relPrefix: string, depth: number) => {
      if (depth > 20 || visited >= MAX_SEARCH_FILES) {
        truncated = true;
        return;
      }
      let dirents;
      try {
        dirents = await fs.readdir(currentAbs, { withFileTypes: true });
      } catch {
        return;
      }
      dirents.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of dirents) {
        if (visited >= MAX_SEARCH_FILES) {
          truncated = true;
          return;
        }
        if (
          entry.isSymbolicLink() ||
          entry.name.startsWith('.crossnode-write-') ||
          (!includeIgnored && ignored.has(entry.name))
        )
          continue;
        const isDir = entry.isDirectory();
        const isFile = entry.isFile();
        if (!isDir && !isFile) continue;
        const full = path.join(currentAbs, entry.name);
        if (isSensitiveExternalPath(full, options.protectedDirs)) continue;
        const rel = relPrefix ? relPrefix + '/' + entry.name : entry.name;
        visited++;
        if (!matcher || matcher.match(rel)) {
          entries.push({ path: full, kind: isDir ? 'directory' : 'file' });
        }
        if (matcher && isDir) {
          await walk(full, rel, depth + 1);
        }
      }
    };
    await walk(dirAbs, '', 0);
    return {
      entries: entries.slice(offset, offset + limit),
      next_offset: offset + limit < entries.length ? offset + limit : null,
      ...(truncated ? { truncated: true } : {}),
      external: true,
    };
  }

  private buildSearchMatcher(query: string, caseSensitive: boolean, isRegex: boolean) {
    if (isRegex) {
      let re: RegExp;
      try {
        re = new RegExp(query, caseSensitive ? '' : 'i');
      } catch (error) {
        fail(
          'INVALID_REQUEST',
          'Invalid search regular expression: ' +
            (error instanceof Error ? error.message : String(error)),
        );
      }
      return (line: string) => re.test(line);
    }
    const needle = caseSensitive ? query : query.toLowerCase();
    return (line: string) => (caseSensitive ? line : line.toLowerCase()).includes(needle);
  }

  private async runSearch(
    baseAbs: string,
    baseDisplay: string,
    isSingleFile: boolean,
    isExternal: boolean,
    query: string,
    limit: number,
    options: SearchOptions & ExternalAccessOptions,
  ) {
    const caseSensitive = options.case_sensitive !== false;
    const isRegex = options.regex === true;
    const contextLines = Math.max(0, Math.min(5, options.context_lines ?? 0));
    const includeIgnored = options.include_ignored === true;
    const globMatcher = options.glob ? compileGlob(options.glob) : null;
    const matchLine = this.buildSearchMatcher(query, caseSensitive, isRegex);
    const querySignature = hash(
      canonical({
        base: baseDisplay,
        single: isSingleFile,
        external: isExternal,
        query,
        caseSensitive,
        isRegex,
        glob: options.glob ?? null,
        includeIgnored,
      }),
    );
    let cursorRel: string | null = null;
    let cursorParts: string[] = [];
    let cursorLine = 0;
    if (options.cursor !== undefined) {
      let decoded: unknown;
      try {
        decoded = JSON.parse(Buffer.from(options.cursor, 'base64url').toString('utf8'));
      } catch {
        fail('INVALID_REQUEST', 'Invalid search cursor. Start a new search without cursor.');
      }
      const c = decoded as { v?: unknown; q?: unknown; r?: unknown; l?: unknown } | null;
      if (
        !c ||
        typeof c !== 'object' ||
        c.v !== 1 ||
        c.q !== querySignature ||
        typeof c.r !== 'string' ||
        typeof c.l !== 'number' ||
        !Number.isSafeInteger(c.l) ||
        c.l < 0
      ) {
        fail(
          'INVALID_REQUEST',
          'Search cursor does not match this query or scope. Start a new search without cursor.',
        );
      }
      cursorRel = c.r;
      cursorParts = cursorRel ? cursorRel.split('/') : [];
      cursorLine = c.l;
    }
    const encodeCursor = (rel: string, line: number) =>
      Buffer.from(JSON.stringify({ v: 1, q: querySignature, r: rel, l: line }), 'utf8').toString(
        'base64url',
      );

    type MatchEntry = {
      path: string;
      line: number;
      text: string;
      before?: string[];
      after?: string[];
    };
    type OrderedMatch = { entry: MatchEntry; rel: string };
    const matches: OrderedMatch[] = [];
    let scanned = 0;
    let totalBytes = 0;
    let truncated = false;
    let lastCompletedRel: string | null = null;

    const scanFileAbs = async (
      absPath: string,
      displayPath: string,
      minLine = 0,
    ): Promise<MatchEntry[]> => {
      if (!isSingleFile && binarySearchExtension.test(absPath)) return [];
      let stat;
      try {
        stat = await fs.lstat(absPath);
      } catch {
        return [];
      }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_FILE) return [];
      if (!isExternal && stat.nlink !== 1) return [];
      if (totalBytes + stat.size > MAX_SEARCH_BYTES) {
        truncated = true;
        return [];
      }
      let bytes: Buffer;
      try {
        bytes = await fs.readFile(absPath);
      } catch {
        return [];
      }
      if (bytes.subarray(0, Math.min(8192, bytes.length)).includes(0)) return [];
      let content: string;
      try {
        content = decodeTextBytes(bytes).content;
      } catch {
        return [];
      }
      scanned++;
      totalBytes += bytes.length;
      const fileMatches: MatchEntry[] = [];
      const lines = content.split(/\r?\n/);
      for (let i = minLine; i < lines.length; i++) {
        const value = lines[i];
        if (!matchLine(value)) continue;
        if (fileMatches.length >= limit) {
          truncated = true;
          break;
        }
        const entry: MatchEntry = {
          path: displayPath,
          line: i + 1,
          text: value.slice(0, 500),
        };
        if (contextLines > 0) {
          const beforeStart = Math.max(0, i - contextLines);
          const afterEnd = Math.min(lines.length, i + 1 + contextLines);
          entry.before = lines.slice(beforeStart, i).map((l) => l.slice(0, 500));
          entry.after = lines.slice(i + 1, afterEnd).map((l) => l.slice(0, 500));
        }
        fileMatches.push(entry);
      }
      return fileMatches;
    };

    if (isSingleFile) {
      const singleMatches = await scanFileAbs(baseAbs, baseDisplay, cursorLine);
      const limitedSingle = singleMatches.slice(0, limit);
      const singleTruncated = truncated || singleMatches.length > limit;
      const lastSingle = limitedSingle.at(-1);
      return {
        matches: limitedSingle,
        files_scanned: scanned,
        truncated: singleTruncated,
        next_cursor: singleTruncated && lastSingle ? encodeCursor('', lastSingle.line) : null,
        ...(isExternal ? { external: true } : {}),
      };
    }

    const rules = isExternal
      ? { layers: [] as IgnoreLayer[], excluded_parent: false, budget: { bytes: 0 } }
      : await this.discoveryRules(baseDisplay, includeIgnored);
    if (!rules.excluded_parent) {
      const SEARCH_QUEUE_LIMIT = 128;
      type SearchCandidate = {
        seq: number;
        abs: string;
        display: string;
        rel: string;
        minLine: number;
      };
      const queue: SearchCandidate[] = [];
      let queueHead = 0;
      let enqueued = 0;
      let producerDone = false;
      let stopped = false;
      let nextSeq = 0;
      const completed = new Map<number, { rel: string; entries: MatchEntry[] }>();
      const spaceWaiters: Array<() => void> = [];
      const itemWaiters: Array<() => void> = [];
      const wakeAll = (waiters: Array<() => void>) => {
        while (waiters.length) waiters.shift()!();
      };
      const wakeOne = (waiters: Array<() => void>) => {
        waiters.shift()?.();
      };
      const stopSearch = () => {
        if (stopped) return;
        stopped = true;
        wakeAll(spaceWaiters);
        wakeAll(itemWaiters);
      };
      const drainOrdered = () => {
        while (completed.has(nextSeq)) {
          const item = completed.get(nextSeq)!;
          completed.delete(nextSeq);
          nextSeq++;
          lastCompletedRel = item.rel;
          for (const entry of item.entries) {
            if (matches.length >= limit) {
              truncated = true;
              stopSearch();
              return;
            }
            matches.push({ entry, rel: item.rel });
          }
        }
        if (
          matches.length >= limit &&
          (!producerDone || queueHead < queue.length || completed.size > 0)
        ) {
          truncated = true;
          stopSearch();
        }
      };
      const enqueue = async (abs: string, display: string, rel: string, minLine: number) => {
        while (queue.length - queueHead >= SEARCH_QUEUE_LIMIT && !stopped) {
          await new Promise<void>((resolve) => spaceWaiters.push(resolve));
        }
        if (stopped) return;
        queue.push({ seq: enqueued++, abs, display, rel, minLine });
        wakeOne(itemWaiters);
      };
      const dequeue = async (): Promise<SearchCandidate | null> => {
        while (queueHead >= queue.length) {
          if (stopped || producerDone) return null;
          await new Promise<void>((resolve) => itemWaiters.push(resolve));
        }
        if (stopped) return null;
        const item = queue[queueHead++];
        if (queueHead >= 64) {
          queue.splice(0, queueHead);
          queueHead = 0;
        }
        wakeOne(spaceWaiters);
        return item;
      };
      const walk = async (dirAbs: string, relDir: string, layers: IgnoreLayer[], depth: number) => {
        if (stopped) return;
        if (depth > 20 || enqueued >= MAX_SEARCH_FILES) {
          truncated = true;
          return;
        }
        if (cursorRel !== null && dirBeforeCursor(relDir, cursorParts)) return;
        const localLayers =
          isExternal || includeIgnored
            ? layers
            : relDir === baseDisplay
              ? layers
              : [...layers, ...(await this.loadIgnoreLayer(dirAbs, relDir, rules.budget))];
        if (stopped) return;
        const isIgnored = isExternal || includeIgnored ? () => false : makeIgnoreMatcher(localLayers);
        let dirents;
        try {
          dirents = await fs.readdir(dirAbs, { withFileTypes: true });
        } catch {
          return;
        }
        dirents.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of dirents) {
          if (stopped) return;
          if (enqueued >= MAX_SEARCH_FILES) {
            truncated = true;
            return;
          }
          if (
            entry.isSymbolicLink() ||
            entry.name.startsWith('.crossnode-write-') ||
            (!includeIgnored && ignored.has(entry.name))
          )
            continue;
          const isDir = entry.isDirectory();
          const isFile = entry.isFile();
          if (!isDir && !isFile) continue;
          const full = path.join(dirAbs, entry.name);
          if (isExternal) {
            if (isSensitiveExternalPath(full, options.protectedDirs)) continue;
          } else {
            if (isSensitiveSegment(entry.name, !isDir)) continue;
          }
          const rel = relDir ? relDir + '/' + entry.name : entry.name;
          if (!isExternal && !includeIgnored && isIgnored(rel, isDir)) continue;
          if (isDir) {
            if (cursorRel !== null && dirBeforeCursor(rel, cursorParts)) continue;
            await walk(full, rel, localLayers, depth + 1);
          } else {
            if (binarySearchExtension.test(entry.name)) continue;
            if (globMatcher && !globMatcher.match(rel)) continue;
            let minLine = 0;
            if (cursorRel !== null) {
              const cmp = comparePathSegments(rel, cursorRel);
              if (cmp < 0) continue;
              if (cmp === 0) minLine = cursorLine;
            }
            await enqueue(full, isExternal ? full : rel, rel, minLine);
          }
        }
      };
      const producer = (async () => {
        try {
          await walk(baseAbs, isExternal ? '' : baseDisplay, rules.layers, 0);
        } finally {
          producerDone = true;
          wakeAll(itemWaiters);
          drainOrdered();
        }
      })();
      const worker = async () => {
        for (;;) {
          if (stopped || totalBytes >= MAX_SEARCH_BYTES) {
            if (totalBytes >= MAX_SEARCH_BYTES) {
              truncated = true;
              stopSearch();
            }
            return;
          }
          const target = await dequeue();
          if (!target) return;
          let fileMatches: MatchEntry[] = [];
          try {
            fileMatches = await scanFileAbs(target.abs, target.display, target.minLine);
          } finally {
            completed.set(target.seq, { rel: target.rel, entries: fileMatches });
            drainOrdered();
          }
          if (totalBytes >= MAX_SEARCH_BYTES) {
            truncated = true;
            stopSearch();
            return;
          }
        }
      };
      await Promise.all([
        producer,
        ...Array.from({ length: SEARCH_CONCURRENCY }, () => worker()),
      ]);
      drainOrdered();
      if (queueHead < queue.length || completed.size > 0) truncated = true;
    }

    matches.sort((a, b) => comparePathSegments(a.rel, b.rel) || a.entry.line - b.entry.line);
    const limited = matches.slice(0, limit);
    const isTruncated = truncated || matches.length > limit;
    const last = limited.at(-1);
    const nextCursor = isTruncated
      ? last
        ? encodeCursor(last.rel, last.entry.line)
        : lastCompletedRel !== null
          ? encodeCursor(lastCompletedRel, Number.MAX_SAFE_INTEGER)
          : null
      : null;
    return {
      matches: limited.map((item) => item.entry),
      files_scanned: scanned,
      truncated: isTruncated,
      next_cursor: nextCursor,
      ...(isExternal ? { external: true } : {}),
    };
  }

  async search(query: string, limit: number, options: SearchOptions = {}) {
    const scope = options.path ? relativePath(options.path, true) : '';
    const baseAbs = await this.resolve(scope, false, true);
    const stat = await fs.stat(baseAbs);
    if (!stat.isFile() && !stat.isDirectory())
      fail('PATH_UNSUPPORTED', 'Search path must be a file or directory.');
    return this.runSearch(baseAbs, scope, stat.isFile(), false, query, limit, options);
  }

  async searchExternal(
    input: string,
    query: string,
    limit: number,
    options: SearchOptions & ExternalAccessOptions = {},
  ) {
    const baseAbs = await this.resolveExternal(input, options);
    const stat = await fs.stat(baseAbs);
    if (!stat.isFile() && !stat.isDirectory())
      fail('PATH_UNSUPPORTED', 'Search path must be a file or directory.');
    return this.runSearch(baseAbs, baseAbs, stat.isFile(), true, query, limit, options);
  }

  async prepare(
    changes: Array<FileChange | FileDelete>,
    preloadedBefore?: ReadonlyMap<string, Buffer>,
    options: MutationAccessOptions = {},
  ): Promise<PreparedChange[]> {
    const paths = new Set<string>();
    let total = 0;
    const validated: Array<{
      target: { external: boolean; path: string };
      change: FileChange | FileDelete;
      after: Buffer | null;
    }> = [];
    for (const change of changes) {
      const target = this.classifyMutationPath(change.path, options);
      const key = process.platform === 'win32' ? target.path.toLowerCase() : target.path;
      if (paths.has(key)) fail('INVALID_REQUEST', 'Duplicate file in change set.');
      paths.add(key);

      if ('delete' in change) {
        if (change.delete !== true) fail('INVALID_REQUEST', 'File deletion requires delete: true.');
        validated.push({ target, change, after: null });
        continue;
      }

      const after = Buffer.from(change.content, 'utf8');
      total += after.length;
      if (after.length > MAX_FILE || total > 4 * 1024 * 1024)
        fail('OUTPUT_LIMIT', 'Change set exceeds the byte limit.');
      text(after);
      validated.push({ target, change, after });
    }

    // Preflight reads run in bounded parallel while preserving deterministic input-order errors.
    const outcomes = await mapBounded(
      validated,
      8,
      async (item): Promise<{ ok: true; value: PreparedChange } | { ok: false; error: unknown }> => {
        try {
          const { target, change, after } = item;
          if ('delete' in change) {
            const canonicalPath = target.external
              ? await this.resolveExternalForMutation(target.path, false, options)
              : target.path;
            const preloaded =
              preloadedBefore?.get(target.path) ?? preloadedBefore?.get(canonicalPath);
            let before: Buffer;
            if (preloaded !== undefined) {
              before = preloaded;
            } else if (target.external) {
              before = await this.readExternalBytesForMutation(canonicalPath, options);
            } else {
              const mutPathOptions = this.mutationPathOptions();
              await this.resolve(target.path, false, false, { pathOptions: mutPathOptions });
              before = await this.readBytes(target.path, MAX_FILE, { pathOptions: mutPathOptions });
            }
            if (hash(before) !== change.expected_hash)
              fail('VERSION_CONFLICT', 'File changed since the supplied delete version.');
            let diff = '';
            try {
              diff = loadDiff().createTwoFilesPatch(
                canonicalPath,
                canonicalPath,
                decodeTextBytes(before).content,
                '',
              );
            } catch {
              diff = '';
            }
            return {
              ok: true,
              value: {
                path: canonicalPath,
                before,
                after: null,
                expected: change.expected_hash,
                diff,
                ...(target.external ? { external: true as const } : {}),
              },
            };
          }

          const canonicalPath = target.external
            ? await this.resolveExternalForMutation(target.path, true, options)
            : target.path;
          let before: Buffer | null = null;
          const preloaded =
            preloadedBefore?.get(target.path) ?? preloadedBefore?.get(canonicalPath);
          if (preloaded !== undefined) {
            before = preloaded;
          } else if (target.external) {
            try {
              before = await this.readExternalBytesForMutation(canonicalPath, options);
            } catch (error) {
              if ((error as { code?: string }).code !== 'NOT_FOUND') throw error;
            }
          } else {
            const mutPathOptions = this.mutationPathOptions();
            await this.resolve(target.path, true, false, { pathOptions: mutPathOptions });
            try {
              before = await this.readBytes(target.path, MAX_FILE, { pathOptions: mutPathOptions });
            } catch (error) {
              if ((error as { code?: string }).code !== 'NOT_FOUND') throw error;
            }
          }
          if ((before === null ? null : hash(before)) !== change.expected_hash)
            fail('VERSION_CONFLICT', 'File changed or was created since the supplied version.');
          if (before !== null) text(before);
          return {
            ok: true,
            value: {
              path: canonicalPath,
              before,
              after: after!,
              expected: change.expected_hash,
              diff: loadDiff().createTwoFilesPatch(
                canonicalPath,
                canonicalPath,
                before === null ? '' : text(before),
                text(after!),
              ),
              ...(target.external ? { external: true as const } : {}),
            },
          };
        } catch (error) {
          return { ok: false, error };
        }
      },
    );
    const prepared: PreparedChange[] = [];
    const seenCanonical = new Set<string>();
    for (const outcome of outcomes) {
      if (!outcome.ok) throw outcome.error;
      const canonKey =
        process.platform === 'win32' ? outcome.value.path.toLowerCase() : outcome.value.path;
      if (seenCanonical.has(canonKey)) fail('INVALID_REQUEST', 'Duplicate file in change set.');
      seenCanonical.add(canonKey);
      prepared.push(outcome.value);
    }
    return prepared;
  }

  /** Resolve literal replacements (with CRLF normalization & replace_all) and deletes
   * before reusing the existing conditional write pipeline. */
  async prepareReplacements(
    changes: FileMutation[],
    options: MutationAccessOptions = {},
  ): Promise<PreparedChange[]> {
    if (!Array.isArray(changes) || changes.length < 1 || changes.length > MAX_BATCH_FILES)
      fail(
        'INVALID_REQUEST',
        `A change set must contain one to ${MAX_BATCH_FILES} files.`,
      );
    const paths = new Set<string>();
    const normalized: Array<{ target: { external: boolean; path: string }; change: FileMutation }> =
      [];
    for (const change of changes) {
      const target = this.classifyMutationPath(change.path, options);
      const key = process.platform === 'win32' ? target.path.toLowerCase() : target.path;
      if (paths.has(key)) fail('INVALID_REQUEST', 'Duplicate file in change set.');
      paths.add(key);
      normalized.push({ target, change });
    }

    // Read all replacement targets in bounded parallel once, then reuse verified bytes in prepare().
    const replacementTargets = normalized.filter(
      (entry): entry is { target: { external: boolean; path: string }; change: FileReplacements } =>
        !('delete' in entry.change) && 'replacements' in entry.change,
    );
    const preloadedResults = await mapBounded(
      replacementTargets,
      8,
      async (
        entry,
      ): Promise<
        { ok: true; path: string; bytes: Buffer } | { ok: false; path: string; error: unknown }
      > => {
        try {
          const { change, target } = entry;
          if (
            typeof change.expected_hash !== 'string' ||
            !/^sha256:[a-f0-9]{64}$/.test(change.expected_hash) ||
            !Array.isArray(change.replacements) ||
            change.replacements.length < 1 ||
            change.replacements.length > 50
          )
            fail('INVALID_REQUEST', 'Literal replacements require a file hash and one to fifty edits.');
          const bytes = target.external
            ? await this.readExternalBytesForMutation(target.path, options)
            : await this.readBytes(target.path, MAX_FILE, {
                pathOptions: this.mutationPathOptions(),
              });
          return { ok: true, path: target.path, bytes };
        } catch (error) {
          return { ok: false, path: entry.target.path, error };
        }
      },
    );
    const preloadedByPath = new Map<string, { ok: true; bytes: Buffer } | { ok: false; error: unknown }>();
    for (const result of preloadedResults) {
      preloadedByPath.set(
        result.path,
        result.ok ? { ok: true, bytes: result.bytes } : { ok: false, error: result.error },
      );
    }

    const complete: Array<FileChange | FileDelete> = [];
    const preloadedBefore = new Map<string, Buffer>();
    let requestBytes = 0;
    let resultBytes = 0;
    for (const { target, change } of normalized) {
      if ('delete' in change) {
        if (
          change.delete !== true ||
          typeof change.expected_hash !== 'string' ||
          !/^sha256:[a-f0-9]{64}$/.test(change.expected_hash)
        )
          fail('INVALID_REQUEST', 'File deletion requires delete: true and an exact expected_hash.');
        complete.push({ path: target.path, expected_hash: change.expected_hash, delete: true });
        continue;
      }

      if (!('replacements' in change)) {
        requestBytes += Buffer.byteLength(change.content, 'utf8');
        resultBytes += Buffer.byteLength(change.content, 'utf8');
        if (requestBytes > 4 * 1024 * 1024 || resultBytes > 4 * 1024 * 1024)
          fail('OUTPUT_LIMIT', 'Change set exceeds the byte limit.');
        complete.push({ ...change, path: target.path });
        continue;
      }
      const preloaded = preloadedByPath.get(target.path)!;
      if (!preloaded.ok) throw preloaded.error;
      const bytes = preloaded.bytes;
      if (hash(bytes) !== change.expected_hash)
        fail('VERSION_CONFLICT', 'File changed since the supplied replacement version.');
      preloadedBefore.set(target.path, bytes);
      let content = text(bytes);
      for (const replacement of change.replacements) {
        if (
          typeof replacement.old_text !== 'string' ||
          !replacement.old_text.length ||
          typeof replacement.new_text !== 'string'
        )
          fail(
            'INVALID_REQUEST',
            'A literal replacement needs non-empty old_text and string new_text.',
          );
        requestBytes +=
          Buffer.byteLength(replacement.old_text, 'utf8') +
          Buffer.byteLength(replacement.new_text, 'utf8');
        if (requestBytes > 4 * 1024 * 1024)
          fail('OUTPUT_LIMIT', 'Literal replacement input exceeds the byte limit.');
        content = applyLiteralReplacement(
          content,
          replacement.old_text,
          replacement.new_text,
          replacement.replace_all === true,
          target.path,
        );
        if (Buffer.byteLength(content, 'utf8') > MAX_FILE)
          fail('OUTPUT_LIMIT', 'Replacement file exceeds the byte limit.');
      }
      resultBytes += Buffer.byteLength(content, 'utf8');
      if (resultBytes > 4 * 1024 * 1024)
        fail('OUTPUT_LIMIT', 'Replacement change set exceeds the byte limit.');
      complete.push({ path: target.path, expected_hash: change.expected_hash, content });
    }
    return this.prepare(complete, preloadedBefore, options);
  }

  /** Create only missing ordinary parents, after the caller has authorized the mutation.
   * Preview/prepare never calls this method. Successful directories remain on restore;
   * failure cleanup removes only our still-identical empty directories. */
  private async createParents(input: string, created: Array<{ path: string; identity: string }>) {
    const parts = relativePath(input, false, this.mutationPathOptions()).split('/').slice(0, -1);
    for (let index = 0; index < parts.length; index++) {
      const relative = parts.slice(0, index + 1).join('/');
      const parent = parts.slice(0, index).join('/');
      await this.resolve(parent, false, true);
      const directory = path.join(this.root, ...parts.slice(0, index + 1));
      let fresh = false;
      try {
        await fs.mkdir(directory, { mode: 0o700 });
        fresh = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const checked = await this.resolve(relative);
      const stat = await fs.lstat(checked);
      if (!stat.isDirectory()) fail('PATH_UNSUPPORTED', 'Parent is not a directory: ' + relative);
      if (fresh) created.push({ path: relative, identity: identity(stat) });
    }
  }
  private async createExternalParents(
    targetPath: string,
    options: ExternalAccessOptions,
    created: Array<{ path: string; identity: string }>,
  ) {
    const parentDir = path.dirname(targetPath);
    let existing = parentDir;
    const missingParts: string[] = [];
    while (true) {
      try {
        const stat = await fs.lstat(existing);
        const real = await fs.realpath(existing);
        if (isSensitiveExternalPath(real, options.protectedDirs))
          fail('SCOPE_DENIED', 'Sensitive paths and Crossnode state directories are excluded.');
        const dirStat = stat.isSymbolicLink() ? await fs.stat(real) : stat;
        if (!dirStat.isDirectory())
          fail('PATH_UNSUPPORTED', 'Parent is not a directory: ' + existing);
        existing = real;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        const up = path.dirname(existing);
        if (up === existing) fail('NOT_FOUND', 'Parent directory does not exist: ' + parentDir);
        missingParts.unshift(path.basename(existing));
        existing = up;
      }
    }
    let current = existing;
    for (const part of missingParts) {
      const dir = path.join(current, part);
      if (isSensitiveExternalPath(dir, options.protectedDirs))
        fail('SCOPE_DENIED', 'Sensitive paths and Crossnode state directories are excluded.');
      let fresh = false;
      try {
        await fs.mkdir(dir, { mode: 0o700 });
        fresh = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const stat = await fs.lstat(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory())
        fail('PATH_UNSUPPORTED', 'Parent is not a directory: ' + dir);
      const realDir = await fs.realpath(dir);
      if (isSensitiveExternalPath(realDir, options.protectedDirs))
        fail('SCOPE_DENIED', 'Sensitive paths and Crossnode state directories are excluded.');
      if (fresh) created.push({ path: dir, identity: identity(stat) });
      current = realDir;
    }
  }
  async replace(
    input: string,
    expected: string | null,
    bytes: Buffer | null,
    options: MutationAccessOptions = {},
  ) {
    const target = this.classifyMutationPath(input, options);
    const created: Array<{ path: string; identity: string }> = [];
    try {
      await this.replaceFile(target, expected, bytes, created, options);
    } catch (error) {
      for (const directory of created.reverse()) {
        try {
          const filename = target.external ? directory.path : await this.resolve(directory.path);
          const stat = await fs.lstat(filename);
          if (!stat.isSymbolicLink() && stat.isDirectory() && identity(stat) === directory.identity)
            await fs.rmdir(filename);
        } catch {
          /* Never remove another actor's directory or recursively remove contents. */
        }
      }
      throw error;
    }
  }
  private async replaceFile(
    target: { external: boolean; path: string },
    expected: string | null,
    bytes: Buffer | null,
    created: Array<{ path: string; identity: string }>,
    options: MutationAccessOptions = {},
  ) {
    const mutPathOptions = this.mutationPathOptions();
    const resolveTarget = (allowMissing: boolean) =>
      target.external
        ? this.resolveExternalForMutation(target.path, allowMissing, options)
        : this.resolve(target.path, allowMissing, false, { pathOptions: mutPathOptions });
    const readTarget = () =>
      target.external
        ? this.readExternalBytesForMutation(target.path, options)
        : this.readBytes(target.path, MAX_FILE, { pathOptions: mutPathOptions });

    let filename = await resolveTarget(true);
    let before: Buffer | null = null;
    try {
      before = await readTarget();
    } catch (error) {
      if ((error as { code?: string }).code !== 'NOT_FOUND') throw error;
    }
    if ((before === null ? null : hash(before)) !== expected)
      fail('VERSION_CONFLICT', 'File changed before mutation.');
    if (bytes === null) {
      if (before === null) fail('VERSION_CONFLICT', 'File is already absent.');
      await fs.unlink(filename);
      return;
    }
    if (expected === null) {
      if (target.external) await this.createExternalParents(filename, options, created);
      else await this.createParents(target.path, created);
    }
    filename = await resolveTarget(true);
    const temporary = path.join(path.dirname(filename), '.crossnode-write-' + randomUUID());
    let temporaryCreated = false;
    try {
      const handle = await fs.open(
        temporary,
        'wx',
        before === null ? 0o600 : (await fs.stat(filename)).mode,
      );
      temporaryCreated = true;
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await resolveTarget(true);
      let current: Buffer | null = null;
      try {
        current = await readTarget();
      } catch (error) {
        if ((error as { code?: string }).code !== 'NOT_FOUND') throw error;
      }
      if ((current === null ? null : hash(current)) !== expected)
        fail('VERSION_CONFLICT', 'File changed while preparing mutation.');
      if (expected === null) {
        try {
          await fs.link(temporary, filename);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST')
            fail('VERSION_CONFLICT', 'New file already exists.');
          throw error;
        }
      } else await fs.rename(temporary, filename);
    } finally {
      if (temporaryCreated) await fs.unlink(temporary).catch(() => {});
    }
    if (hash(await readTarget()) !== hash(bytes))
      fail('VERSION_CONFLICT', 'File changed immediately after mutation.');
  }
  async writeBinary(
    input: string,
    bytes: Buffer,
    options: { overwrite?: boolean; beforeCommit?: () => void } = {},
  ): Promise<{
    path: string;
    bytes: number;
    sha256: string;
    created: boolean;
    overwritten: boolean;
  }> {
    const mutPathOptions = this.mutationPathOptions();
    let rel: string;
    if (path.isAbsolute(input)) {
      const resolved = validateExternalAbsolutePath(input);
      const compareRoot = process.platform === 'win32' ? this.root.toLowerCase() : this.root;
      const compareTarget = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      if (!inside(compareRoot, compareTarget)) {
        fail('SCOPE_DENIED', 'artifacts_save only writes inside the workspace.');
      }
      const rawRel = path.relative(this.root, resolved).replaceAll('\\', '/');
      rel = relativePath(rawRel, false, mutPathOptions);
    } else {
      rel = relativePath(input, false, mutPathOptions);
    }
    const resolveTarget = (allowMissing: boolean) =>
      this.resolveVerified(rel, allowMissing, false, { pathOptions: mutPathOptions });

    const before = await resolveTarget(true);
    if (before.stat) {
      if (!before.stat.isFile())
        fail('PATH_UNSUPPORTED', 'Target path is not a regular file: ' + rel);
      if (!options.overwrite)
        fail(
          'VERSION_CONFLICT',
          'Target file already exists; set overwrite: true to replace it.',
        );
    }

    const expectedHash = hash(bytes);
    const created: Array<{ path: string; identity: string }> = [];
    try {
      if (!before.stat) await this.createParents(rel, created);
      const prepared = await resolveTarget(true);
      if (prepared.stat) {
        if (!prepared.stat.isFile())
          fail('PATH_UNSUPPORTED', 'Target path is not a regular file: ' + rel);
        if (!options.overwrite)
          fail(
            'VERSION_CONFLICT',
            'Target file already exists; set overwrite: true to replace it.',
          );
      }
      const temporary = path.join(path.dirname(prepared.path), '.crossnode-write-' + randomUUID());
      let temporaryCreated = false;
      try {
        const handle = await fs.open(
          temporary,
          'wx',
          prepared.stat ? prepared.stat.mode : 0o600,
        );
        temporaryCreated = true;
        try {
          await handle.writeFile(bytes);
          await handle.sync();
        } finally {
          await handle.close();
        }
        const finalTarget = await resolveTarget(true);
        if (finalTarget.stat) {
          if (!finalTarget.stat.isFile())
            fail('PATH_UNSUPPORTED', 'Target path is not a regular file: ' + rel);
          if (!options.overwrite)
            fail(
              'VERSION_CONFLICT',
              'Target file already exists; set overwrite: true to replace it.',
            );
        }
        options.beforeCommit?.();
        if (!options.overwrite) {
          try {
            await fs.link(temporary, finalTarget.path);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST')
              fail(
                'VERSION_CONFLICT',
                'Target file already exists; set overwrite: true to replace it.',
              );
            throw error;
          }
        } else {
          await fs.rename(temporary, finalTarget.path);
        }
      } finally {
        if (temporaryCreated) await fs.unlink(temporary).catch(() => {});
      }
      const after = await resolveTarget(false);
      if (!after.stat || !after.stat.isFile() || after.stat.size !== bytes.length)
        fail('VERSION_CONFLICT', 'Saved file changed immediately after mutation.');
      const written = await fs.readFile(after.path);
      if (hash(written) !== expectedHash)
        fail('VERSION_CONFLICT', 'Saved file changed immediately after mutation.');
      return {
        path: rel,
        bytes: bytes.length,
        sha256: expectedHash,
        created: before.stat === null,
        overwritten: before.stat !== null,
      };
    } catch (error) {
      for (const directory of created.reverse()) {
        try {
          const filename = await this.resolve(directory.path);
          const stat = await fs.lstat(filename);
          if (!stat.isSymbolicLink() && stat.isDirectory() && identity(stat) === directory.identity)
            await fs.rmdir(filename);
        } catch {
          /* Never remove another actor's directory or recursively remove contents. */
        }
      }
      throw error;
    }
  }
  async rules(input: string) {
    const trimmed = input.trim();
    const normalized = trimmed === '.' || trimmed === './' || trimmed === '.\\' ? '' : trimmed;
    const parts = normalized ? relativePath(normalized).split('/') : [],
      directories = [''];
    for (let i = 0; i < parts.length - 1; i++) directories.push(parts.slice(0, i + 1).join('/'));
    const rules = [];
    let size = 0;
    for (const directory of directories)
      for (const name of ['AGENTS.md', 'CLAUDE.md']) {
        const filename = directory ? directory + '/' + name : name;
        try {
          const file = await this.read(filename);
          size += file.bytes;
          if (size > 262144) fail('OUTPUT_LIMIT', 'Project rules exceed 256 KiB.');
          rules.push({ ...file, provenance: 'workspace_file', grants_authority: false });
        } catch (error) {
          if ((error as { code?: string }).code !== 'NOT_FOUND') throw error;
        }
      }
    return { rules, ordering: 'root_to_nearest', authority: 'project_content_only' };
  }
  async apply(
    prepared: PreparedChange[],
    operationId: string,
    store: Store,
    options: MutationAccessOptions = {},
  ) {
    store.transaction(() => {
      for (const file of prepared)
        store.db
          .prepare('INSERT INTO file_changes VALUES(?,?,?,?,?)')
          .run(
            operationId,
            file.path,
            file.before,
            file.after === null ? 'absent' : hash(file.after),
            'prepared',
          );
    });
    const applied = [];
    for (const file of prepared) {
      await this.replace(file.path, file.expected, file.after, options);
      store.db
        .prepare("UPDATE file_changes SET status='applied' WHERE operation_id=? AND path=?")
        .run(operationId, file.path);
      const stats = diffLineStats(file.diff);
      applied.push({
        path: file.path,
        before_hash: file.expected,
        after_hash: file.after === null ? null : hash(file.after),
        ...(file.after === null ? { deleted: true } : {}),
        ...(file.external ? { external: true } : {}),
        diff: file.diff,
        additions: stats.additions,
        deletions: stats.deletions,
      });
    }
    return { files: applied };
  }
}
