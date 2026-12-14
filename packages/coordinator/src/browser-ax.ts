import { snapshotPriorityScript } from './browser-snapshot-priority.ts';
import { randomUUID } from 'node:crypto';
import { diffArrays } from 'diff';
import type { CDPSession, ElementHandle, Frame, Page } from 'playwright-core';
import { fail } from '../../contracts/src/index.ts';

export interface BrowserRefEntry {
  ref: string;
  snapshot_id: number;
  doc_epoch: number;
  frame_id: string;
  backend_dom_node_id: number;
  role: string;
  name: string;
  tag?: string;
  value?: string;
  disabled?: boolean;
  checked?: boolean | 'mixed';
  expanded?: boolean;
  selected?: boolean;
  focused?: boolean;
  bbox?: { x: number; y: number; width: number; height: number };
}

export interface BrowserAxSnapshotOptions {
  detail?: 'compact' | 'full';
  selector?: string;
  max_text_chars?: number;
  max_elements?: number;
  priority_selectors?: string[];
  diff?: boolean;
  /** A screenshot can issue refs but must not consume the client's snapshot diff. */
  preserveDiffBase?: boolean;
  include_hidden?: boolean;
}

export interface BrowserAxElement {
  ref: string;
  tag: string;
  role: string;
  id: string | null;
  name: string | null;
  text: string;
  type: string | null;
  value?: string;
  disabled?: boolean;
  checked?: boolean | 'mixed';
  expanded?: boolean;
}

export interface BrowserAxSnapshotResult {
  snapshot_id: number;
  doc_epoch: number;
  url: string;
  title: string;
  tree: string;
  tree_truncated: boolean;
  diff_applied: boolean;
  diff_base_snapshot_id?: number;
  refs: BrowserRefEntry[];
  elements: BrowserAxElement[];
  elements_truncated: boolean;
  text: string;
  text_truncated: boolean;
}

export interface BrowserActionTarget {
  ref?: string;
  selector?: string;
  point?: { x: number; y: number };
}

export interface BrowserResolvedRef {
  entry: BrowserRefEntry;
  element: ElementHandle<Element> | null;
  center?: { x: number; y: number };
}

interface RawAXValue {
  type?: string;
  value?: unknown;
}

interface RawAXProperty {
  name: string;
  value: RawAXValue;
}

interface RawAXNode {
  nodeId: string;
  ignored?: boolean;
  ignoredReasons?: RawAXProperty[];
  role?: RawAXValue;
  name?: RawAXValue;
  description?: RawAXValue;
  value?: RawAXValue;
  properties?: RawAXProperty[];
  childIds?: string[];
  backendDOMNodeId?: number;
  frameId?: string;
}

interface RawFrameTree {
  frame: { id: string; url?: string };
  childFrames?: RawFrameTree[];
}

interface PrunedNode {
  role: string;
  name: string;
  value?: string;
  level?: number;
  disabled?: boolean;
  checked?: boolean | 'mixed';
  expanded?: boolean;
  selected?: boolean;
  focused?: boolean;
  ref?: string;
  frameId: string;
  backendDomNodeId?: number;
  children: PrunedNode[];
}

interface LastTreeRecord {
  snapshot_id: number;
  lines: string[];
}

interface DomNodeMeta {
  tag?: string;
  id: string | null;
  nameAttr: string | null;
  type: string | null;
  bbox?: { x: number; y: number; width: number; height: number };
}

interface FallbackElementRecord {
  tag: string;
  role: string;
  id: string | null;
  name: string | null;
  text: string;
  type: string | null;
  value?: string;
  disabled?: boolean;
  checked?: boolean | 'mixed';
  expanded?: boolean;
  selected?: boolean;
  focused?: boolean;
  bbox?: { x: number; y: number; width: number; height: number };
  fallbackKey: string;
}

const MAX_RETAINED_SNAPSHOTS = 2;
const DEFAULT_COMPACT_TEXT_CHARS = 8000;
const DEFAULT_FULL_TEXT_CHARS = 40000;
const DEFAULT_COMPACT_ELEMENTS = 60;
const DEFAULT_FULL_ELEMENTS = 150;
const DOM_ENRICH_CONCURRENCY = 16;

const ACTIONABLE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'slider',
  'spinbutton',
  'listbox',
  'treeitem',
]);

const NON_ACTIONABLE_FOCUSABLE_ROLES = new Set([
  'rootwebarea',
  'webarea',
  'document',
  'iframe',
  'statictext',
  'inlinetextbox',
  'linebreak',
  'scrollarea',
  'none',
  'presentation',
  'paragraph',
  'main',
  'navigation',
  'region',
  'banner',
  'complementary',
  'contentinfo',
  'form',
  'search',
  'article',
  'list',
  'listitem',
  'table',
  'row',
  'cell',
]);

const WRAPPER_ROLES = new Set([
  'generic',
  'none',
  'presentation',
  'section',
  'layouttable',
  'layouttablerow',
  'layouttablecell',
  'paragraph',
  'div',
  'span',
  'group',
]);

const HARD_HIDDEN_IGNORED_REASONS = new Set([
  'notvisible',
  'ariahidden',
  'ariahiddenroot',
  'ariahiddenancestor',
  'ariahiddenSubtree'.toLowerCase(),
  'hidden',
  'displaynone',
  'inert',
  'inertsubtree',
  'inertsibling',
  'emptyalt',
  'notrendered',
  'unrendered',
]);

const ROLE_TO_TAG_FALLBACK: Record<string, string> = {
  button: 'button',
  link: 'a',
  textbox: 'input',
  searchbox: 'input',
  combobox: 'select',
  checkbox: 'input',
  radio: 'input',
  switch: 'button',
  slider: 'input',
  spinbutton: 'input',
  listbox: 'select',
  option: 'option',
  heading: 'h2',
  img: 'img',
};

function stringVal(raw?: RawAXValue): string {
  if (!raw || raw.value === undefined || raw.value === null) return '';
  if (typeof raw.value === 'string') return raw.value;
  if (typeof raw.value === 'number' || typeof raw.value === 'boolean') return String(raw.value);
  return '';
}

function normalizeInlineText(input: string, maxLen = 240): string {
  const collapsed = input.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1)}…`;
}

function escapeQuotes(input: string): string {
  return input.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function extractProperties(props?: RawAXProperty[]): {
  disabled?: boolean;
  checked?: boolean | 'mixed';
  expanded?: boolean;
  selected?: boolean;
  focused?: boolean;
  focusable?: boolean;
  editable?: boolean;
  hidden?: boolean;
  level?: number;
} {
  const result: {
    disabled?: boolean;
    checked?: boolean | 'mixed';
    expanded?: boolean;
    selected?: boolean;
    focused?: boolean;
    focusable?: boolean;
    editable?: boolean;
    hidden?: boolean;
    level?: number;
  } = {};
  if (!props) return result;
  for (const prop of props) {
    const val = prop.value?.value;
    switch (prop.name) {
      case 'disabled':
        if (val === true) result.disabled = true;
        break;
      case 'checked':
        if (val === true || val === 'true') result.checked = true;
        else if (val === false || val === 'false') result.checked = false;
        else if (val === 'mixed') result.checked = 'mixed';
        break;
      case 'expanded':
        if (typeof val === 'boolean') result.expanded = val;
        break;
      case 'selected':
        if (val === true) result.selected = true;
        break;
      case 'focused':
        if (val === true) result.focused = true;
        break;
      case 'focusable':
        if (val === true) result.focusable = true;
        break;
      case 'editable':
        if (val === true || (typeof val === 'string' && val.length > 0 && val !== 'false')) {
          result.editable = true;
        }
        break;
      case 'hidden':
        if (val === true) result.hidden = true;
        break;
      case 'level':
        if (typeof val === 'number' && Number.isFinite(val)) result.level = val;
        break;
    }
  }
  return result;
}

function isHardHiddenIgnored(node: RawAXNode): boolean {
  if (!node.ignored) return false;
  const reasons = node.ignoredReasons;
  if (!reasons || reasons.length === 0) return false;
  return reasons.some((reason) => {
    const key = reason.name.toLowerCase();
    return HARD_HIDDEN_IGNORED_REASONS.has(key) && key !== 'uninteresting';
  });
}

function normalizeRole(rawRole: string): string {
  const lower = rawRole.toLowerCase();
  if (lower === 'rootwebarea' || lower === 'webarea') return 'document';
  if (lower === 'statictext') return 'text';
  if (lower === 'image') return 'img';
  if (lower === 'menulistoption') return 'option';
  if (lower === 'menulistpopup') return 'menulistpopup';
  if (lower === 'inlinetextbox') return 'inlinetextbox';
  if (lower === 'linebreak') return 'linebreak';
  return lower;
}

function isCdpDetachedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /Target closed|Session closed|detached|Execution context was destroyed|Connection closed|Protocol error/i.test(
    message,
  );
}

function quadToBbox(quad?: number[]): { x: number; y: number; width: number; height: number } | undefined {
  if (!quad || quad.length < 8) return undefined;
  const xs = [quad[0]!, quad[2]!, quad[4]!, quad[6]!];
  const ys = [quad[1]!, quad[3]!, quad[5]!, quad[7]!];
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const width = Math.max(0, maxX - minX);
  const height = Math.max(0, maxY - minY);
  if (width === 0 && height === 0) return undefined;
  return {
    x: Math.round(minX * 100) / 100,
    y: Math.round(minY * 100) / 100,
    width: Math.round(width * 100) / 100,
    height: Math.round(height * 100) / 100,
  };
}

function quadCenter(quad?: number[]): { x: number; y: number } | undefined {
  if (!quad || quad.length < 8) return undefined;
  const x = (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4;
  const y = (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
  return { x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100 };
}

function parseAttributes(attrs?: string[]): Record<string, string> {
  const map: Record<string, string> = {};
  if (!attrs) return map;
  for (let i = 0; i + 1 < attrs.length; i += 2) {
    map[attrs[i]!.toLowerCase()] = attrs[i + 1]!;
  }
  return map;
}

function collectFrameIds(tree: RawFrameTree, out: string[] = []): string[] {
  if (tree.frame?.id) out.push(tree.frame.id);
  if (tree.childFrames) {
    for (const child of tree.childFrames) {
      collectFrameIds(child, out);
    }
  }
  return out;
}

function renderPrunedTreeLines(nodes: PrunedNode[], depth = 0, out: string[] = []): string[] {
  const indent = '  '.repeat(depth);
  for (const node of nodes) {
    if (node.role === 'document') {
      renderPrunedTreeLines(node.children, depth, out);
      continue;
    }
    const parts: string[] = [`${indent}- ${node.role}`];
    if (node.name) {
      parts.push(`"${escapeQuotes(normalizeInlineText(node.name, 160))}"`);
    }
    if (node.ref) {
      parts.push(`[ref=${node.ref}]`);
    }
    if (node.role === 'heading' && node.level !== undefined) {
      parts.push(`[level=${node.level}]`);
    }
    if (node.disabled) {
      parts.push('disabled');
    }
    if (node.checked === true) {
      parts.push('checked');
    } else if (node.checked === 'mixed') {
      parts.push('checked=mixed');
    }
    if (node.expanded === true) {
      parts.push('expanded');
    } else if (node.expanded === false) {
      parts.push('collapsed');
    }
    if (node.selected) {
      parts.push('selected');
    }
    if (node.focused) {
      parts.push('focused');
    }
    if (node.value !== undefined && node.value.length > 0) {
      parts.push(`value="${escapeQuotes(normalizeInlineText(node.value, 120))}"`);
    }
    out.push(parts.join(' '));
    if (node.children.length > 0) {
      renderPrunedTreeLines(node.children, depth + 1, out);
    }
  }
  return out;
}

function computeTreeLineDiff(prevLines: string[], currLines: string[]): string[] {
  const chunks = diffArrays(prevLines, currLines);
  const hasChange = chunks.some((chunk) => chunk.added || chunk.removed);
  if (!hasChange) {
    return ['(no changes)'];
  }

  const output: string[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    if (chunk.added) {
      for (const line of chunk.value) {
        output.push(`[+] ${line}`);
      }
      continue;
    }
    if (chunk.removed) {
      for (const line of chunk.value) {
        output.push(`[-] ${line}`);
      }
      continue;
    }
    // Unchanged chunk: collapse long spans while preserving 1 line of context next to edits.
    const lines = chunk.value;
    const hasPrevChange = i > 0;
    const hasNextChange = i < chunks.length - 1;
    if (lines.length <= 2) {
      for (const line of lines) {
        output.push(`  ${line}`);
      }
    } else {
      let startSkip = 0;
      let endSkip = lines.length;
      if (hasPrevChange) {
        output.push(`  ${lines[0]!}`);
        startSkip = 1;
      }
      if (hasNextChange) {
        endSkip = lines.length - 1;
      }
      const omitted = endSkip - startSkip;
      if (omitted > 0) {
        output.push(`... (${omitted} unchanged ${omitted === 1 ? 'line' : 'lines'})`);
      }
      if (hasNextChange) {
        output.push(`  ${lines[lines.length - 1]!}`);
      }
    }
  }
  return output;
}

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const count = Math.min(limit, items.length);
  const runners: Promise<void>[] = [];
  for (let i = 0; i < count; i++) {
    runners.push(
      (async () => {
        while (nextIndex < items.length) {
          const current = nextIndex++;
          results[current] = await worker(items[current]!);
        }
      })(),
    );
  }
  await Promise.all(runners);
  return results;
}

const RESOLVE_STEP_TIMEOUT_MS = 4000;
const RESOLVE_CLEANUP_TIMEOUT_MS = 1000;

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export class BrowserAxTracker {
  private snapshotSeq = 0;
  private nextRefIndex = 0;
  private refDocEpoch: number | null = null;
  private backendNodeIdToRef = new Map<number, string>();
  private lastTreeByDocKey = new Map<string, LastTreeRecord>();
  private snapshots = new Map<number, Map<string, BrowserRefEntry>>();
  private refMap = new Map<string, BrowserRefEntry>();
  private fallbackKeys = new Map<number, Map<string, string>>();
  private cdpSession: CDPSession | null = null;
  private cdpPage: Page | null = null;
  private cdpSessionPromise: Promise<CDPSession> | null = null;
  private cdpSessionPromisePage: Page | null = null;
  private cdpSessionGen = 0;

  private syncRefDocEpoch(docEpoch: number): void {
    if (this.refDocEpoch !== docEpoch) {
      this.backendNodeIdToRef.clear();
      this.refDocEpoch = docEpoch;
    }
  }

  private allocateRef(docEpoch: number, backendDomNodeId?: number): string {
    this.syncRefDocEpoch(docEpoch);
    if (backendDomNodeId !== undefined && backendDomNodeId > 0) {
      const existing = this.backendNodeIdToRef.get(backendDomNodeId);
      if (existing) return existing;
      const ref = `e${++this.nextRefIndex}`;
      this.backendNodeIdToRef.set(backendDomNodeId, ref);
      return ref;
    }
    return `e${++this.nextRefIndex}`;
  }

  private isExpiredIssuedRef(ref: string): boolean {
    const match = /^e([1-9]\d*)$/.exec(ref);
    if (!match) return false;
    const index = Number(match[1]);
    return Number.isSafeInteger(index) && index <= this.nextRefIndex;
  }

  getRef(ref: string): BrowserRefEntry | undefined {
    const direct = this.refMap.get(ref);
    if (direct) return direct;
    // Search retained snapshots from newest to oldest.
    const ids = Array.from(this.snapshots.keys()).sort((a, b) => b - a);
    for (const id of ids) {
      const hit = this.snapshots.get(id)?.get(ref);
      if (hit) return hit;
    }
    return undefined;
  }

  clearForNavigation(): void {
    this.lastTreeByDocKey.clear();
    this.backendNodeIdToRef.clear();
    this.refDocEpoch = null;
  }

  async dispose(): Promise<void> {
    this.cdpSessionGen++;
    const session = this.cdpSession;
    const pending = this.cdpSessionPromise;
    this.cdpSession = null;
    this.cdpPage = null;
    this.cdpSessionPromise = null;
    this.cdpSessionPromisePage = null;
    this.fallbackKeys.clear();
    this.backendNodeIdToRef.clear();
    this.refDocEpoch = null;
    if (session) {
      await session.detach().catch(() => {});
    }
    if (pending) {
      await pending.then((created) => created.detach().catch(() => {})).catch(() => {});
    }
  }

  private async ensureCdpSession(page: Page): Promise<CDPSession> {
    if (this.cdpSession && this.cdpPage === page) {
      return this.cdpSession;
    }
    if (this.cdpSessionPromise && this.cdpSessionPromisePage === page) {
      return this.cdpSessionPromise;
    }
    const gen = ++this.cdpSessionGen;
    const previousSession = this.cdpSession;
    this.cdpSession = null;
    this.cdpPage = null;
    const creating = (async (): Promise<CDPSession> => {
      if (previousSession) {
        await previousSession.detach().catch(() => {});
      }
      const session = await page.context().newCDPSession(page);
      if (this.cdpSessionGen !== gen) {
        await session.detach().catch(() => {});
        throw new Error('CDP session creation was superseded or disposed.');
      }
      session.once('close', () => {
        if (this.cdpSession === session) {
          this.cdpSession = null;
          this.cdpPage = null;
        }
      });
      this.cdpSession = session;
      this.cdpPage = page;
      return session;
    })();
    this.cdpSessionPromise = creating;
    this.cdpSessionPromisePage = page;
    void creating.then(
      () => {
        if (this.cdpSessionPromise === creating) {
          this.cdpSessionPromise = null;
          this.cdpSessionPromisePage = null;
        }
      },
      () => {
        if (this.cdpSessionPromise === creating) {
          this.cdpSessionPromise = null;
          this.cdpSessionPromisePage = null;
        }
      },
    );
    return creating;
  }

  private async resetCdpSession(): Promise<void> {
    this.cdpSessionGen++;
    const session = this.cdpSession;
    this.cdpSession = null;
    this.cdpPage = null;
    this.cdpSessionPromise = null;
    this.cdpSessionPromisePage = null;
    if (session) {
      await session.detach().catch(() => {});
    }
  }

  private storeSnapshotRefs(snapshotId: number, refs: BrowserRefEntry[]): void {
    const table = new Map<string, BrowserRefEntry>();
    for (const entry of refs) {
      table.set(entry.ref, entry);
    }
    this.snapshots.set(snapshotId, table);
    this.refMap = table;
    while (this.snapshots.size > MAX_RETAINED_SNAPSHOTS) {
      const oldest = this.snapshots.keys().next().value;
      if (oldest === undefined) break;
      this.snapshots.delete(oldest);
      this.fallbackKeys.delete(oldest);
    }
  }

  async capture(
    page: Page,
    docEpoch: number,
    options: BrowserAxSnapshotOptions = {},
  ): Promise<BrowserAxSnapshotResult> {
    const detail = options.detail ?? 'compact';
    const maxTextChars =
      options.max_text_chars ??
      (detail === 'compact' ? DEFAULT_COMPACT_TEXT_CHARS : DEFAULT_FULL_TEXT_CHARS);
    const maxElements =
      options.max_elements ??
      (detail === 'compact' ? DEFAULT_COMPACT_ELEMENTS : DEFAULT_FULL_ELEMENTS);
    const includeHidden = options.include_hidden === true;
    const selector = options.selector;
    const textLimit = detail === 'compact' ? 120 : 300;

    // Validate selector up-front if provided.
    const region = page.locator(selector ?? 'body');
    if (selector !== undefined) {
      let count: number;
      try {
        count = await region.count();
      } catch {
        fail('INVALID_REQUEST', 'Snapshot region selector is invalid.');
      }
      if (count !== 1) {
        fail('INVALID_REQUEST', 'Snapshot region must match exactly one element.');
      }
    }

    this.syncRefDocEpoch(docEpoch);
    const snapshotId = ++this.snapshotSeq;
    const url = page.url();
    const [title, rawInnerText] = await Promise.all([
      page.title().catch(() => ''),
      region.innerText().catch(() => ''),
    ]);

    const boundedText = rawInnerText.slice(0, maxTextChars);
    const textTruncated = rawInnerText.length > maxTextChars;

    let treeLines: string[];
    let refs: BrowserRefEntry[];
    let elements: BrowserAxElement[];
    let elementsTruncated: boolean;

    // DOM identities are needed to reserve recipe controls before assigning refs.
    const cdpResult = options.priority_selectors?.length ? null : await this.tryCaptureViaCdp(page, {
      snapshotId,
      docEpoch,
      selector,
      maxElements,
      includeHidden,
      textLimit,
    });

    if (cdpResult) {
      treeLines = cdpResult.treeLines;
      refs = cdpResult.refs;
      elements = cdpResult.elements;
      elementsTruncated = cdpResult.elementsTruncated;
    } else {
      const fallback = await this.captureViaDomFallback(page, {
        prioritySelectors: options.priority_selectors,
        snapshotId,
        docEpoch,
        selector,
        maxElements,
        includeHidden,
        textLimit,
      });
      treeLines = fallback.treeLines;
      refs = fallback.refs;
      elements = fallback.elements;
      elementsTruncated = fallback.elementsTruncated;
    }

    this.storeSnapshotRefs(snapshotId, refs);

    const docKey = `${docEpoch}\0${url}\0${selector ?? ''}`;
    const prev = this.lastTreeByDocKey.get(docKey);
    let diffApplied = false;
    let diffBaseSnapshotId: number | undefined;
    let renderedLines = treeLines;

    if (options.diff === true && prev) {
      renderedLines = computeTreeLineDiff(prev.lines, treeLines);
      diffApplied = true;
      diffBaseSnapshotId = prev.snapshot_id;
    }

    if (!options.preserveDiffBase) this.lastTreeByDocKey.set(docKey, {
      snapshot_id: snapshotId,
      lines: treeLines,
    });

    const fullRenderedTree = renderedLines.join('\n');
    const treeTruncated = fullRenderedTree.length > maxTextChars;
    const tree = treeTruncated ? fullRenderedTree.slice(0, maxTextChars) : fullRenderedTree;

    return {
      snapshot_id: snapshotId,
      doc_epoch: docEpoch,
      url,
      title,
      tree,
      tree_truncated: treeTruncated,
      diff_applied: diffApplied,
      ...(diffBaseSnapshotId === undefined ? {} : { diff_base_snapshot_id: diffBaseSnapshotId }),
      refs,
      elements,
      elements_truncated: elementsTruncated,
      text: boundedText,
      text_truncated: textTruncated,
    };
  }

  private async tryCaptureViaCdp(
    page: Page,
    params: {
      snapshotId: number;
      docEpoch: number;
      selector?: string;
      maxElements: number;
      includeHidden: boolean;
      textLimit: number;
    },
  ): Promise<{
    treeLines: string[];
    refs: BrowserRefEntry[];
    elements: BrowserAxElement[];
    elementsTruncated: boolean;
  } | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const cdp = await this.ensureCdpSession(page);
        return await this.captureViaCdpSession(page, cdp, params);
      } catch (error) {
        if (attempt === 0 && isCdpDetachedError(error)) {
          await this.resetCdpSession();
          continue;
        }
        return null;
      }
    }
    return null;
  }

  private async captureViaCdpSession(
    page: Page,
    cdp: CDPSession,
    params: {
      snapshotId: number;
      docEpoch: number;
      selector?: string;
      maxElements: number;
      includeHidden: boolean;
      textLimit: number;
    },
  ): Promise<{
    treeLines: string[];
    refs: BrowserRefEntry[];
    elements: BrowserAxElement[];
    elementsTruncated: boolean;
  } | null> {
    const frameTreeRes = (await cdp
      .send('Page.getFrameTree')
      .catch(() => null)) as { frameTree?: RawFrameTree } | null;

    const mainFrameId = frameTreeRes?.frameTree?.frame?.id ?? 'main';
    const allFrameIds = frameTreeRes?.frameTree
      ? collectFrameIds(frameTreeRes.frameTree)
      : [mainFrameId];

    // Fetch main frame full AX tree.
    const mainAxRes = (await cdp.send('Accessibility.getFullAXTree')) as {
      nodes?: RawAXNode[];
    };
    const mainNodes = mainAxRes.nodes ?? [];
    if (mainNodes.length === 0) return null;

    // Resolve selector root backendDOMNodeId if scoped.
    let scopeBackendNodeId: number | undefined;
    if (params.selector !== undefined) {
      scopeBackendNodeId = await this.resolveSelectorBackendNodeId(page, cdp, params.selector);
    }

    // Best-effort fetch child frames and map their owner iframe backendDOMNodeId.
    const childFrameTreesByOwner = new Map<number, { frameId: string; nodes: RawAXNode[] }>();
    const unattachedChildFrames: Array<{ frameId: string; nodes: RawAXNode[] }> = [];

    const childFrameIds = allFrameIds.slice(1);
    for (const childFrameId of childFrameIds) {
      try {
        const childAx = (await cdp.send('Accessibility.getFullAXTree', {
          frameId: childFrameId,
        })) as { nodes?: RawAXNode[] };
        if (!childAx.nodes || childAx.nodes.length === 0) continue;
        const owner = (await cdp
          .send('DOM.getFrameOwner', { frameId: childFrameId })
          .catch(() => null)) as { backendNodeId?: number } | null;
        if (owner?.backendNodeId) {
          childFrameTreesByOwner.set(owner.backendNodeId, {
            frameId: childFrameId,
            nodes: childAx.nodes,
          });
        } else {
          unattachedChildFrames.push({ frameId: childFrameId, nodes: childAx.nodes });
        }
      } catch {
        // Cross-origin OOPIF or detached child frame: skip gracefully.
      }
    }

    // Find scoped root node if selector was specified.
    let rootNodeId = mainNodes[0]!.nodeId;
    if (scopeBackendNodeId !== undefined) {
      const matchedNode = mainNodes.find((n) => n.backendDOMNodeId === scopeBackendNodeId);
      if (!matchedNode) {
        // Element wasn't directly represented in AXTree (e.g. shadow host edge case): fall back to DOM.
        return null;
      }
      rootNodeId = matchedNode.nodeId;
    }

    let assignedCount = 0;
    let elementsTruncated = false;
    const rawRefs: BrowserRefEntry[] = [];

    const buildSubtree = (
      nodes: RawAXNode[],
      startNodeId: string,
      frameId: string,
    ): PrunedNode[] => {
      const nodeMap = new Map<string, RawAXNode>();
      for (const n of nodes) {
        nodeMap.set(n.nodeId, n);
      }
      const visited = new Set<string>();

      const visit = (nodeId: string, parentName: string): PrunedNode[] => {
        if (visited.has(nodeId)) return [];
        visited.add(nodeId);
        const node = nodeMap.get(nodeId);
        if (!node) return [];

        const rawRole = stringVal(node.role);
        const role = normalizeRole(rawRole);

        // Skip layout noise nodes.
        if (role === 'inlinetextbox' || role === 'linebreak') {
          return [];
        }

        // Handle ignored nodes carefully: skip hard-hidden subtrees (unless includeHidden),
        // but hoist children of "uninteresting" layout wrappers so interactive descendants survive.
        if (node.ignored && !params.includeHidden) {
          if (isHardHiddenIgnored(node)) {
            return [];
          }
          // Closed native <select> popup options are marked ignored in Chromium; avoid dumping hidden option lists.
          if (role === 'menulistpopup' || role === 'option') {
            return [];
          }
          const hoisted: PrunedNode[] = [];
          if (node.childIds) {
            for (const cid of node.childIds) {
              hoisted.push(...visit(cid, parentName));
            }
          }
          return hoisted;
        }

        const props = extractProperties(node.properties);
        if (props.hidden && !params.includeHidden) {
          return [];
        }

        const name = normalizeInlineText(stringVal(node.name), 240);
        let value = stringVal(node.value);
        const effectiveFrameId = node.frameId || frameId;

        // For native <select> (combobox), fall back to the selected child option's name if CDP omitted value.
        if (role === 'combobox' && !value && node.childIds) {
          const stack = [...node.childIds];
          const seen = new Set<string>();
          while (stack.length > 0 && !value) {
            const cid = stack.shift()!;
            if (seen.has(cid)) continue;
            seen.add(cid);
            const child = nodeMap.get(cid);
            if (!child) continue;
            const childRole = normalizeRole(stringVal(child.role));
            if (childRole === 'option') {
              const childProps = extractProperties(child.properties);
              if (childProps.selected) {
                value = normalizeInlineText(stringVal(child.name), 240);
                break;
              }
            }
            if (child.childIds) stack.push(...child.childIds);
          }
        }

        // Avoid repeating StaticText identical to an enclosing interactive/heading accessible name.
        if (role === 'text') {
          if (!name) return [];
          if (parentName && (name === parentName || parentName.includes(name))) {
            return [];
          }
          return [
            {
              role: 'text',
              name,
              frameId: effectiveFrameId,
              backendDomNodeId: node.backendDOMNodeId,
              children: [],
            },
          ];
        }

        // Determine if this node is actionable (deserves a short ref e1, e2...).
        const isExplicitActionableRole = ACTIONABLE_ROLES.has(role);
        const isEditableActionable = props.editable === true && role !== 'document';
        const isFocusableActionable =
          props.focusable === true &&
          node.backendDOMNodeId !== undefined &&
          !NON_ACTIONABLE_FOCUSABLE_ROLES.has(role) &&
          (role !== 'generic' || name.length > 0);
        const isActionable =
          node.backendDOMNodeId !== undefined &&
          (isExplicitActionableRole || isEditableActionable || isFocusableActionable);

        // Visit children (including grafted child iframe trees).
        // Skip internal user-agent shadow descendants of atomic text/slider inputs
        // (e.g. Chromium's editable generic div inside <input>/<textarea>), which
        // otherwise create duplicate refs for a single form control.
        const isAtomicInputControl =
          role === 'textbox' || role === 'searchbox' || role === 'spinbutton' || role === 'slider';
        const nextParentName = isActionable || role === 'heading' ? name : parentName;
        const children: PrunedNode[] = [];
        if (node.childIds && !isAtomicInputControl) {
          for (const cid of node.childIds) {
            children.push(...visit(cid, nextParentName));
          }
        }
        if (
          role === 'iframe' &&
          node.backendDOMNodeId !== undefined &&
          childFrameTreesByOwner.has(node.backendDOMNodeId)
        ) {
          const childFrame = childFrameTreesByOwner.get(node.backendDOMNodeId)!;
          childFrameTreesByOwner.delete(node.backendDOMNodeId);
          if (childFrame.nodes.length > 0) {
            children.push(
              ...buildSubtree(childFrame.nodes, childFrame.nodes[0]!.nodeId, childFrame.frameId),
            );
          }
        }

        // Collapse pure wrapper generic/none/presentation nodes unless actionable or meaningfully named.
        if (!isActionable && WRAPPER_ROLES.has(role)) {
          if (!name || (children.length === 1 && children[0]!.name === name)) {
            return children;
          }
        }

        // Omit unnamed images and empty non-actionable structural containers.
        if (role === 'img' && !name && !isActionable) {
          return children;
        }
        if (role === 'menulistpopup' && !params.includeHidden) {
          return children;
        }
        if (!isActionable && role !== 'document' && !name && children.length === 0) {
          return [];
        }

        let assignedRef: string | undefined;
        if (isActionable && node.backendDOMNodeId !== undefined) {
          if (assignedCount < params.maxElements) {
            assignedCount++;
            assignedRef = this.allocateRef(params.docEpoch, node.backendDOMNodeId);
            rawRefs.push({
              ref: assignedRef,
              snapshot_id: params.snapshotId,
              doc_epoch: params.docEpoch,
              frame_id: effectiveFrameId,
              backend_dom_node_id: node.backendDOMNodeId,
              role: role === 'generic' && props.editable ? 'textbox' : role,
              name,
              ...(value.length > 0 ? { value } : {}),
              ...(props.disabled !== undefined ? { disabled: props.disabled } : {}),
              ...(props.checked !== undefined ? { checked: props.checked } : {}),
              ...(props.expanded !== undefined ? { expanded: props.expanded } : {}),
              ...(props.selected !== undefined ? { selected: props.selected } : {}),
              ...(props.focused !== undefined ? { focused: props.focused } : {}),
            });
          } else {
            elementsTruncated = true;
          }
        }

        const prunedNode: PrunedNode = {
          role: role === 'generic' && props.editable ? 'textbox' : role,
          name,
          ...(value.length > 0 ? { value } : {}),
          ...(props.level !== undefined ? { level: props.level } : {}),
          ...(props.disabled !== undefined ? { disabled: props.disabled } : {}),
          ...(props.checked !== undefined ? { checked: props.checked } : {}),
          ...(props.expanded !== undefined ? { expanded: props.expanded } : {}),
          ...(props.selected !== undefined ? { selected: props.selected } : {}),
          ...(props.focused !== undefined ? { focused: props.focused } : {}),
          ...(assignedRef ? { ref: assignedRef } : {}),
          frameId: effectiveFrameId,
          backendDomNodeId: node.backendDOMNodeId,
          children,
        };
        return [prunedNode];
      };

      return visit(startNodeId, '');
    };

    const prunedRoots = buildSubtree(mainNodes, rootNodeId, mainFrameId);

    // Append any unattached child frames when not scoped by a selector.
    if (scopeBackendNodeId === undefined) {
      for (const remaining of [
        ...Array.from(childFrameTreesByOwner.values()),
        ...unattachedChildFrames,
      ]) {
        if (remaining.nodes.length > 0) {
          const childNodes = buildSubtree(
            remaining.nodes,
            remaining.nodes[0]!.nodeId,
            remaining.frameId,
          );
          if (childNodes.length > 0) {
            prunedRoots.push({
              role: 'iframe',
              name: '',
              frameId: remaining.frameId,
              children: childNodes,
            });
          }
        }
      }
    }

    // Enrich collected refs with DOM tag, attributes (id, name, type), and bbox in bounded parallel batches.
    const metaList = await runWithConcurrency(rawRefs, DOM_ENRICH_CONCURRENCY, async (entry) => {
      return this.fetchDomNodeMeta(cdp, entry.backend_dom_node_id);
    });

    const elements: BrowserAxElement[] = [];
    for (let i = 0; i < rawRefs.length; i++) {
      const entry = rawRefs[i]!;
      const meta = metaList[i]!;
      if (meta.tag) entry.tag = meta.tag;
      if (meta.bbox) entry.bbox = meta.bbox;

      elements.push({
        ref: entry.ref,
        tag: entry.tag ?? ROLE_TO_TAG_FALLBACK[entry.role] ?? 'div',
        role: entry.role,
        id: meta.id,
        name: entry.name || meta.nameAttr || null,
        text: (entry.name || entry.value || '').slice(0, params.textLimit),
        type: meta.type,
        ...(entry.value !== undefined ? { value: entry.value } : {}),
        ...(entry.disabled !== undefined ? { disabled: entry.disabled } : {}),
        ...(entry.checked !== undefined ? { checked: entry.checked } : {}),
        ...(entry.expanded !== undefined ? { expanded: entry.expanded } : {}),
      });
    }

    const treeLines = renderPrunedTreeLines(prunedRoots);
    return {
      treeLines,
      refs: rawRefs,
      elements,
      elementsTruncated,
    };
  }

  private async resolveSelectorBackendNodeId(
    page: Page,
    cdp: CDPSession,
    selector: string,
  ): Promise<number | undefined> {
    const scopeKey = `__cnAxScope_${randomUUID().replace(/-/g, '')}`;
    const locator = page.locator(selector);
    await locator.evaluate((el, key) => {
      (globalThis as Record<string, unknown>)[key] = el;
    }, scopeKey);
    try {
      const evalRes = (await cdp.send('Runtime.evaluate', {
        expression: `globalThis[${JSON.stringify(scopeKey)}]`,
        returnByValue: false,
      })) as { result?: { objectId?: string } };
      const objectId = evalRes.result?.objectId;
      if (!objectId) return undefined;
      try {
        const desc = (await cdp.send('DOM.describeNode', { objectId })) as {
          node?: { backendNodeId?: number };
        };
        return desc.node?.backendNodeId;
      } finally {
        await cdp.send('Runtime.releaseObject', { objectId }).catch(() => {});
      }
    } finally {
      await page
        .evaluate((key) => {
          delete (globalThis as Record<string, unknown>)[key];
        }, scopeKey)
        .catch(() => {});
    }
  }

  private async fetchDomNodeMeta(cdp: CDPSession, backendNodeId: number): Promise<DomNodeMeta> {
    const meta: DomNodeMeta = { id: null, nameAttr: null, type: null };
    const [descRes, boxRes] = await Promise.all([
      cdp
        .send('DOM.describeNode', { backendNodeId })
        .catch(() => null) as Promise<{
        node?: { localName?: string; nodeName?: string; attributes?: string[] };
      } | null>,
      cdp
        .send('DOM.getBoxModel', { backendNodeId })
        .catch(() => null) as Promise<{ model?: { border?: number[]; content?: number[] } } | null>,
    ]);
    if (descRes?.node) {
      const rawTag = descRes.node.localName || descRes.node.nodeName;
      if (rawTag) meta.tag = rawTag.toLowerCase();
      const attrs = parseAttributes(descRes.node.attributes);
      if (attrs.id) meta.id = attrs.id;
      meta.nameAttr = attrs['aria-label'] ?? attrs.name ?? null;
      if (attrs.type) meta.type = attrs.type;
    }
    if (boxRes?.model) {
      meta.bbox = quadToBbox(boxRes.model.border ?? boxRes.model.content);
    }
    return meta;
  }

  private async captureViaDomFallback(
    page: Page,
    params: {
      prioritySelectors?: string[];
      snapshotId: number;
      docEpoch: number;
      selector?: string;
      maxElements: number;
      includeHidden: boolean;
      textLimit: number;
    },
  ): Promise<{
    treeLines: string[];
    refs: BrowserRefEntry[];
    elements: BrowserAxElement[];
    elementsTruncated: boolean;
  }> {
    const region = page.locator(params.selector ?? 'body');
    // Keep page-side element references bounded to the same window as the host.
    const storageKey = `__cnAxFallback_${params.snapshotId % MAX_RETAINED_SNAPSHOTS}`;

    const priority = params.prioritySelectors?.length
      ? await page.evaluateHandle<(root: Element, selectors: string[]) => Set<Element>>(snapshotPriorityScript)
      : undefined;
    const pinned = priority
      ? await region.evaluateHandle((root, { find, selectors }) => find(root, selectors),
          { find: priority, selectors: params.prioritySelectors ?? [] }).finally(() => priority.dispose())
      : undefined;
    const collected = await region.evaluate(
      (root, args) => {
        const g = globalThis as Record<string, unknown>;
        const refStore = new Map<string, Element>();
        g[args.storageKey] = refStore;

        const interactiveRoles = new Set([
          'button',
          'link',
          'textbox',
          'searchbox',
          'combobox',
          'checkbox',
          'radio',
          'switch',
          'tab',
          'menuitem',
          'menuitemcheckbox',
          'menuitemradio',
          'option',
          'slider',
          'spinbutton',
          'listbox',
          'treeitem',
        ]);

        const records: FallbackElementRecord[] = [];
        let truncated = false;
        let idx = 0;

        const isVisible = (el: Element): boolean => {
          if (args.includeHidden) return true;
          if (el.getAttribute('aria-hidden') === 'true') return false;
          if ((el as HTMLElement).hidden) return false;
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') return false;
          return true;
        };

        const inferRole = (el: Element): string => {
          const explicit = el.getAttribute('role')?.trim().toLowerCase();
          if (explicit) return explicit;
          const tag = el.tagName.toLowerCase();
          if (tag === 'button') return 'button';
          if (tag === 'a' && el.hasAttribute('href')) return 'link';
          if (tag === 'select') return 'combobox';
          if (tag === 'textarea') return 'textbox';
          if (tag === 'input') {
            const type = (el.getAttribute('type') ?? 'text').toLowerCase();
            if (type === 'checkbox') return 'checkbox';
            if (type === 'radio') return 'radio';
            if (type === 'button' || type === 'submit' || type === 'reset') return 'button';
            if (type === 'range') return 'slider';
            if (type === 'number') return 'spinbutton';
            if (type === 'search') return 'searchbox';
            return 'textbox';
          }
          if (el.getAttribute('contenteditable') !== null && el.getAttribute('contenteditable') !== 'false') {
            return 'textbox';
          }
          return 'generic';
        };

        const isInteractive = (el: Element, role: string): boolean => {
          if (interactiveRoles.has(role)) return true;
          const ce = el.getAttribute('contenteditable');
          if (ce !== null && ce !== 'false') return true;
          const tabindex = el.getAttribute('tabindex');
          if (tabindex !== null && tabindex !== '-1') return true;
          return false;
        };

        const regularBudget = Math.max(0, args.maxElements - (args.pinned?.size ?? 0));
        let regularCount = 0;
        const walk = (node: ParentNode) => {
          const children = node.children;
          for (let i = 0; i < children.length; i++) {
            const el = children[i]!;
            if (
              el.getAttribute('data-crossnode-agent-cursor') === '1' ||
              el.getAttribute('data-crossnode-som') === '1'
            ) {
              continue;
            }
            if (!isVisible(el)) continue;
            const role = inferRole(el);
            if (isInteractive(el, role)) {
              const priority = args.pinned?.has(el);
              if (records.length >= args.maxElements || (!priority && regularCount >= regularBudget)) {
                truncated = true;
              } else {
                if (!priority) regularCount++;
                const key = `fb_${args.snapshotId}_${++idx}`;
                refStore.set(key, el);
                const tag = el.tagName.toLowerCase();
                const inputEl = el as HTMLInputElement;
                const selectEl = el as HTMLSelectElement;
                const ariaLabel = el.getAttribute('aria-label');
                const titleAttr = el.getAttribute('title');
                const placeholder = el.getAttribute('placeholder');
                const rawText = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
                const label = ariaLabel || rawText || placeholder || titleAttr || el.getAttribute('name') || '';

                let value: string | undefined;
                if (tag === 'input' || tag === 'textarea') {
                  if (!['password', 'checkbox', 'radio'].includes(inputEl.type) && inputEl.value) {
                    value = inputEl.value;
                  }
                } else if (tag === 'select') {
                  const selectedOpt = selectEl.options[selectEl.selectedIndex];
                  value = selectedOpt ? selectedOpt.text : selectEl.value;
                }

                const disabled =
                  Boolean((el as HTMLButtonElement).disabled) ||
                  el.getAttribute('aria-disabled') === 'true'
                    ? true
                    : undefined;

                let checked: boolean | 'mixed' | undefined;
                const ariaChecked = el.getAttribute('aria-checked');
                if (ariaChecked === 'mixed') checked = 'mixed';
                else if (ariaChecked === 'true') checked = true;
                else if (ariaChecked === 'false') checked = false;
                else if (tag === 'input' && (inputEl.type === 'checkbox' || inputEl.type === 'radio')) {
                  checked = inputEl.checked;
                }

                const ariaExpanded = el.getAttribute('aria-expanded');
                const expanded =
                  ariaExpanded === 'true' ? true : ariaExpanded === 'false' ? false : undefined;

                const rect = el.getBoundingClientRect();
                const bbox =
                  rect.width > 0 || rect.height > 0
                    ? {
                        x: Math.round(rect.x * 100) / 100,
                        y: Math.round(rect.y * 100) / 100,
                        width: Math.round(rect.width * 100) / 100,
                        height: Math.round(rect.height * 100) / 100,
                      }
                    : undefined;

                records.push({
                  tag,
                  role,
                  id: el.getAttribute('id'),
                  name: label || null,
                  text: label.slice(0, args.textLimit),
                  type: el.getAttribute('type'),
                  ...(value !== undefined ? { value } : {}),
                  ...(disabled !== undefined ? { disabled } : {}),
                  ...(checked !== undefined ? { checked } : {}),
                  ...(expanded !== undefined ? { expanded } : {}),
                  ...(document.activeElement === el ? { focused: true } : {}),
                  ...(bbox ? { bbox } : {}),
                  fallbackKey: key,
                });
              }
            }
            if ((el as HTMLElement).shadowRoot) {
              walk((el as HTMLElement).shadowRoot!);
            }
            walk(el);
          }
        };

        if ((root as HTMLElement).shadowRoot) {
          walk((root as HTMLElement).shadowRoot!);
        }
        walk(root);
        return { records, truncated };
      },
      {
        storageKey,
        snapshotId: params.snapshotId,
        pinned,
        maxElements: params.maxElements,
        includeHidden: params.includeHidden,
        textLimit: params.textLimit,
      },
    ).finally(() => pinned?.dispose());

    const refs: BrowserRefEntry[] = [];
    const elements: BrowserAxElement[] = [];
    const treeLines: string[] = [];
    const fallbackMap = new Map<string, string>();

    for (let i = 0; i < collected.records.length; i++) {
      const rec = collected.records[i]!;
      const ref = this.allocateRef(params.docEpoch);
      fallbackMap.set(ref, `${storageKey}:${rec.fallbackKey}`);
      const entry: BrowserRefEntry = {
        ref,
        snapshot_id: params.snapshotId,
        doc_epoch: params.docEpoch,
        frame_id: 'main',
        backend_dom_node_id: -(i + 1),
        role: rec.role,
        name: rec.name ?? '',
        tag: rec.tag,
        ...(rec.value !== undefined ? { value: rec.value } : {}),
        ...(rec.disabled !== undefined ? { disabled: rec.disabled } : {}),
        ...(rec.checked !== undefined ? { checked: rec.checked } : {}),
        ...(rec.expanded !== undefined ? { expanded: rec.expanded } : {}),
        ...(rec.focused !== undefined ? { focused: rec.focused } : {}),
        ...(rec.bbox ? { bbox: rec.bbox } : {}),
      };
      refs.push(entry);
      elements.push({
        ref,
        tag: rec.tag,
        role: rec.role,
        id: rec.id,
        name: rec.name,
        text: rec.text,
        type: rec.type,
        ...(rec.value !== undefined ? { value: rec.value } : {}),
        ...(rec.disabled !== undefined ? { disabled: rec.disabled } : {}),
        ...(rec.checked !== undefined ? { checked: rec.checked } : {}),
        ...(rec.expanded !== undefined ? { expanded: rec.expanded } : {}),
      });
      const parts = [`- ${rec.role}`];
      if (rec.name) parts.push(`"${escapeQuotes(normalizeInlineText(rec.name, 160))}"`);
      parts.push(`[ref=${ref}]`);
      if (rec.disabled) parts.push('disabled');
      if (rec.checked === true) parts.push('checked');
      else if (rec.checked === 'mixed') parts.push('checked=mixed');
      if (rec.expanded === true) parts.push('expanded');
      else if (rec.expanded === false) parts.push('collapsed');
      if (rec.value) parts.push(`value="${escapeQuotes(normalizeInlineText(rec.value, 120))}"`);
      treeLines.push(parts.join(' '));
    }

    this.fallbackKeys.set(params.snapshotId, fallbackMap);
    return {
      treeLines,
      refs,
      elements,
      elementsTruncated: collected.truncated,
    };
  }

  async resolveRef(
    page: Page,
    ref: string,
    currentDocEpoch: number,
  ): Promise<BrowserResolvedRef> {
    const entry = this.getRef(ref);
    if (!entry) {
      if (this.isExpiredIssuedRef(ref)) {
        fail(
          'STALE_REF',
          `Element ref "${ref}" is no longer in recent snapshots. Read browser_snapshot to refresh refs.`,
        );
      }
      fail('REF_NOT_FOUND', `Element ref "${ref}" not found. Read browser_snapshot to refresh refs.`);
    }
    if (entry.doc_epoch !== currentDocEpoch) {
      fail(
        'STALE_REF',
        'Element ref belongs to a previous page. Read browser_snapshot to refresh refs.',
      );
    }

    // Handle DOM fallback refs (negative backend_dom_node_id).
    if (entry.backend_dom_node_id <= 0) {
      return this.resolveFallbackRef(page, entry);
    }

    let cdp: CDPSession;
    try {
      cdp = await this.ensureCdpSession(page);
    } catch {
      fail('STALE_REF', `Unable to resolve element ref "${ref}". Read browser_snapshot to refresh refs.`);
    }

    let objectId: string | undefined;
    try {
      const resolved = (await withTimeout(
        cdp.send('DOM.resolveNode', {
          backendNodeId: entry.backend_dom_node_id,
        }),
        RESOLVE_STEP_TIMEOUT_MS,
        'DOM.resolveNode',
      )) as { object?: { objectId?: string } };
      objectId = resolved.object?.objectId;
    } catch {
      fail(
        'STALE_REF',
        `Element ref "${ref}" is no longer present in the DOM. Read browser_snapshot to refresh refs.`,
      );
    }

    if (!objectId) {
      fail(
        'STALE_REF',
        `Element ref "${ref}" could not be resolved. Read browser_snapshot to refresh refs.`,
      );
    }

    const bridgeKey = `__cnResolve_${randomUUID().replace(/-/g, '')}`;
    let connected = false;
    try {
      const checkRes = (await withTimeout(
        cdp.send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration:
            'function(k) { try { if (!this || !this.isConnected) return false; globalThis[k] = this; return true; } catch { try { delete globalThis[k]; } catch {} return false; } }',
          arguments: [{ value: bridgeKey }],
          returnByValue: true,
        }),
        RESOLVE_STEP_TIMEOUT_MS,
        'Runtime.callFunctionOn',
      )) as { result?: { value?: boolean } };
      connected = checkRes.result?.value === true;
    } catch {
      await cdp.send('Runtime.releaseObject', { objectId }).catch(() => {});
      fail(
        'STALE_REF',
        `Element ref "${ref}" is detached from the document. Read browser_snapshot to refresh refs.`,
      );
    }

    await cdp.send('Runtime.releaseObject', { objectId }).catch(() => {});

    if (!connected) {
      fail(
        'STALE_REF',
        `Element ref "${ref}" is detached from the document. Read browser_snapshot to refresh refs.`,
      );
    }

    let element: ElementHandle<Element> | null = null;
    let bridgeConsumed = false;
    const frames: Frame[] = [page.mainFrame(), ...page.frames().filter((f) => f !== page.mainFrame())];
    try {
      for (const frame of frames) {
        try {
          const handle = await withTimeout(
            frame.evaluateHandle((k) => {
              const g = globalThis as Record<string, unknown>;
              let el: unknown = null;
              try {
                if (k in g) {
                  el = g[k] ?? null;
                }
              } finally {
                try {
                  delete g[k];
                } catch {
                  // Ignore non-configurable property cleanup failures.
                }
              }
              return el;
            }, bridgeKey),
            RESOLVE_STEP_TIMEOUT_MS,
            'frame.evaluateHandle',
          );
          const asEl = handle.asElement() as ElementHandle<Element> | null;
          if (asEl) {
            element = asEl;
            bridgeConsumed = true;
            break;
          }
          await handle.dispose().catch(() => {});
        } catch {
          // Cross-origin, detached, or timed-out frame: try next frame.
        }
      }
    } finally {
      if (!bridgeConsumed) {
        // Defensive cleanup across main frame and child iframes in case of timeout/error.
        await Promise.allSettled(
          frames.map((frame) =>
            withTimeout(
              frame.evaluate((k) => {
                try {
                  delete (globalThis as Record<string, unknown>)[k];
                } catch {
                  // Ignore cleanup errors.
                }
              }, bridgeKey),
              RESOLVE_CLEANUP_TIMEOUT_MS,
              'frame.cleanup',
            ).catch(() => {}),
          ),
        );
      }
    }

    // Compute center coordinates via CDP box model (or ElementHandle boundingBox as backup).
    let center: { x: number; y: number } | undefined;
    try {
      let boxRes = (await cdp
        .send('DOM.getBoxModel', { backendNodeId: entry.backend_dom_node_id })
        .catch(() => null)) as { model?: { border?: number[]; content?: number[] } } | null;
      if (!boxRes?.model) {
        await cdp
          .send('DOM.scrollIntoViewIfNeeded', { backendNodeId: entry.backend_dom_node_id })
          .catch(() => {});
        boxRes = (await cdp
          .send('DOM.getBoxModel', { backendNodeId: entry.backend_dom_node_id })
          .catch(() => null)) as { model?: { border?: number[]; content?: number[] } } | null;
      }
      if (boxRes?.model) {
        center = quadCenter(boxRes.model.border ?? boxRes.model.content);
      }
    } catch {
      // Ignore box model failures when element handle is already available.
    }

    if (!center && element) {
      const box = await element.boundingBox().catch(() => null);
      if (box && (box.width > 0 || box.height > 0)) {
        center = {
          x: Math.round((box.x + box.width / 2) * 100) / 100,
          y: Math.round((box.y + box.height / 2) * 100) / 100,
        };
      }
    }

    if (!element && !center) {
      fail(
        'STALE_REF',
        `Element ref "${ref}" is no longer interactable. Read browser_snapshot to refresh refs.`,
      );
    }

    return {
      entry,
      element,
      ...(center ? { center } : {}),
    };
  }

  private async resolveFallbackRef(
    page: Page,
    entry: BrowserRefEntry,
  ): Promise<BrowserResolvedRef> {
    const token = this.fallbackKeys.get(entry.snapshot_id)?.get(entry.ref);
    if (!token) {
      fail('STALE_REF', `Element ref "${entry.ref}" is no longer available. Read browser_snapshot to refresh refs.`);
    }
    const [storageKey, itemKey] = token.split(':');
    const handle = await page.evaluateHandle(
      ({ sk, ik }) => {
        const store = (globalThis as Record<string, unknown>)[sk] as Map<string, Element> | undefined;
        const el = store?.get(ik) ?? null;
        if (!el || !el.isConnected) return null;
        return el;
      },
      { sk: storageKey!, ik: itemKey! },
    );
    const element = handle.asElement() as ElementHandle<Element> | null;
    if (!element) {
      await handle.dispose().catch(() => {});
      fail(
        'STALE_REF',
        `Element ref "${entry.ref}" is detached from the document. Read browser_snapshot to refresh refs.`,
      );
    }
    const box = await element.boundingBox().catch(() => null);
    const center =
      box && (box.width > 0 || box.height > 0)
        ? {
            x: Math.round((box.x + box.width / 2) * 100) / 100,
            y: Math.round((box.y + box.height / 2) * 100) / 100,
          }
        : undefined;
    return {
      entry,
      element,
      ...(center ? { center } : {}),
    };
  }
}
