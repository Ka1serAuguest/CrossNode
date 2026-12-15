import {
  buildVisualCursorUpdateScript, buildVisualCursorDismissScript,
  buildVisualCursorHideForScreenshotScript, buildVisualCursorRestoreAfterScreenshotScript,
  shouldUseFastCursor, type BrowserVisualStepInput,
  actionVisual, buildLocatedVisualCursorScript, type BrowserVisualTargetBox,
} from './browser-visual-overlay.ts';
import { open, realpath, lstat, mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { VIEWPORT_PRESETS, type BrowserEmulateInput, ownerUploadPayload, resolveUploadPaths, type UploadContext } from './browser-actions.ts';
import type { BrowserAttention, BrowserSendConfirmation, WebAiHubSiteKey, WebAiRecipe, BrowserUploadProgress } from '../../contracts/src/browser-target.ts';
import type { StageFiles } from './browser-live.ts';
import { webAiRecipe } from './browser-web-ai-hub.ts';
import { snapshotPriorityScript } from './browser-snapshot-priority.ts';
import { spawnSync } from 'node:child_process';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { diffArrays } from 'diff';
import { CrossnodeError, id as idSchema } from '../../contracts/src/index.ts';
import { markRequestRejected } from '../../contracts/src/request-outcome.ts';
import type { BrowserActionStepInput, BrowserBatchStepOutcome, BrowserEvalInput, BrowserEvalResult, BrowserScreenshotOptions } from './browser-actions.ts';
import type { BrowserAxElement } from './browser-ax.ts';
import { AGENT_LEASE_MS, type BrowserActor, type BrowserLiveFrame, type BrowserLiveState } from './browser-live.ts';
import { publicBrowserTarget } from './browser-network.ts';
import { sanitizeDiagnosticUrl, sanitizeDownloadFilename, sanitizeEmbeddedUrls, sanitizeText, type BrowserDownloadEntry } from './browser-observer.ts';
import type { Files } from '../../p0-host/src/files.ts';
import { maxAttachmentBytes, maxRpcAttachmentBytes } from './artifacts.ts';
import type { BrowserDiagnosticsSummary, BrowserPendingDialog } from './browser-observer.ts';

const OWNER_LEASE_MS = 30_000;
const AUTOMATIC_OWNER_IDLE_MS = 2_500;
const MAX_EVAL_JSON_BYTES = 64 * 1024;
const MAX_SCREENSHOT_BYTES = 1024 * 1024;
const MAX_BRIDGE_RESPONSE_BYTES = 16 * 1024 * 1024;

function fail(code: string, message: string): never {
  const error = new CrossnodeError(code, message);
  if (code !== 'BROWSER_EFFECT_UNKNOWN') markRequestRejected(error);
  throw error;
}

export function verifyBridgeToken(expected: string, actual: string): boolean {
  if (!expected || !actual) return false;
  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(actual, 'utf8');
  if (expectedBuf.length !== actualBuf.length) {
    // Perform a dummy constant-time comparison so timing doesn't leak length cheaply.
    timingSafeEqual(expectedBuf, expectedBuf);
    return false;
  }
  return timingSafeEqual(expectedBuf, actualBuf);
}

export type NativeComActionStepInput = Omit<BrowserActionStepInput, 'action'> & {
  action: BrowserActionStepInput['action'] | 'focus' | 'clear' | 'wait';
};

export type NativeComInputAction =
  | {
      kind: 'click' | 'dblclick' | 'rightclick';
      x: number;
      y: number;
      button?: 'left' | 'right' | 'middle';
      click_count?: number;
      modifiers?: number;
    }
  | {
      kind: 'hover';
      x: number;
      y: number;
      modifiers?: number;
    }
  | {
      kind: 'drag';
      from_x: number;
      from_y: number;
      to_x: number;
      to_y: number;
      steps?: number;
      modifiers?: number;
    }
  | {
      kind: 'wheel';
      x: number;
      y: number;
      delta_x: number;
      delta_y: number;
      modifiers?: number;
    }
  | {
      kind: 'insert_text';
      text: string;
    }
  | {
      kind: 'key';
      key: string;
      code?: string;
      text?: string;
      windows_virtual_key_code?: number;
      modifiers?: number;
    };

export type NativeComKeyInputAction = Extract<NativeComInputAction, { kind: 'key' }>;

export function modifiersToBitmask(modifiers?: readonly string[]): number {
  if (!modifiers?.length) return 0;
  let mask = 0;
  for (const mod of modifiers) {
    const low = mod.trim().toLowerCase();
    if (low === 'alt') mask |= 1;
    else if (low === 'control' || low === 'ctrl') mask |= 2;
    else if (low === 'meta' || low === 'cmd' || low === 'command') mask |= 4;
    else if (low === 'shift') mask |= 8;
  }
  return mask;
}

const PUNCTUATION_KEY_MAP: Record<string, { code: string; vk: number }> = {
  ',': { code: 'Comma', vk: 188 },
  '.': { code: 'Period', vk: 190 },
  '/': { code: 'Slash', vk: 191 },
  ';': { code: 'Semicolon', vk: 186 },
  "'": { code: 'Quote', vk: 222 },
  '[': { code: 'BracketLeft', vk: 219 },
  ']': { code: 'BracketRight', vk: 221 },
  '\\': { code: 'Backslash', vk: 220 },
  '-': { code: 'Minus', vk: 189 },
  '=': { code: 'Equal', vk: 187 },
  '`': { code: 'Backquote', vk: 192 },
};

const SPECIAL_KEY_MAP: Record<string, { key: string; code: string; vk: number; text?: string }> = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Esc: { key: 'Escape', code: 'Escape', vk: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  Insert: { key: 'Insert', code: 'Insert', vk: 45 },
  Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', vk: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
};

export function parsePressChordToKeyAction(
  raw: string,
  extraModifiers?: readonly string[],
): NativeComKeyInputAction {
  let modMask = modifiersToBitmask(extraModifiers);
  let remaining = raw || 'Enter';
  while (true) {
    const plusIdx = remaining.indexOf('+');
    if (plusIdx <= 0 || plusIdx === remaining.length - 1) break;
    const prefix = remaining.slice(0, plusIdx).trim().toLowerCase();
    let bit = 0;
    if (prefix === 'alt') bit = 1;
    else if (prefix === 'control' || prefix === 'ctrl') bit = 2;
    else if (prefix === 'meta' || prefix === 'cmd' || prefix === 'command') bit = 4;
    else if (prefix === 'shift') bit = 8;
    else break;
    modMask |= bit;
    remaining = remaining.slice(plusIdx + 1);
  }

  const printableTextAllowed = (modMask & (1 | 2 | 4)) === 0;
  const special = SPECIAL_KEY_MAP[remaining];
  if (special) {
    return {
      kind: 'key',
      key: special.key,
      code: special.code,
      windows_virtual_key_code: special.vk,
      ...(special.text && printableTextAllowed ? { text: special.text } : {}),
      ...(modMask > 0 ? { modifiers: modMask } : {}),
    };
  }

  const fKeyMatch = /^F([1-9]|1[0-2])$/.exec(remaining);
  if (fKeyMatch) {
    const fnNum = Number(fKeyMatch[1]);
    return {
      kind: 'key',
      key: remaining,
      code: remaining,
      windows_virtual_key_code: 111 + fnNum,
      ...(modMask > 0 ? { modifiers: modMask } : {}),
    };
  }

  if (remaining.length === 1) {
    const ch = remaining;
    if (/^[a-zA-Z]$/.test(ch)) {
      const upper = ch.toUpperCase();
      const keyVal = (modMask & 8) !== 0 ? upper : ch;
      return {
        kind: 'key',
        key: keyVal,
        code: `Key${upper}`,
        windows_virtual_key_code: upper.charCodeAt(0),
        ...(printableTextAllowed ? { text: keyVal } : {}),
        ...(modMask > 0 ? { modifiers: modMask } : {}),
      };
    }
    if (/^[0-9]$/.test(ch)) {
      return {
        kind: 'key',
        key: ch,
        code: `Digit${ch}`,
        windows_virtual_key_code: ch.charCodeAt(0),
        ...(printableTextAllowed ? { text: ch } : {}),
        ...(modMask > 0 ? { modifiers: modMask } : {}),
      };
    }
    const punct = PUNCTUATION_KEY_MAP[ch];
    if (punct) {
      return {
        kind: 'key',
        key: ch,
        code: punct.code,
        windows_virtual_key_code: punct.vk,
        ...(printableTextAllowed ? { text: ch } : {}),
        ...(modMask > 0 ? { modifiers: modMask } : {}),
      };
    }
    return {
      kind: 'key',
      key: ch,
      ...(printableTextAllowed ? { text: ch } : {}),
      ...(modMask > 0 ? { modifiers: modMask } : {}),
    };
  }

  return {
    kind: 'key',
    key: remaining,
    code: remaining,
    ...(modMask > 0 ? { modifiers: modMask } : {}),
  };
}

export interface NativeComBridgeState {
  url: string;
  title: string;
  can_go_back: boolean;
  can_go_forward: boolean;
  loading: boolean;
  popup_open: boolean;
  pending_dialog?: BrowserPendingDialog | null;
  document_id?: number;
  dialog_popup?: boolean;
  popup_url: string;
}

export interface NativeComScreenshotResult {
  bytes: Buffer;
  mime_type: 'image/png' | 'image/jpeg';
  compressed: boolean;
}

export interface NativeComSnapshotOptions {
  detail?: 'compact' | 'full';
  selector?: string;
  max_text_chars?: number;
  max_elements?: number;
  priority_selectors?: string[];
  diff?: boolean;
  include_hidden?: boolean;
  som_annotate?: boolean;
}

export interface NativeComSnapshotData {
  snapshot_id: number;
  doc_epoch: number;
  url: string;
  title: string;
  tree: string;
  tree_truncated: boolean;
  diff_applied: boolean;
  diff_base_snapshot_id?: number;
  elements: BrowserAxElement[];
  elements_truncated: boolean;
  text: string;
  text_truncated: boolean;
  viewport: { width: number; height: number };
}

export interface NativeComDriverOptions {
  browserId: string;
  projectId: string;
  origin: string;
  displayOrigin?: string;
  nativeUrl: string;
  token: string;
  width: number;
  height: number;
  record?: (kind: string, data: unknown) => void;
}

function truncateUtf8(str: string, maxBytes: number): string {
  const buf = Buffer.from(str, 'utf8');
  if (buf.byteLength <= maxBytes) return str;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

interface StagedDownload {
  popup?: boolean;
  id: string;
  seq: number;
  path: string;
  filename: string;
  url: string;
  at: number;
  total_bytes: number;
  state: 'completed' | 'failed';
}
interface NativeDiagnostics {
  failed_requests: { seq: number; method: string; url: string; status: number; status_text: string; at: number }[];
  downloads: StagedDownload[];
  active?: string[];
  next_seq: number;
}
interface PageDiagnostic { seq: number; message?: string; text?: string; at: number }
interface PageDiagnostics {
  documentId: string;
  console_errors: PageDiagnostic[];
  page_errors: PageDiagnostic[];
}

type DiagnosticKind = 'console_errors' | 'page_errors' | 'failed_requests' | 'downloads';
type DiagnosticEntry<K extends DiagnosticKind> = NonNullable<BrowserDiagnosticsSummary[K]>[number];

function diagnosticTime(at: number) {
  const date = new Date(at);
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString();
}

function parseEvalJsonResult(resultJson: string): unknown {
  if (!resultJson || resultJson === 'null') return null;
  if (resultJson === 'undefined') return undefined;
  try {
    return JSON.parse(resultJson);
  } catch {
    return resultJson;
  }
}

/** Builds a self-contained in-page DOM + ARIA + open Shadow DOM tree walker. */
function buildSnapshotScript(options: {
  selector?: string;
  maxTextChars: number;
  maxElements: number;
  prioritySelectors?: string[];
  includeHidden: boolean;
  docEpoch: number;
}): string {
  const cfg = JSON.stringify({
    selector: options.selector ?? null,
    maxTextChars: options.maxTextChars,
    maxElements: options.maxElements,
    prioritySelectors: options.prioritySelectors ?? [],
    includeHidden: options.includeHidden,
    docEpoch: options.docEpoch,
  });
  return `(() => {
    const cfg = ${cfg};
    const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK', 'HEAD']);
    const INTERACTIVE_ROLES = new Set([
      'button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio',
      'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option',
      'slider', 'spinbutton', 'listbox', 'treeitem'
    ]);

    function cleanText(s, maxLen) {
      const collapsed = String(s || '').replace(/\\s+/g, ' ').trim();
      if (!maxLen || collapsed.length <= maxLen) return collapsed;
      return collapsed.slice(0, maxLen - 1) + '…';
    }

    function isInternalOverlay(el) {
      return el instanceof Element && (
        el.getAttribute('data-crossnode-agent-cursor') === '1' ||
        el.getAttribute('data-crossnode-som') === '1'
      );
    }

    function queryDeep(sel, root) {
      try {
        const direct = root.querySelector(sel);
        if (direct && !isInternalOverlay(direct)) return direct;
      } catch { /* ignore invalid selector */ }
      const stack = [root];
      while (stack.length) {
        const cur = stack.pop();
        const children = cur.children || [];
        for (let i = children.length - 1; i >= 0; i--) {
          const child = children[i];
          if (isInternalOverlay(child)) continue;
          if (child.shadowRoot) {
            try {
              const hit = child.shadowRoot.querySelector(sel);
              if (hit && !isInternalOverlay(hit)) return hit;
            } catch { /* ignore */ }
            stack.push(child.shadowRoot);
          }
          stack.push(child);
        }
      }
      return null;
    }

    function isVisible(el) {
      if (isInternalOverlay(el)) return false;
      if (cfg.includeHidden) return true;
      if (!(el instanceof Element)) return false;
      if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return false;
      let style;
      try { style = getComputedStyle(el); } catch { return true; }
      if (!style) return true;
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
      if (Number(style.opacity) === 0 && !el.matches('input, textarea, select, button, a')) return false;
      return true;
    }

    function implicitRole(el) {
      const explicit = (el.getAttribute('role') || '').trim().toLowerCase().split(/\\s+/)[0];
      if (explicit) return explicit;
      const tag = el.tagName.toLowerCase();
      if (tag === 'a' && el.hasAttribute('href')) return 'link';
      if (tag === 'button' || tag === 'summary') return 'button';
      if (tag === 'textarea') return 'textbox';
      if (tag === 'select') return el.multiple ? 'listbox' : 'combobox';
      if (tag === 'option') return 'option';
      if (tag === 'img') return 'img';
      if (tag === 'nav') return 'navigation';
      if (tag === 'main') return 'main';
      if (tag === 'header') return 'banner';
      if (tag === 'footer') return 'contentinfo';
      if (tag === 'form') return 'form';
      if (tag === 'article') return 'article';
      if (tag === 'section') return 'region';
      if (/^h[1-6]$/.test(tag)) return 'heading';
      if (tag === 'input') {
        const t = (el.getAttribute('type') || 'text').toLowerCase();
        if (t === 'checkbox') return 'checkbox';
        if (t === 'radio') return 'radio';
        if (t === 'button' || t === 'submit' || t === 'reset') return 'button';
        if (t === 'search') return 'searchbox';
        if (t === 'range') return 'slider';
        if (t === 'number') return 'spinbutton';
        if (t === 'hidden') return 'none';
        return 'textbox';
      }
      if (el instanceof HTMLElement && el.isContentEditable) return 'textbox';
      return 'generic';
    }

    function isInteractive(el, role) {
      if (INTERACTIVE_ROLES.has(role)) return true;
      if (el instanceof HTMLElement && el.isContentEditable) return true;
      const tag = el.tagName.toLowerCase();
      if (tag === 'button' || tag === 'textarea' || tag === 'select' || tag === 'summary') return true;
      if (tag === 'a' && el.hasAttribute('href')) return true;
      if (tag === 'input' && (el.getAttribute('type') || '').toLowerCase() !== 'hidden') return true;
      const tabIdx = el.getAttribute('tabindex');
      if (tabIdx !== null && tabIdx !== '-1' && !Number.isNaN(Number(tabIdx))) return true;
      if (el.hasAttribute('onclick')) return true;
      return false;
    }

    function accessibleName(el, role) {
      const ariaLabel = el.getAttribute('aria-label');
      if (ariaLabel && ariaLabel.trim()) return cleanText(ariaLabel, 200);
      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        const parts = labelledBy.trim().split(/\\s+/).map(id => {
          const target = document.getElementById(id);
          return target ? (target.innerText || target.textContent || '') : '';
        }).filter(Boolean);
        if (parts.length) return cleanText(parts.join(' '), 200);
      }
      if (el.id) {
        try {
          const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
          if (lbl) {
            const t = cleanText(lbl.innerText || lbl.textContent || '', 200);
            if (t) return t;
          }
        } catch { /* ignore */ }
      }
      const parentLabel = el.closest && el.closest('label');
      if (parentLabel && parentLabel !== el) {
        const cloneText = cleanText(parentLabel.innerText || parentLabel.textContent || '', 200);
        if (cloneText) return cloneText;
      }
      const placeholder = el.getAttribute('placeholder');
      if (placeholder && placeholder.trim()) return cleanText(placeholder, 200);
      const alt = el.getAttribute('alt');
      if (alt && alt.trim()) return cleanText(alt, 200);
      const title = el.getAttribute('title');
      if (title && title.trim()) return cleanText(title, 200);
      if (role === 'button' && el.tagName === 'INPUT') {
        const v = el.value;
        if (v) return cleanText(v, 200);
      }
      if (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && el.tagName !== 'SELECT') {
        const txt = cleanText(el.innerText || el.textContent || '', 200);
        if (txt) return txt;
      }
      return '';
    }

    const rootEl = cfg.selector ? queryDeep(cfg.selector, document) : (document.body || document.documentElement);
    if (!rootEl) {
      return {
        url: location.href,
        title: document.title || '',
        tree: '',
        tree_truncated: false,
        elements: [],
        elements_truncated: false,
        text: '',
        text_truncated: false,
        viewport: { width: window.innerWidth || 0, height: window.innerHeight || 0 }
      };
    }

    const refMap = Object.create(null);
    const refBoxes = [];
    const elements = [];
    let elementsTruncated = false;
    const treeLines = [];
    const maxTreeLines = Math.max(80, cfg.maxElements * 5);
    let treeTruncated = false;
    let refCounter = 0;

    function pushTreeLine(depth, line, hasRef = false) {
      // Leave space for refs even when a long sidebar fills the text budget.
      const reserved = pinned.size && !hasRef ? cfg.maxElements - elements.length : 0;
      if (treeLines.length >= maxTreeLines - reserved) {
        treeTruncated = true;
        return;
      }
      const indent = '  '.repeat(Math.min(depth, 10));
      treeLines.push(indent + line);
    }

    const pinned = (${snapshotPriorityScript})(rootEl, cfg.prioritySelectors);
    const regularBudget = Math.max(0, cfg.maxElements - pinned.size);
    let regularCount = 0;
    function walk(node, depth) {
      if (!node || depth > 40) return;
      if (node.nodeType === 1) {
        const el = node;
        if (SKIP_TAGS.has(el.tagName)) return;
        if (isInternalOverlay(el)) return;
        if (!isVisible(el)) return;
        const role = implicitRole(el);
        const interactive = isInteractive(el, role);
        const isLandmark = role === 'heading' || role === 'navigation' || role === 'main' || role === 'form' || role === 'dialog';
        let ref = null;
        if (interactive) {
          const rect = el.getBoundingClientRect();
          const hasBox = rect.width > 0 && rect.height > 0;
          if (hasBox || cfg.includeHidden || el.tagName === 'OPTION') {
            const priority = pinned.has(el);
            if (elements.length < cfg.maxElements && (priority || regularCount < regularBudget)) {
              if (!priority) regularCount++;
              ref = 'e' + (++refCounter);
              refMap[ref] = el;
              if (hasBox) {
                refBoxes.push({
                  ref,
                  x: Math.round(rect.left * 100) / 100,
                  y: Math.round(rect.top * 100) / 100,
                  width: Math.round(rect.width * 100) / 100,
                  height: Math.round(rect.height * 100) / 100,
                });
              }
              const name = accessibleName(el, role);
              const tag = el.tagName.toLowerCase();
              const inputType = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : null;
              let value;
              if (tag === 'input' && inputType !== 'password' && inputType !== 'checkbox' && inputType !== 'radio') {
                value = cleanText(el.value || '', 200);
              } else if (tag === 'textarea') {
                value = cleanText(el.value || '', 200);
              } else if (tag === 'select') {
                value = cleanText(el.value || '', 200);
              } else if (el instanceof HTMLElement && el.isContentEditable) {
                value = cleanText(el.innerText || el.textContent || '', 200);
              }
              const disabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');
              let checked;
              if (tag === 'input' && (inputType === 'checkbox' || inputType === 'radio')) {
                checked = Boolean(el.checked);
              } else if (el.hasAttribute('aria-checked')) {
                const ac = el.getAttribute('aria-checked');
                checked = ac === 'true' ? true : ac === 'mixed' ? 'mixed' : false;
              }
              const expAttr = el.getAttribute('aria-expanded');
              const expanded = expAttr === 'true' ? true : expAttr === 'false' ? false : undefined;
              const entry = {
                ref,
                tag,
                role,
                id: el.id || null,
                name: name || el.getAttribute('name') || null,
                text: name || cleanText(el.innerText || el.textContent || '', 120),
                type: inputType,
              };
              if (value !== undefined && value !== '') entry.value = value;
              if (disabled) entry.disabled = true;
              if (checked !== undefined) entry.checked = checked;
              if (expanded !== undefined) entry.expanded = expanded;
              elements.push(entry);

              const flags = [];
              if (disabled) flags.push('disabled');
              if (checked === true) flags.push('checked');
              else if (checked === 'mixed') flags.push('mixed');
              if (expanded === true) flags.push('expanded');
              const valPart = value ? ' value=' + JSON.stringify(value) : '';
              const flagPart = flags.length ? ' (' + flags.join(', ') + ')' : '';
              pushTreeLine(depth, '- ' + role + (name ? ' ' + JSON.stringify(name) : '') + ' [ref=' + ref + ']' + valPart + flagPart, true);
            } else {
              elementsTruncated = true;
            }
          }
        } else if (isLandmark) {
          const name = accessibleName(el, role);
          if (name || role !== 'region') {
            pushTreeLine(depth, '- ' + role + (name ? ' ' + JSON.stringify(name) : ''));
          }
        }
        const nextDepth = (interactive || isLandmark) ? depth + 1 : depth;
        if (el.shadowRoot) {
          const shadowKids = el.shadowRoot.childNodes;
          for (let i = 0; i < shadowKids.length; i++) walk(shadowKids[i], nextDepth);
        }
        if (el.tagName === 'IFRAME') {
          try {
            const doc = el.contentDocument;
            if (doc && doc.body) walk(doc.body, nextDepth);
          } catch { /* cross-origin iframe */ }
        }
        const kids = el.childNodes;
        for (let i = 0; i < kids.length; i++) walk(kids[i], nextDepth);
      } else if (node.nodeType === 3) {
        const txt = cleanText(node.nodeValue || '', 160);
        if (txt && txt.length >= 2) {
          const parent = node.parentElement;
          const pRole = parent ? implicitRole(parent) : '';
          if (!parent || (!isInteractive(parent, pRole) && pRole !== 'heading')) {
            pushTreeLine(depth, '- text ' + JSON.stringify(txt));
          }
        }
      }
    }

    walk(rootEl, 0);

    window.__crossnodeRefs = { epoch: cfg.docEpoch, map: refMap };
    window.__crossnodeRefBoxes = refBoxes;

    function collectVisibleText(node, chunks) {
      if (!node) return;
      if (node.nodeType === 3) {
        const t = (node.nodeValue || '').replace(/\\s+/g, ' ').trim();
        if (t) chunks.push(t);
        return;
      }
      if (node.nodeType !== 1) return;
      if (SKIP_TAGS.has(node.tagName)) return;
      if (isInternalOverlay(node)) return;
      if (!isVisible(node)) return;
      if (node.shadowRoot) {
        for (let i = 0; i < node.shadowRoot.childNodes.length; i++) {
          collectVisibleText(node.shadowRoot.childNodes[i], chunks);
        }
      }
      for (let i = 0; i < node.childNodes.length; i++) {
        collectVisibleText(node.childNodes[i], chunks);
      }
    }

    const textChunks = [];
    collectVisibleText(rootEl, textChunks);
    const fullText = textChunks.join('\\n').trim();
    const textTruncated = fullText.length > cfg.maxTextChars;
    const text = textTruncated ? fullText.slice(0, cfg.maxTextChars) : fullText;

    return {
      url: location.href,
      title: document.title || '',
      tree: treeLines.join('\\n'),
      tree_truncated: treeTruncated,
      elements,
      elements_truncated: elementsTruncated,
      text,
      text_truncated: textTruncated,
      viewport: { width: window.innerWidth || 0, height: window.innerHeight || 0 }
    };
  })()`;
}

function buildSomOverlayScript(enable: boolean): string {
  if (!enable) {
    return `(() => {
      document.querySelectorAll('[data-crossnode-som="1"]').forEach(el => el.remove());
      return true;
    })()`;
  }
  return `(() => {
    document.querySelectorAll('[data-crossnode-som="1"]').forEach(el => el.remove());
    const boxes = Array.isArray(window.__crossnodeRefBoxes) ? window.__crossnodeRefBoxes : [];
    const layer = document.createElement('div');
    layer.setAttribute('aria-hidden', 'true');
    layer.setAttribute('data-crossnode-som', '1');
    layer.style.cssText = 'all:initial;position:absolute;left:0;top:0;pointer-events:none;z-index:2147483647';
    const shadow = layer.attachShadow({ mode: 'closed' });
    for (const mark of boxes) {
      if (!mark || mark.width <= 0 || mark.height <= 0) continue;
      const badge = document.createElement('span');
      badge.textContent = String(mark.ref || '');
      badge.style.cssText = 'position:absolute;background:#111;color:#fff700;border:1px solid white;border-radius:3px;padding:1px 3px;font:bold 12px/14px monospace';
      badge.style.left = Math.max(0, mark.x + window.scrollX) + 'px';
      badge.style.top = Math.max(0, mark.y + window.scrollY) + 'px';
      shadow.append(badge);
    }
    (document.documentElement || document.body)?.append(layer);
    return boxes.length;
  })()`;
}

/** Fast in-page locator script resolving ref/selector/activeElement to CSS viewport center coordinates. */
type InputTarget = {
  point?: { x: number; y: number };
  ref?: string;
  selector?: string;
  allowActiveElement?: boolean;
};
function uploadTargetScript(step: NativeComActionStepInput, inspect: boolean, origin: string) {
  const { ref, selector, point } = step;
  const mode = step.action === 'drop_files' ? 'drop' : step.upload_mode ?? 'auto';
  return `(() => {
    const {ref, selector, point, mode, inspect, origin} = ${JSON.stringify({ ref, selector, point, mode, inspect, origin })};
    if (location.origin !== origin) return null;
    function deep(root, selector) {
      const matches = [...root.querySelectorAll(selector)];
      for (const child of root.querySelectorAll('*'))
        if (child.shadowRoot) matches.push(...deep(child.shadowRoot, selector));
      return matches;
    }
    const input = 'input[type=file]';
    const unique = list => list.length === 1 ? list[0] : null;
    let el;
    if (ref) el = window.__crossnodeRefs?.map?.[ref];
    else if (point) {
      el = document.elementFromPoint(point.x, point.y);
      while (el?.shadowRoot) {
        const child = el.shadowRoot.elementFromPoint(point.x, point.y);
        if (!child || child === el) break;
        el = child;
      }
    } else if (selector) el = deep(document, selector)[0];
    else el = ['drop','paste'].includes(mode) ? document.body : unique(deep(document, input)) || document.body;
    if (!el?.isConnected) return null;
    const label = el.closest('label');
    let file = el.matches(input) ? el : label?.control?.matches(input) ? label.control : unique(deep(el, input));
    if (!file && el.parentElement && el !== document.body)
      file = unique([...el.parentElement.children].filter(n => n.matches(input)));
    const button = el.closest('button,[role=button],label,input[type=button]');
    const editor = el.isContentEditable || el.matches('textarea,input[type=text],input:not([type])');
    const chosen = mode !== 'auto' ? mode : file ? 'input' : button ? 'file_chooser' : editor ? 'paste' : 'drop';
    const target = chosen === 'input' ? file : chosen === 'file_chooser' ? button || el : el;
    if (!target || !inspect) return target;
    if (chosen === 'file_chooser') target.scrollIntoView({block:'center',inline:'center'});
    const rect = target.getBoundingClientRect();
    return {mode: chosen, rect: {left:rect.left,top:rect.top,width:rect.width,height:rect.height,radius:parseFloat(getComputedStyle(target).borderRadius)||0}, x: rect.left + rect.width/2, y: rect.top + rect.height/2};
  })()`;
}

const DEEP_QUERY_SCRIPT = `    function isInternalOverlay(el) {
      return el instanceof Element && (
        el.getAttribute('data-crossnode-agent-cursor') === '1' ||
        el.getAttribute('data-crossnode-som') === '1'
      );
    }
    function queryAllDeep(selector) {
      const out = [];
      const seen = new Set();
      function visit(root) {
        try {
          const list = root.querySelectorAll(selector);
          for (const el of list) {
            if (!seen.has(el) && !isInternalOverlay(el)) { seen.add(el); out.push(el); }
          }
        } catch { /* ignore */ }
        const nodes = root.querySelectorAll ? root.querySelectorAll('*') : [];
        for (const n of nodes) {
          if (isInternalOverlay(n)) continue;
          if (n.shadowRoot) visit(n.shadowRoot);
        }
      }
      visit(document);
      return out;
    }
    function isElVisible(el) {
      if (!(el instanceof Element) || !el.isConnected || isInternalOverlay(el)) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    }
`;

function buildLocateTargetScript(spec: InputTarget): string {
  if (spec.point) {
    const { x, y } = spec.point;
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      fail('INVALID_REQUEST', 'Point coordinates must be finite numbers.');
    }
    return JSON.stringify({ ok: true, x, y, alreadyFocused: false });
  }
  const payload = JSON.stringify({
    ref: spec.ref ?? null,
    selector: spec.selector ?? null,
    allowActiveElement: Boolean(spec.allowActiveElement),
  });
  return `(() => {
    const spec = ${payload};
    ${DEEP_QUERY_SCRIPT}
    function viewportCenter(el) {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const vw = window.innerWidth || document.documentElement.clientWidth || 1;
      const vh = window.innerHeight || document.documentElement.clientHeight || 1;
      const left = Math.max(0, rect.left);
      const right = Math.min(vw, rect.right);
      const top = Math.max(0, rect.top);
      const bottom = Math.min(vh, rect.bottom);
      const x = right > left ? (left + right) / 2 : rect.left + rect.width / 2;
      const y = bottom > top ? (top + bottom) / 2 : rect.top + rect.height / 2;
      return {
        x: Math.round(x * 100) / 100,
        y: Math.round(y * 100) / 100,
      };
    }

    let el = null;
    let alreadyFocused = false;
    if (spec.ref) {
      el = window.__crossnodeRefs && window.__crossnodeRefs.map ? window.__crossnodeRefs.map[spec.ref] : null;
      if (!el || !el.isConnected) {
        return { ok: false, code: 'ELEMENT_NOT_ACTIONABLE', message: 'Element ref "' + spec.ref + '" is missing or detached. Call browser_snapshot to refresh refs.' };
      }
    } else if (spec.selector) {
      const matches = queryAllDeep(spec.selector);
      if (!matches.length) {
        return { ok: false, code: 'ELEMENT_NOT_ACTIONABLE', message: 'No element matched selector: ' + spec.selector };
      }
      el = matches.find(isElVisible) || matches[0];
    } else if (spec.allowActiveElement) {
      el = document.activeElement;
      if (!el || el === document.body || el === document.documentElement) {
        return { ok: false, code: 'INVALID_REQUEST', message: 'Provide ref or selector, or focus an input before typing.' };
      }
      alreadyFocused = true;
    } else {
      return { ok: false, code: 'INVALID_REQUEST', message: 'Provide ref, selector, or point {x, y}.' };
    }

    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') {
      return { ok: false, code: 'ELEMENT_NOT_ACTIONABLE', message: 'Target element is hidden and not actionable.' };
    }
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    }
    const center = viewportCenter(el);
    if (!center) {
      return { ok: false, code: 'ELEMENT_NOT_ACTIONABLE', message: 'Target element has no visible bounding box.' };
    }
    const r = el.getBoundingClientRect();
    const targetLabel = (el.getAttribute('aria-label') || (el.matches('button,a,[role=button]') && el.textContent) || '').trim().slice(0,12);
    return { ok: true, x: center.x, y: center.y, alreadyFocused, targetLabel,
      rect: {left:r.left, top:r.top, width:r.width, height:r.height, radius:parseFloat(st.borderRadius)||0} };
  })()`;
}

/** Builds a self-contained in-page action runner piercing open Shadow DOM and supporting React/Vue & contenteditable editors. */
function buildActionScript(step: NativeComActionStepInput): string {
  const payload = JSON.stringify(step);
  return `(() => {
    const step = ${payload};
    const mods = new Set(Array.isArray(step.modifiers) ? step.modifiers : []);
    const modFlags = {
      ctrlKey: mods.has('Control'),
      altKey: mods.has('Alt'),
      shiftKey: mods.has('Shift'),
      metaKey: mods.has('Meta'),
    };

    function isInternalOverlay(el) {
      return el instanceof Element && (
        el.getAttribute('data-crossnode-agent-cursor') === '1' ||
        el.getAttribute('data-crossnode-som') === '1'
      );
    }

    function queryAllDeep(selector) {
      const out = [];
      const seen = new Set();
      function visit(root) {
        try {
          const list = root.querySelectorAll(selector);
          for (const el of list) {
            if (!seen.has(el) && !isInternalOverlay(el)) { seen.add(el); out.push(el); }
          }
        } catch { /* ignore */ }
        const nodes = root.querySelectorAll ? root.querySelectorAll('*') : [];
        for (const n of nodes) {
          if (isInternalOverlay(n)) continue;
          if (n.shadowRoot) visit(n.shadowRoot);
        }
      }
      visit(document);
      return out;
    }

    function isElVisible(el) {
      if (!(el instanceof Element)) return false;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 && rect.height <= 0) return false;
      const st = getComputedStyle(el);
      return st.display !== 'none' && st.visibility !== 'hidden';
    }

    function elementFromPointDeep(x, y) {
      let el = document.elementFromPoint(x, y);
      let guard = 0;
      while (el && el.shadowRoot && guard++ < 16) {
        const inner = el.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === el) break;
        el = inner;
      }
      return el;
    }

    function resolveTarget(spec) {
      if (spec.ref) {
        const el = window.__crossnodeRefs && window.__crossnodeRefs.map ? window.__crossnodeRefs.map[spec.ref] : null;
        if (!el || !el.isConnected) {
          return { ok: false, code: 'ELEMENT_NOT_ACTIONABLE', message: 'Element ref "' + spec.ref + '" is missing or detached. Call browser_snapshot to refresh refs.' };
        }
        return { ok: true, el };
      }
      if (spec.selector) {
        let matches = queryAllDeep(spec.selector);
        if (!matches.length) {
          return { ok: false, code: 'ELEMENT_NOT_ACTIONABLE', message: 'No element matched selector: ' + spec.selector };
        }
        const visible = matches.filter(isElVisible);
        const chosen = visible[0] || matches[0];
        return { ok: true, el: chosen };
      }
      if (spec.point && typeof spec.point.x === 'number' && typeof spec.point.y === 'number') {
        const el = elementFromPointDeep(spec.point.x, spec.point.y);
        return { ok: true, el: el || document.body || document.documentElement, point: spec.point };
      }
      return { ok: false, code: 'INVALID_REQUEST', message: 'Provide ref, selector, or point {x, y}.' };
    }

    function targetCenter(el, point) {
      if (point) return { x: point.x, y: point.y };
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }

    function dispatchPointerMouse(el, type, x, y, button, detail) {
      const common = {
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX: x,
        clientY: y,
        button,
        buttons: type.includes('down') ? (button === 2 ? 2 : button === 1 ? 4 : 1) : 0,
        detail: detail || 1,
        ...modFlags,
      };
      if (type.startsWith('pointer') && typeof PointerEvent === 'function') {
        el.dispatchEvent(new PointerEvent(type, { ...common, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
      } else {
        el.dispatchEvent(new MouseEvent(type, common));
      }
    }

    function setNativeValue(el, value) {
      const proto = el.tagName === 'TEXTAREA'
        ? HTMLTextAreaElement.prototype
        : el.tagName === 'SELECT'
          ? HTMLSelectElement.prototype
          : HTMLInputElement.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
      if (descriptor && typeof descriptor.set === 'function') {
        descriptor.set.call(el, value);
      } else {
        el.value = value;
      }
    }

    function fireInputEvent(el, type, inputType, data) {
      try {
        el.dispatchEvent(new InputEvent(type, {
          bubbles: true,
          cancelable: type === 'beforeinput',
          composed: true,
          inputType: inputType || 'insertText',
          data: data ?? null,
        }));
      } catch {
        el.dispatchEvent(new Event(type, { bubbles: true, composed: true }));
      }
    }

    function writeEditable(el, value, replace) {
      el.focus();
      const doc = el.ownerDocument || document;
      const sel = doc.getSelection();
      if (sel) {
        const range = doc.createRange();
        range.selectNodeContents(el);
        if (!replace) range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      if (replace && value === '') {
        let deleted = false;
        try { deleted = doc.execCommand('delete', false); } catch { deleted = false; }
        if (!deleted) {
          el.textContent = '';
          fireInputEvent(el, 'input', 'deleteContentBackward', null);
        }
        return;
      }
      const lines = String(value).replace(/\\r\\n?/g, '\\n').split('\\n');
      let execOk = true;
      for (let i = 0; i < lines.length; i++) {
        if (i > 0) {
          try {
            if (!doc.execCommand('insertLineBreak', false)) execOk = false;
          } catch { execOk = false; }
        }
        if (lines[i]) {
          try {
            if (!doc.execCommand('insertText', false, lines[i])) execOk = false;
          } catch { execOk = false; }
        } else if (replace && i === 0 && lines.length === 1) {
          try { doc.execCommand('delete', false); } catch { /* ignore */ }
        }
      }
      if (!execOk) {
        fireInputEvent(el, 'beforeinput', 'insertText', value);
        if (replace) el.textContent = value;
        else el.textContent = (el.textContent || '') + value;
        fireInputEvent(el, 'input', 'insertText', value);
      }
    }

    function keyMeta(rawKey) {
      const special = {
        Enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
        Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
        Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
        Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
        Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
        Space: { key: ' ', code: 'Space', keyCode: 32 },
        ' ': { key: ' ', code: 'Space', keyCode: 32 },
        ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
        ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
        ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
        ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
        Home: { key: 'Home', code: 'Home', keyCode: 36 },
        End: { key: 'End', code: 'End', keyCode: 35 },
        PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
        PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
      };
      if (special[rawKey]) return special[rawKey];
      const upper = rawKey.length === 1 ? rawKey.toUpperCase() : rawKey;
      const code = rawKey.length === 1 && /[a-zA-Z]/.test(rawKey)
        ? 'Key' + upper
        : rawKey.length === 1 && /[0-9]/.test(rawKey)
          ? 'Digit' + rawKey
          : rawKey;
      return { key: rawKey, code, keyCode: rawKey.length === 1 ? upper.charCodeAt(0) : 0 };
    }

    const action = step.action;

    if (action === 'click' || action === 'dblclick') {
      const target = resolveTarget(step);
      if (!target.ok) return target;
      const el = target.el;
      if (el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const { x, y } = targetCenter(el, target.point);
      const btn = step.button === 'right' ? 2 : step.button === 'middle' ? 1 : 0;
      const clicks = action === 'dblclick' ? 2 : (step.click_count || 1);
      dispatchPointerMouse(el, 'pointerover', x, y, btn, 0);
      dispatchPointerMouse(el, 'pointerenter', x, y, btn, 0);
      dispatchPointerMouse(el, 'mouseover', x, y, btn, 0);
      dispatchPointerMouse(el, 'mouseenter', x, y, btn, 0);
      dispatchPointerMouse(el, 'pointermove', x, y, btn, 0);
      dispatchPointerMouse(el, 'mousemove', x, y, btn, 0);
      for (let i = 1; i <= clicks; i++) {
        dispatchPointerMouse(el, 'pointerdown', x, y, btn, i);
        dispatchPointerMouse(el, 'mousedown', x, y, btn, i);
        if (i === 1 && typeof el.focus === 'function') {
          try { el.focus({ preventScroll: true }); } catch { el.focus(); }
        }
        dispatchPointerMouse(el, 'pointerup', x, y, btn, i);
        dispatchPointerMouse(el, 'mouseup', x, y, btn, i);
        if (btn === 0) {
          if (i === 1 && typeof el.click === 'function' && !modFlags.ctrlKey && !modFlags.altKey && !modFlags.metaKey) {
            el.click();
          } else {
            dispatchPointerMouse(el, 'click', x, y, btn, i);
          }
        } else if (btn === 2) {
          dispatchPointerMouse(el, 'contextmenu', x, y, btn, i);
        } else {
          dispatchPointerMouse(el, 'auxclick', x, y, btn, i);
        }
      }
      if (action === 'dblclick') {
        dispatchPointerMouse(el, 'dblclick', x, y, btn, 2);
      }
      return { ok: true };
    }

    if (action === 'hover') {
      const target = resolveTarget(step);
      if (!target.ok) return target;
      const el = target.el;
      if (el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const { x, y } = targetCenter(el, target.point);
      dispatchPointerMouse(el, 'pointerover', x, y, 0, 0);
      dispatchPointerMouse(el, 'pointerenter', x, y, 0, 0);
      dispatchPointerMouse(el, 'mouseover', x, y, 0, 0);
      dispatchPointerMouse(el, 'mouseenter', x, y, 0, 0);
      dispatchPointerMouse(el, 'pointermove', x, y, 0, 0);
      dispatchPointerMouse(el, 'mousemove', x, y, 0, 0);
      return { ok: true };
    }

    if (action === 'focus') {
      const target = resolveTarget(step);
      if (!target.ok) return target;
      if (target.el.scrollIntoView) target.el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      if (typeof target.el.focus === 'function') target.el.focus();
      return { ok: true };
    }

    if (action === 'fill' || action === 'type' || action === 'clear') {
      let el;
      if (step.ref || step.selector || step.point) {
        const target = resolveTarget(step);
        if (!target.ok) return target;
        el = target.el;
      } else {
        el = document.activeElement;
        if (!el || el === document.body) {
          return { ok: false, code: 'INVALID_REQUEST', message: 'Provide ref or selector, or focus an input before typing.' };
        }
      }
      if (el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const rawVal = action === 'clear' ? '' : String(step.value ?? '').replace(/\\r\\n?/g, '\\n');
      const replace = action === 'fill' || action === 'clear' || Boolean(step.clear);
      const isEditable = el instanceof HTMLElement && el.isContentEditable;
      if (isEditable) {
        writeEditable(el, rawVal, replace);
        return { ok: true };
      }
      const tag = el.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') {
        if (typeof el.focus === 'function') el.focus();
        const nextVal = replace ? rawVal : (String(el.value || '') + rawVal);
        const inputType = action === 'clear' ? 'deleteContentBackward' : 'insertText';
        fireInputEvent(el, 'beforeinput', inputType, rawVal);
        setNativeValue(el, nextVal);
        fireInputEvent(el, 'input', inputType, rawVal);
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true };
      }
      return { ok: false, code: 'ELEMENT_NOT_ACTIONABLE', message: 'Target element <' + tag.toLowerCase() + '> is not an input, textarea, or contenteditable field.' };
    }

    if (action === 'press') {
      let el = document.activeElement || document.body || document.documentElement;
      if (step.ref || step.selector || step.point) {
        const target = resolveTarget(step);
        if (!target.ok) return target;
        el = target.el;
        if (typeof el.focus === 'function') el.focus();
      }
      const raw = String(step.value || 'Enter');
      const parts = raw.split('+');
      const baseKey = parts.pop() || 'Enter';
      const pressMods = { ...modFlags };
      for (const p of parts) {
        const low = p.toLowerCase();
        if (low === 'control' || low === 'ctrl') pressMods.ctrlKey = true;
        if (low === 'alt') pressMods.altKey = true;
        if (low === 'shift') pressMods.shiftKey = true;
        if (low === 'meta' || low === 'cmd' || low === 'command') pressMods.metaKey = true;
      }
      const meta = keyMeta(baseKey);
      const init = {
        key: meta.key,
        code: meta.code,
        keyCode: meta.keyCode,
        which: meta.keyCode,
        bubbles: true,
        cancelable: true,
        composed: true,
        ...pressMods,
      };
      const kd = new KeyboardEvent('keydown', init);
      const notCancelled = el.dispatchEvent(kd);
      if (meta.key === 'Enter' || meta.key.length === 1) {
        el.dispatchEvent(new KeyboardEvent('keypress', init));
      }
      el.dispatchEvent(new KeyboardEvent('keyup', init));
      if (notCancelled && meta.key === 'Enter' && !pressMods.shiftKey && !pressMods.altKey) {
        if (el.tagName === 'BUTTON' || el.tagName === 'A' || el.getAttribute('role') === 'button') {
          if (typeof el.click === 'function') el.click();
        } else if (el.tagName === 'INPUT' && el.form && typeof el.form.requestSubmit === 'function') {
          try { el.form.requestSubmit(); } catch { /* ignore */ }
        }
      }
      return { ok: true };
    }

    if (action === 'select') {
      const target = resolveTarget(step);
      if (!target.ok) return target;
      const el = target.el;
      if (el.tagName !== 'SELECT') {
        return { ok: false, code: 'ELEMENT_NOT_ACTIONABLE', message: 'Target is not a <select> element.' };
      }
      const desired = String(step.value ?? '');
      const opts = Array.from(el.options || []);
      const match = opts.find(o => o.value === desired) || opts.find(o => o.label === desired || (o.textContent || '').trim() === desired);
      if (!match) {
        return { ok: false, code: 'ELEMENT_NOT_ACTIONABLE', message: 'No matching option found for value: ' + desired };
      }
      setNativeValue(el, match.value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true };
    }

    if (action === 'check' || action === 'uncheck') {
      const target = resolveTarget(step);
      if (!target.ok) return target;
      const el = target.el;
      const desired = action === 'check';
      if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
        if (Boolean(el.checked) !== desired) {
          const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked');
          if (desc && typeof desc.set === 'function') desc.set.call(el, desired);
          else el.checked = desired;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
        return { ok: true };
      }
      const role = (el.getAttribute('role') || '').toLowerCase();
      if (role === 'checkbox' || role === 'switch' || role === 'radio') {
        const cur = el.getAttribute('aria-checked') === 'true';
        if (cur !== desired && typeof el.click === 'function') el.click();
        return { ok: true };
      }
      return { ok: false, code: 'ELEMENT_NOT_ACTIONABLE', message: 'Target is not a checkbox, radio, or switch.' };
    }

    if (action === 'scroll') {
      const dx = typeof step.delta_x === 'number' ? step.delta_x : 0;
      const dy = typeof step.delta_y === 'number' ? step.delta_y : 480;
      if (step.ref || step.selector || step.point) {
        const target = resolveTarget(step);
        if (!target.ok) return target;
        let cur = target.el;
        let scrolled = false;
        while (cur && cur !== document.documentElement) {
          const st = getComputedStyle(cur);
          const canY = cur.scrollHeight > cur.clientHeight && /(auto|scroll|overlay)/.test(st.overflowY);
          const canX = cur.scrollWidth > cur.clientWidth && /(auto|scroll|overlay)/.test(st.overflowX);
          if ((dy !== 0 && canY) || (dx !== 0 && canX)) {
            cur.scrollBy(dx, dy);
            scrolled = true;
            break;
          }
          cur = cur.parentElement;
        }
        if (!scrolled) window.scrollBy(dx, dy);
      } else {
        window.scrollBy(dx, dy);
      }
      return { ok: true };
    }

    if (action === 'drag') {
      const from = resolveTarget(step);
      if (!from.ok) return from;
      const to = resolveTarget({
        ref: step.target_ref,
        selector: step.target_selector,
        point: step.target_point,
      });
      if (!to.ok) return to;
      const start = targetCenter(from.el, from.point);
      const end = targetCenter(to.el, to.point);
      dispatchPointerMouse(from.el, 'pointerdown', start.x, start.y, 0, 1);
      dispatchPointerMouse(from.el, 'mousedown', start.x, start.y, 0, 1);
      for (let i = 1; i <= 5; i++) {
        const mx = start.x + ((end.x - start.x) * i) / 5;
        const my = start.y + ((end.y - start.y) * i) / 5;
        const over = elementFromPointDeep(mx, my) || to.el;
        dispatchPointerMouse(over, 'pointermove', mx, my, 0, 0);
        dispatchPointerMouse(over, 'mousemove', mx, my, 0, 0);
      }
      dispatchPointerMouse(to.el, 'pointerup', end.x, end.y, 0, 1);
      dispatchPointerMouse(to.el, 'mouseup', end.x, end.y, 0, 1);
      return { ok: true };
    }

    return { ok: false, code: 'UNSUPPORTED', message: 'Action "' + action + '" is not supported in Native COM mode.' };
  })()`;
}

export class NativeComDriver {
  readonly browserId: string;
  readonly projectId: string;
  readonly origin: string;
  readonly displayOrigin?: string;
  readonly embedded = true;
  private readonly host: string;
  private readonly port: number;
  private readonly token: string;
  private readonly record?: (kind: string, data: unknown) => void;

  private mode: BrowserLiveState['mode'] = 'agent';
  private controlEpoch = 1;
  private pageRevision = 1;
  private docEpoch = 1;
  private viewportEpoch = 1;
  private deviceScaleFactor = 1;
  private mobile = false;
  private dialog: BrowserPendingDialog | null = null;
  private documentId?: number;
  private dialogPopup = false;
  private verificationAttention = false;
  private pendingSendConfirmation?: BrowserSendConfirmation & { doc_epoch: number };
  private approvedSend?: { site: WebAiHubSiteKey; doc_epoch: number; prompt_preview: string; expires_at: number };
  private width: number;
  private height: number;
  private ownerId: string | null = null;
  private ownerExpires = 0;
  private automaticOwner = false;
  private agentId: string | null = null;
  private agentExpires = 0;
  private queued = 0;
  private agentLabel = 'AI';
  private leaseExpiryTimer?: ReturnType<typeof setTimeout>;

  private renewAgent() {
    this.agentExpires = Date.now() + AGENT_LEASE_MS;
    clearTimeout(this.leaseExpiryTimer);
    this.leaseExpiryTimer = setTimeout(() => {
      if (!this.agentId || this.closed || this.mode !== 'agent') return;
      if (this.queued) return this.renewAgent();
      this.agentId = null;
      this.clearDownloadGrace();
      void this.dismissVisualCursor();
      this.emitState();
    }, AGENT_LEASE_MS);
    this.leaseExpiryTimer.unref();
  }

  private url = 'about:blank';
  private title = '';
  private canGoBack = false;
  private canGoForward = false;
  private loading = false;
  private popupOpen = false;
  private popupUrl = '';
  private closed = false;
  private closePromise?: Promise<void>;

  private tail: Promise<void> = Promise.resolve();
  private stateListeners = new Set<(state: BrowserLiveState) => void>();
  private snapshotId = 0;
  private lastTreeRecord?: { snapshot_id: number; lines: string[] };
  private cursorActive = false;
  private screenshotHiding = 0;
  private cursorKeepaliveTimer?: ReturnType<typeof setInterval>;
  private cursorKeepaliveInFlight = false;
  private lastUpload?: BrowserUploadProgress;

  constructor(options: NativeComDriverOptions) {
    this.browserId = options.browserId;
    this.projectId = options.projectId;
    this.origin = options.origin;
    this.displayOrigin = options.displayOrigin;
    const parsed = new URL(options.nativeUrl);
    this.host = parsed.hostname;
    this.port = Number(parsed.port);
    this.token = options.token;
    this.width = options.width;
    this.height = options.height;
    this.record = options.record;
  }

  currentUrl(): string {
    return this.url;
  }

  isClosed(): boolean {
    return this.closed;
  }

  getDocEpoch(): number {
    return this.docEpoch;
  }

  private requireOpen(): void {
    if (this.closed) fail('BROWSER_CLOSED', 'This browser page is closed.');
  }

  private expireOwner(): void {
    if (this.mode === 'owner' && this.ownerExpires > 0 && this.ownerExpires <= Date.now()) {
      this.mode = 'agent';
      this.ownerId = null;
      this.ownerExpires = 0;
      this.automaticOwner = false;
      this.clearDownloadGrace();
      this.controlEpoch++;
      this.emitState();
    }
  }

  private emitState(): void {
    if (this.closed || !this.stateListeners.size) return;
    const current = this.state();
    for (const listener of this.stateListeners) {
      try {
        listener(current);
      } catch {
        // ignore broken listener
      }
    }
  }

  pendingDialog() { return this.dialog && { ...this.dialog }; }

  assertNoDialog() {
    if (this.dialog) fail('BROWSER_DIALOG_PENDING', 'Resolve the pending browser dialog with action "dialog" before continuing.');
  }

  async emulate(input: Omit<BrowserEmulateInput, 'color_scheme'> & { color_scheme?: BrowserEmulateInput['color_scheme'] | 'no-preference' | null }) {
    this.assertNoDialog();
    const preset = input.preset && VIEWPORT_PRESETS[input.preset];
    const width = Math.round(Math.max(240, Math.min(3840, input.width ?? preset?.width ?? this.width)));
    const height = Math.round(Math.max(240, Math.min(3840, input.height ?? preset?.height ?? this.height)));
    const device_scale_factor = Math.max(0.5, Math.min(4, input.device_scale_factor ?? preset?.device_scale_factor ?? this.deviceScaleFactor));
    const is_mobile = input.is_mobile ?? preset?.is_mobile ?? this.mobile;
    const metrics = preset || [input.width, input.height, input.device_scale_factor, input.is_mobile].some(v => v !== undefined);
    const result = await this.postBridge<{ state: NativeComBridgeState }>('/v1/emulate', {
      ...(metrics ? { width, height, device_scale_factor, is_mobile } : {}),
      color_scheme: input.color_scheme === 'system' ? null : input.color_scheme,
    });
    if (metrics) {
      this.width = width;
      this.height = height;
      this.deviceScaleFactor = device_scale_factor;
      this.mobile = is_mobile;
    }
    this.viewportEpoch++;
    this.pageRevision++;
    this.applyBridgeState(result.state);
    this.emitState();
    return this.state();
  }

  currentAttention(): BrowserAttention | undefined {
    if (this.verificationAttention) return { reason: 'human_attention_required' };
    const pending = this.pendingSendConfirmation;
    if (!pending || pending.doc_epoch !== this.docEpoch) return;
    const { confirmation_id, site, action, summary, prompt_preview, requested_at } = pending;
    return { reason: 'send_confirmation_required', confirmation_id, site, action, summary, prompt_preview, requested_at };
  }

  requestSendConfirmation(input: Omit<BrowserSendConfirmation, 'confirmation_id' | 'requested_at'> & { doc_epoch: number }) {
    this.requireOpen();
    this.assertVerified();
    const prev = this.pendingSendConfirmation;
    const prompt_preview = input.prompt_preview.slice(0, 500);
    const reuse = prev && prev.site === input.site && prev.doc_epoch === input.doc_epoch && prev.prompt_preview === prompt_preview;
    const confirmation_id = reuse ? prev.confirmation_id : 'confirm_' + randomUUID().replaceAll('-', '').slice(0, 12);
    this.pendingSendConfirmation = { ...input, confirmation_id, prompt_preview, summary: input.summary.slice(0, 240),
      requested_at: reuse ? prev.requested_at : new Date().toISOString() };
    this.clearApprovedSend();
    if (!reuse) this.record?.('send_confirmation.requested', { confirmation_id, site: input.site, action: input.action });
    this.emitState();
    return this.currentAttention() as Extract<BrowserAttention, { reason: 'send_confirmation_required' }>;
  }

  resolveSendConfirmation(confirmationId: string, decision: 'approve' | 'reject') {
    this.requireOpen();
    this.assertVerified();
    const pending = this.pendingSendConfirmation;
    if (!pending || pending.doc_epoch !== this.docEpoch || pending.confirmation_id !== confirmationId)
      fail('VERSION_CONFLICT', 'Pending send confirmation does not match or has already been resolved.');
    this.pendingSendConfirmation = undefined;
    const { site, doc_epoch, prompt_preview, confirmation_id } = pending;
    this.approvedSend = decision === 'approve' ? { site, doc_epoch, prompt_preview, expires_at: Date.now() + 300_000 } : undefined;
    this.record?.('send_confirmation.' + (decision === 'approve' ? 'approved' : 'rejected'), { confirmation_id, site });
    void this.showVisualCursor({ mode: 'thinking', label: this.agentLabel + ' 思考中…' });
    this.emitState();
    return { decision, confirmation_id, state: this.state() };
  }

  consumeApprovedSend(site: WebAiHubSiteKey, docEpoch: number, promptPreview: string) {
    const approved = this.approvedSend;
    this.clearApprovedSend();
    return Boolean(approved && approved.expires_at >= Date.now() && approved.site === site &&
      approved.doc_epoch === docEpoch && approved.prompt_preview === promptPreview);
  }

  clearApprovedSend() { this.approvedSend = undefined; }

  assertVerified() {
    if (this.verificationAttention)
      fail('BROWSER_OWNER_CONTROLLED', 'human_attention_required: complete verification in the task browser before continuing.');
  }

  async refreshAttention() {
    if (this.dialog || this.closed) return;
    const probe = await this.evalRaw<{ visible: boolean }>(`({ visible: (() => {
      if (/^(?:just a moment|attention required!.*cloudflare|security verification|请稍候|正在进行安全验证)/i.test(document.title)) return true;
      return Array.from(document.querySelectorAll('#challenge-running, #challenge-stage, #cf-challenge-running, iframe[src*="challenges.cloudflare.com"], iframe[src*="recaptcha/api2/bframe"], iframe[src*="hcaptcha.com"][src*="challenge"], [role="dialog"] iframe[title*="captcha" i]')).some(el => {
        const box = el.getBoundingClientRect(), style = getComputedStyle(el);
        return box.width > 1 && box.height > 1 && style.visibility !== 'hidden' && style.opacity !== '0';
      });
    })() })`, false, 1500).catch(() => null);
    const visible = probe?.visible;
    if (typeof visible !== 'boolean' || visible === this.verificationAttention) return;
    this.verificationAttention = visible;
    this.record?.(visible ? 'human_attention_required' : 'verification.cleared', {});
    this.emitState();
    await this.showVisualCursor({ mode: 'thinking', label: this.agentLabel });
  }

  private applyBridgeState(next: Partial<NativeComBridgeState>): void {
    let changed = false;
    if ('pending_dialog' in next) {
      const info = next.pending_dialog;
      this.dialogPopup = next.dialog_popup ?? Boolean(next.popup_open);
      this.dialog = info ? {
        ...info, id: info.id ?? this.dialog?.id ?? randomUUID(),
        opened_at: new Date(info.opened_at ?? Date.now()).toISOString(),
        message: info.message.slice(0, 1000), default_value: (info.default_value ?? '').slice(0, 500),
      } : null;
    }
    const newDocument = next.document_id !== undefined && this.documentId !== undefined && this.documentId !== next.document_id;
    this.documentId = next.document_id ?? this.documentId;
    const navigated = newDocument || (typeof next.url === 'string' && next.url.trim().length > 0 && next.url !== this.url);
    if (navigated) {
      this.url = next.url || this.url;
      this.pendingSendConfirmation = undefined;
      this.clearApprovedSend();
      this.verificationAttention = false;
      this.clearDownloadGrace();
      this.docEpoch++;
      this.pageRevision++;
      changed = true;
    }
    if (typeof next.title === 'string' && next.title !== this.title) {
      this.title = next.title;
      changed = true;
    }
    if (typeof next.can_go_back === 'boolean' && next.can_go_back !== this.canGoBack) {
      this.canGoBack = next.can_go_back;
      changed = true;
    }
    if (typeof next.can_go_forward === 'boolean' && next.can_go_forward !== this.canGoForward) {
      this.canGoForward = next.can_go_forward;
      changed = true;
    }
    const finishedLoading = typeof next.loading === 'boolean' && this.loading && !next.loading;
    if (typeof next.loading === 'boolean' && next.loading !== this.loading) {
      this.loading = next.loading;
      changed = true;
    }
    if (
      (navigated || finishedLoading) &&
      !this.closed &&
      this.mode === 'agent' &&
      this.agentId &&
      !this.dialog &&
      this.screenshotHiding === 0
    ) {
      void this.showVisualCursor({ mode: 'thinking', label: this.agentLabel + ' 思考中…' });
    }
    if (typeof next.popup_open === 'boolean') this.popupOpen = next.popup_open;
    if (typeof next.popup_url === 'string') this.popupUrl = next.popup_url;
    if (changed) this.emitState();
  }

  private requestBridgeRaw(
    endpoint: string,
    payload: Record<string, unknown>,
    timeoutMs = 20_000,
  ): Promise<{ status: number; parsed: Record<string, unknown> }> {
    const body = JSON.stringify({ browser_id: this.browserId, ...payload });
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: this.host,
          port: this.port,
          path: endpoint,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            Authorization: `Bearer ${this.token}`,
            Connection: 'close',
          },
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (chunk: Buffer) => {
            total += chunk.length;
            if (total > MAX_BRIDGE_RESPONSE_BYTES) {
              req.destroy(new CrossnodeError('OUTPUT_LIMIT', 'Native bridge response exceeded limit.'));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            const raw = Buffer.concat(chunks, total).toString('utf8');
            let parsed: Record<string, unknown> = {};
            try {
              parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
            } catch {
              parsed = { error: raw.slice(0, 300) };
            }
            resolve({ status: res.statusCode ?? 500, parsed });
          });
        },
      );
      req.on('timeout', () => {
        req.destroy(new CrossnodeError('TIMEOUT', `Native COM bridge timed out on ${endpoint}.`));
      });
      req.on('error', (error) => {
        if (error instanceof CrossnodeError) reject(error);
        else reject(new CrossnodeError('IO_ERROR', `Native COM bridge error: ${error.message}`));
      });
      req.end(body);
    });
  }

  private mapBridgeError(status: number, parsed: Record<string, unknown>): CrossnodeError {
    const msg = typeof parsed.error === 'string' && parsed.error ? parsed.error : `Native COM bridge HTTP ${status}`;
    if (status === 409 && msg === 'No pending dialog') return new CrossnodeError('NOT_FOUND', msg);
    if (status === 409 && msg === 'Browser dialog pending') return new CrossnodeError('BROWSER_DIALOG_PENDING', msg);
    if (status === 403) return new CrossnodeError('SCOPE_DENIED', msg);
    if (status === 404) return new CrossnodeError('BROWSER_CLOSED', msg);
    if (status === 400) return new CrossnodeError('INVALID_REQUEST', msg);
    if (status === 504) return new CrossnodeError('TIMEOUT', msg);
    return new CrossnodeError('IO_ERROR', msg);
  }

  private async postBridge<T>(endpoint: string, payload: Record<string, unknown>, timeoutMs = 20_000): Promise<T> {
    const { status, parsed } = await this.requestBridgeRaw(endpoint, payload, timeoutMs);
    if (status >= 200 && status < 300) {
      return parsed as T;
    }
    throw this.mapBridgeError(status, parsed);
  }

  /** Dispatches structured input via POST /v1/input; returns false ONLY when endpoint itself returns 404. */
  private async postInput(
    payload: NativeComInputAction | { actions: NativeComInputAction[] },
    timeoutMs = 20_000,
  ): Promise<boolean> {
    const { status, parsed } = await this.requestBridgeRaw('/v1/input', payload as Record<string, unknown>, timeoutMs);
    if (status >= 200 && status < 300) {
      if (parsed.state && typeof parsed.state === 'object') {
        this.applyBridgeState(parsed.state as Partial<NativeComBridgeState>);
      } else {
        await this.refreshState().catch(() => {});
      }
      return true;
    }
    if (status === 404) {
      const msg = typeof parsed.error === 'string' ? parsed.error : '';
      if (/tab not found/i.test(msg)) {
        throw this.mapBridgeError(status, parsed);
      }
      return false;
    }
    throw this.mapBridgeError(status, parsed);
  }

  private stopCursorKeepalive() {
    if (this.cursorKeepaliveTimer) {
      clearInterval(this.cursorKeepaliveTimer);
      this.cursorKeepaliveTimer = undefined;
    }
  }

  private ensureCursorKeepalive() {
    if (this.closed || this.mode !== 'agent' || !this.agentId || !this.cursorActive) {
      this.stopCursorKeepalive();
      return;
    }
    if (this.cursorKeepaliveTimer) return;
    this.cursorKeepaliveTimer = setInterval(() => {
      if (this.closed || this.mode !== 'agent' || !this.agentId || !this.cursorActive) {
        this.stopCursorKeepalive();
        return;
      }
      if (this.dialog || this.screenshotHiding > 0 || this.cursorKeepaliveInFlight) return;
      this.cursorKeepaliveInFlight = true;
      void this.evalRaw<boolean>(
        'Boolean(window.__crossnodeAgentCursor && window.__crossnodeAgentCursor.host && window.__crossnodeAgentCursor.host.isConnected && !window.__crossnodeAgentCursor.dismissed)',
        false,
        1500,
      )
        .then((present) => {
          if (
            present === false &&
            !this.closed &&
            this.mode === 'agent' &&
            this.agentId &&
            this.cursorActive &&
            !this.dialog &&
            this.screenshotHiding === 0
          ) {
            return this.showVisualCursor({ mode: 'thinking', label: this.agentLabel + ' 思考中…' });
          }
          return 0;
        })
        .catch(() => {})
        .finally(() => {
          this.cursorKeepaliveInFlight = false;
        });
    }, 1800);
    this.cursorKeepaliveTimer.unref();
  }

  async showVisualCursor(input: BrowserVisualStepInput): Promise<number> {
    if (this.closed || this.mode !== 'agent' || !this.agentId) return 0;
    if (this.dialog) return 0;
    const attention = this.currentAttention();
    if (attention) input = { mode: 'attention', label: attention.reason === 'human_attention_required' ? '等待人工验证…' : '等待发送确认…' };
    this.cursorActive = true;
    this.ensureCursorKeepalive();
    const script = buildVisualCursorUpdateScript({ agentName: this.agentLabel, fastMode: shouldUseFastCursor(), ...input });
    const result = await this.evalRaw<{ glideMs?: number }>(script, false, 2000).catch(() => null);
    return result?.glideMs ?? 0;
  }

  async showAttentionCursor(label: string) {
    await this.showVisualCursor({ mode: 'attention', label });
  }

  private async glide(step: NativeComActionStepInput, point?: {
    x: number; y: number; rect?: BrowserVisualTargetBox; targetLabel?: string;
  }, deadline = Date.now() + (step.timeout_ms ?? 5000)) {
    const ms = await this.showVisualCursor({
      ...actionVisual(step, point?.targetLabel), x: point?.x, y: point?.y, targetBox: point?.rect,
    });
    const delay = Math.min(ms, deadline - Date.now());
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
  }

  private async hideAgentCursorForScreenshot() {
    this.screenshotHiding++;
    await this.evalRaw(buildVisualCursorHideForScreenshotScript(), false, 2000).catch(() => {});
  }

  private async restoreAgentCursorAfterScreenshot() {
    this.screenshotHiding = Math.max(0, this.screenshotHiding - 1);
    await this.evalRaw(buildVisualCursorRestoreAfterScreenshotScript(), false, 2000).catch(() => {});
  }

  private async dismissVisualCursor() {
    clearTimeout(this.leaseExpiryTimer);
    this.stopCursorKeepalive();
    if (this.closed || !this.cursorActive) return;
    this.cursorActive = false;
    await this.evalRaw(buildVisualCursorDismissScript(), false, 2000).catch(() => {});
  }

  private async locateTargetPoint(spec: InputTarget, step: NativeComActionStepInput, destination?: InputTarget) {
    const deadline = Date.now() + (step.timeout_ms ?? 5000);
    type Point = { x: number; y: number; rect?: BrowserVisualTargetBox; targetLabel?: string };
    const visual = this.agentId && this.mode === 'agent' ? buildLocatedVisualCursorScript({
      ...actionVisual(step), agentName: this.agentLabel, fastMode: shouldUseFastCursor(),
    }) : null;
    if (visual) { this.cursorActive = true; this.ensureCursorKeepalive(); }
    const script = `(() => {
      const from = ${buildLocateTargetScript(spec)};
      if (!from.ok) return from;
      const to = ${destination ? buildLocateTargetScript(destination) : 'null'};
      if (to && !to.ok) return to;
      let glideMs = 0;
      ${visual ? `try { glideMs = ${visual}(from).glideMs; } catch { /* optional feedback */ }` : ''}
      return { ...from, to, glideMs };
    })()`;
    const res = await this.evalRaw<{
      ok?: boolean; code?: string; message?: string;
      x?: number; y?: number; rect?: BrowserVisualTargetBox; targetLabel?: string; glideMs?: number; alreadyFocused?: boolean; to?: Point;
    } | null>(script);
    if (!res || res.ok !== true || typeof res.x !== 'number' || typeof res.y !== 'number') {
      fail(
        typeof res?.code === 'string' && res.code ? res.code : 'ELEMENT_NOT_ACTIONABLE',
        typeof res?.message === 'string' && res.message ? res.message : 'Unable to locate target element.',
      );
    }
    const point = { x: res.x, y: res.y, rect: res.rect, targetLabel: res.targetLabel };
    const delay = Math.min(res.glideMs ?? 0, deadline - Date.now());
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    return { ...point, alreadyFocused: Boolean(res.alreadyFocused), to: res.to };
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    this.requireOpen();
    this.queued++;
    const result = this.tail.then(async () => {
      this.requireOpen();
      return work();
    }).finally(() => { this.queued--; });
    this.tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  state(): BrowserLiveState {
    this.expireOwner();
    const now = Date.now();
    const agentActive = this.mode === 'agent' && this.agentId !== null && this.agentExpires > now;
    return {
      browser_id: this.browserId,
      upload: this.lastUpload,
      mode: this.mode,
      control_epoch: this.controlEpoch,
      owner_id: this.mode === 'owner' ? this.ownerId : null,
      owner_control_mode: this.mode === 'owner' ? (this.automaticOwner ? 'automatic' : 'explicit') : null,
      controller_session_id: agentActive ? this.agentId : null,
      page_revision: this.pageRevision,
      doc_epoch: this.docEpoch,
      viewport_epoch: this.viewportEpoch,
      width: this.width,
      height: this.height,
      device_scale_factor: this.deviceScaleFactor,
      attention: this.currentAttention(),
      title: this.title,
      url: this.url,
      display_url: this.url,
      streaming: false,
      watchers: 0,
      closed: this.closed,
      navigation_mode: 'public_web',
      presentation: 'native',
      native_focused: false,
      can_go_back: this.canGoBack,
      can_go_forward: this.canGoForward,
      loading: this.loading,
      load_phase: this.loading ? 'loading' : 'idle',
      navigation_id: this.docEpoch,
      last_error: null,
      popup_notice: null,
      capabilities: {
        stop: true,
        navigation_state: true,
        element_picker: false,
      },
      owner_lease_expires_at: this.mode === 'owner' && this.ownerId ? new Date(this.ownerExpires).toISOString() : null,
      agent_lease_expires_at: agentActive ? new Date(this.agentExpires).toISOString() : null,
    };
  }

  liveState(): BrowserLiveState {
    return this.state();
  }

  async refreshState(): Promise<BrowserLiveState> {
    this.requireOpen();
    const bridgeState = await this.postBridge<NativeComBridgeState>('/v1/state', {}, 10_000);
    this.applyBridgeState(bridgeState);
    return this.state();
  }

  subscribeState(listener: (state: BrowserLiveState) => void): () => void {
    this.requireOpen();
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  subscribe(_listener: (frame: BrowserLiveFrame) => void | Promise<void>): Promise<() => Promise<void>> {
    this.requireOpen();
    return Promise.resolve(async () => {});
  }

  observe(actor?: BrowserActor): void {
    this.requireOpen();
    this.expireOwner();
    if (!actor) return;
    if (this.mode !== 'agent') return;
    if (this.agentId && this.agentId !== actor.session_id && this.agentExpires > Date.now()) {
      fail('BROWSER_BUSY', 'Another Agent currently controls this page. Read again after its lease ends.');
    }
    const changed = this.agentId !== actor.session_id;
    this.agentId = actor.session_id;
    this.agentLabel = actor.label?.trim() || (changed ? 'AI' : this.agentLabel);
    this.renewAgent();
    if (changed) this.emitState();
  }

  private assertAgent(actor: BrowserActor | undefined, epoch: number): void {
    this.expireOwner();
    if (this.mode !== 'agent' || epoch !== this.controlEpoch) {
      fail(
        'BROWSER_OWNER_CONTROLLED',
        this.automaticOwner
          ? 'The user is interacting with this page. Wait briefly, then read the current page before acting.'
          : 'The user has taken control of this page. Wait until control is returned.',
      );
    }
    if (actor?.expected_revision !== undefined && actor.expected_revision !== this.pageRevision) {
      fail(
        'BROWSER_PAGE_CHANGED',
        'The page changed since it was observed. Read the current page before acting.',
      );
    }
    if (actor) this.observe(actor);
  }

  assertAgentControl(actor: BrowserActor | undefined, expectedEpoch?: number): number {
    this.requireOpen();
    const epoch = expectedEpoch ?? this.controlEpoch;
    this.assertAgent(actor, epoch);
    try {
      actor?.before_action?.();
    } catch (error) {
      markRequestRejected(error);
      throw error;
    }
    return epoch;
  }

  async runAction<T>(actor: BrowserActor | undefined, work: (epoch: number) => Promise<T>): Promise<T> {
    this.expireOwner();
    const epoch = this.controlEpoch;
    this.requireOpen();
    this.assertAgent(actor, epoch);
    return this.enqueue(async () => {
      this.assertAgent(actor, epoch);
      try {
        actor?.before_action?.();
      } catch (error) {
        markRequestRejected(error);
        throw error;
      }
      try {
        this.pageRevision++;
        return await work(epoch);
      } finally {
        if (actor && this.agentId === actor.session_id) this.renewAgent();
      }
    });
  }

  async takeControl(ownerId: string, automatic = false): Promise<BrowserLiveState> {
    idSchema.parse(ownerId);
    this.requireOpen();
    const ttl = automatic ? AUTOMATIC_OWNER_IDLE_MS : OWNER_LEASE_MS;
    if (this.mode === 'owner' && this.ownerId === ownerId && this.ownerExpires > Date.now()) {
      this.automaticOwner = automatic;
      this.ownerExpires = Date.now() + ttl;
      await this.dismissVisualCursor();
      this.emitState();
      return this.state();
    }
    const epoch = ++this.controlEpoch;
    this.mode = 'owner';
    this.ownerId = ownerId;
    this.automaticOwner = automatic;
    this.ownerExpires = Date.now() + ttl;
    this.agentId = null;
    this.agentExpires = 0;
    this.clearDownloadGrace();
    await this.dismissVisualCursor();
    this.record?.('control.owner', { control_epoch: epoch, automatic });
    this.emitState();
    return this.state();
  }

  async returnControl(ownerId: string, controlEpoch: number): Promise<BrowserLiveState> {
    idSchema.parse(ownerId);
    this.requireOpen();
    this.expireOwner();
    if (this.mode !== 'owner' || this.ownerId !== ownerId || this.controlEpoch !== controlEpoch) {
      fail('BROWSER_CONTROL_CHANGED', 'Browser control epoch does not match.');
    }
    this.mode = 'agent';
    this.ownerId = null;
    this.ownerExpires = 0;
    this.automaticOwner = false;
    this.clearDownloadGrace();
    this.controlEpoch++;
    this.record?.('control.returned', { control_epoch: this.controlEpoch });
    this.emitState();
    return this.state();
  }

  async releaseAgent(sessionId: string): Promise<BrowserLiveState> {
    idSchema.parse(sessionId);
    this.requireOpen();
    if (this.mode === 'agent' && this.agentId === sessionId) {
      // Prevent an in-flight glide or wait from reacquiring a released session.
      if (this.queued) this.controlEpoch++;
      this.agentId = null;
      this.agentExpires = 0;
      this.clearDownloadGrace();
      await this.dismissVisualCursor();
      this.record?.('control.agent_released', { session_id: sessionId });
      this.emitState();
    }
    return this.state();
  }

  async disconnectOwner(ownerId: string): Promise<BrowserLiveState> {
    idSchema.parse(ownerId);
    if (this.closed) return this.state();
    if (this.mode === 'owner' && this.ownerId === ownerId) {
      this.mode = 'agent';
      this.ownerId = null;
      this.ownerExpires = 0;
      this.automaticOwner = false;
      this.clearDownloadGrace();
      this.controlEpoch++;
      this.emitState();
    }
    return this.state();
  }

  async stopNavigation(): Promise<BrowserLiveState> {
    this.requireOpen();
    const state = await this.postBridge<NativeComBridgeState>('/v1/nav', { op: 'stop' }, 10_000);
    this.applyBridgeState(state);
    this.pageRevision++;
    return this.state();
  }

  async evalRaw<T = unknown>(script: string, usePopup = false, timeoutMs = 15_000): Promise<T> {
    this.requireOpen();
    const res = await this.postBridge<Partial<NativeComBridgeState> & { result_json?: string }>(
      '/v1/eval',
      { script, ...(usePopup ? { use_popup: true } : {}) },
      timeoutMs,
    );
    if (res.pending_dialog) {
      this.applyBridgeState(res);
      this.assertNoDialog();
    }
    return parseEvalJsonResult(res.result_json ?? 'null') as T;
  }

  async navigateRaw(url: string, waitMs = 15_000): Promise<NativeComBridgeState> {
    this.requireOpen();
    this.assertNoDialog();
    const trimmed = url.trim();
    const lower = trimmed.toLowerCase();
    if (lower === 'back' || lower === 'forward' || lower === 'reload') {
      const next = await this.postBridge<NativeComBridgeState>(
        '/v1/nav',
        { op: lower, wait_ms: waitMs },
        waitMs + 5_000,
      );
      this.applyBridgeState(next);
      await this.showVisualCursor({ mode: 'reading', label: '正在打开网页…' });
      return next;
    }
    const baseUrl = /^https?:\/\//i.test(this.url) ? this.url : undefined;
    const target = trimmed === 'about:blank' ? 'about:blank' : publicBrowserTarget(trimmed, baseUrl).href;
    const next = await this.postBridge<NativeComBridgeState>(
      '/v1/navigate',
      { url: target, wait_ms: waitMs },
      waitMs + 5_000,
    );
    this.applyBridgeState(next);
    await this.showVisualCursor({ mode: 'reading', label: '正在打开网页…' });
    return next;
  }

  async captureSnapshot(options: NativeComSnapshotOptions = {}, visual = true): Promise<NativeComSnapshotData> {
    this.requireOpen();
    if (visual && !options.som_annotate) await this.showVisualCursor({ mode: 'reading', label: '正在读取页面…' });
    const detail = options.detail ?? 'full';
    const maxTextChars = options.max_text_chars ?? (detail === 'full' ? 60_000 : 4_000);
    const maxElements = options.max_elements ?? (detail === 'full' ? 100 : 25);
    const script = buildSnapshotScript({
      selector: options.selector,
      prioritySelectors: options.priority_selectors,
      maxTextChars,
      maxElements,
      includeHidden: Boolean(options.include_hidden),
      docEpoch: this.docEpoch,
    });
    const raw = this.dialog ? null : await this.evalRaw<{
      url?: string;
      title?: string;
      tree?: string;
      tree_truncated?: boolean;
      elements?: BrowserAxElement[];
      elements_truncated?: boolean;
      text?: string;
      text_truncated?: boolean;
      viewport?: { width?: number; height?: number };
    } | null>(script);

    const data = raw ?? {};
    if (typeof data.url === 'string' && data.url) {
      if (data.url !== this.url) {
        this.pendingSendConfirmation = undefined;
        this.clearApprovedSend();
        this.url = data.url;
        if (!visual && !options.som_annotate) await this.showVisualCursor({ mode: 'reading', label: '正在读取页面…' });
        this.docEpoch++;
        this.pageRevision++;
      }
    }
    if (typeof data.title === 'string') {
      this.title = data.title;
    }
    if (data.viewport && typeof data.viewport.width === 'number' && data.viewport.width > 0) {
      this.width = Math.round(data.viewport.width);
    }
    if (data.viewport && typeof data.viewport.height === 'number' && data.viewport.height > 0) {
      this.height = Math.round(data.viewport.height);
    }

    const snapshotId = ++this.snapshotId;
    const rawTree = typeof data.tree === 'string' ? data.tree : '';
    const lines = rawTree ? rawTree.split('\n') : [];
    let tree = rawTree;
    let diffApplied = false;
    let diffBaseSnapshotId: number | undefined;
    if (options.diff && this.lastTreeRecord) {
      const parts = diffArrays(this.lastTreeRecord.lines, lines);
      const diffLines: string[] = [];
      for (const part of parts) {
        if (!part.added && !part.removed) continue;
        const prefix = part.added ? '+ ' : '- ';
        for (const line of part.value) diffLines.push(prefix + line);
      }
      tree = diffLines.length ? diffLines.join('\n') : '(no tree changes)';
      diffApplied = true;
      diffBaseSnapshotId = this.lastTreeRecord.snapshot_id;
    }
    this.lastTreeRecord = { snapshot_id: snapshotId, lines };

    if (options.som_annotate && !this.dialog) {
      await this.evalRaw(buildSomOverlayScript(true)).catch(() => {});
    }

    return {
      snapshot_id: snapshotId,
      doc_epoch: this.docEpoch,
      url: this.url,
      title: this.title,
      tree,
      tree_truncated: Boolean(data.tree_truncated),
      diff_applied: diffApplied,
      ...(diffBaseSnapshotId !== undefined ? { diff_base_snapshot_id: diffBaseSnapshotId } : {}),
      elements: Array.isArray(data.elements) ? data.elements : [],
      elements_truncated: Boolean(data.elements_truncated),
      text: typeof data.text === 'string' ? data.text : '',
      text_truncated: Boolean(data.text_truncated),
      viewport: { width: this.width, height: this.height },
    };
  }

  private async runWaitFor(
    step: BrowserActionStepInput,
    assertControl: () => void,
  ): Promise<void | { final_text: string; final_text_truncated: boolean }> {
    const timeout = step.timeout_ms ?? (step.wait_state === 'stable' ? 60_000 : 5_000);
    const deadline = Date.now() + timeout;

    if (step.wait_state === 'network_idle') {
      const probe = `(() => {
        const net = window.__crossnodeNet;
        const now = performance.now();
        const last = performance.getEntriesByType('resource').reduce((t, entry) => Math.max(t, entry.responseEnd || entry.startTime), 0);
        return now - last >= 500 && (net ? net.inflight === 0 && Date.now() - net.lastActivity >= 500 :
          document.readyState === 'complete' && now - (performance.getEntriesByType('navigation')[0]?.loadEventEnd || 0) >= 500);
      })()`;
      while (Date.now() < deadline) {
        assertControl();
        const idle = await this.evalRaw(probe, false, Math.max(1, deadline - Date.now())).catch(() => false);
        assertControl();
        this.assertNoDialog();
        if (idle === true && Date.now() <= deadline) return;
        await new Promise(resolve => setTimeout(resolve, Math.min(80, Math.max(0, deadline - Date.now()))));
      }
      fail('TIMEOUT', 'Timed out waiting for 500 ms of network inactivity.');
    }

    if (step.wait_state === 'stable') {
      const stableMs = step.stable_ms ?? 1500;
      let previous = '';
      let changedAt = Date.now();
      let wasStreaming = false;
      const probeScript = `(() => {
        const stopSel = ${JSON.stringify(step.stop_selector ?? null)};
        const sel = ${JSON.stringify(step.selector ?? null)};
        const ref = ${JSON.stringify(step.ref ?? null)};
        const isVis = (el) => {
          if (!(el instanceof Element)) return false;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 && r.height <= 0) return false;
          const s = getComputedStyle(el);
          return s.display !== 'none' && s.visibility !== 'hidden';
        };
        const stopVisible = stopSel ? Array.from(document.querySelectorAll(stopSel)).some(isVis) : false;
        let target = null;
        if (ref && window.__crossnodeRefs?.map?.[ref]?.isConnected) {
          target = window.__crossnodeRefs.map[ref];
        } else if (sel) {
          const all = Array.from(document.querySelectorAll(sel));
          target = all.filter(isVis).at(-1) || all.at(-1) || null;
        } else {
          target = document.body;
        }
        const text = target ? String(target.innerText ?? target.textContent ?? '') : '';
        return { stopVisible, text };
      })()`;
      while (Date.now() < deadline) {
        assertControl();
        const probed = await this.evalRaw<{ stopVisible?: boolean; text?: string } | null>(probeScript);
        const visible = Boolean(probed?.stopVisible);
        const value = typeof probed?.text === 'string' ? probed.text : '';
        const now = Date.now();
        if (value !== previous || visible) changedAt = now;
        previous = value;
        if (
          value.trim() &&
          (!step.wait_text || value.includes(step.wait_text)) &&
          !visible &&
          (wasStreaming || now - changedAt >= stableMs)
        ) {
          assertControl();
          const finalText = truncateUtf8(value, MAX_EVAL_JSON_BYTES);
          return { final_text: finalText, final_text_truncated: finalText !== value };
        }
        wasStreaming ||= visible;
        await new Promise((resolve) => setTimeout(resolve, Math.min(120, stableMs, Math.max(1, deadline - now))));
      }
      fail('TIMEOUT', 'The text did not stabilize before timeout.');
    }

    if (step.wait_url) {
      const needle = step.wait_url;
      while (Date.now() < deadline) {
        assertControl();
        await this.refreshState();
        if (this.url.includes(needle)) return;
        await new Promise((resolve) => setTimeout(resolve, Math.min(100, Math.max(1, deadline - Date.now()))));
      }
      fail('TIMEOUT', `Timed out waiting for URL containing "${needle}".`);
    }

    if (step.wait_text || step.selector || step.ref) {
      const desired = step.wait_state ?? 'visible';
      const checkScript = `(() => {
        const textNeedle = ${JSON.stringify(step.wait_text ?? null)};
        const sel = ${JSON.stringify(step.selector ?? null)};
        const ref = ${JSON.stringify(step.ref ?? null)};
        const desired = ${JSON.stringify(desired)};
        const isVis = (el) => {
          if (!(el instanceof Element) || !el.isConnected) return false;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 && r.height <= 0) return false;
          const s = getComputedStyle(el);
          return s.display !== 'none' && s.visibility !== 'hidden';
        };
        if (textNeedle) {
          const bodyText = document.body ? (document.body.innerText || document.body.textContent || '') : '';
          const found = bodyText.includes(textNeedle);
          return desired === 'hidden' || desired === 'detached' ? !found : found;
        }
        let el = null;
        if (ref) el = window.__crossnodeRefs?.map?.[ref] || null;
        else if (sel) el = document.querySelector(sel);
        if (desired === 'detached') return !el || !el.isConnected;
        if (desired === 'attached') return Boolean(el && el.isConnected);
        if (desired === 'hidden') return !el || !isVis(el);
        return Boolean(el && isVis(el));
      })()`;
      while (Date.now() < deadline) {
        assertControl();
        const ok = await this.evalRaw<boolean>(checkScript);
        if (ok) return;
        await new Promise((resolve) => setTimeout(resolve, Math.min(100, Math.max(1, deadline - Date.now()))));
      }
      fail('TIMEOUT', 'Timed out waiting for page condition.');
    }

    const sleepMs = Math.min(timeout, 15_000);
    await new Promise((resolve) => setTimeout(resolve, sleepMs));
  }

  private async runLegacyDomAction(step: NativeComActionStepInput): Promise<void> {
    const script = buildActionScript(step);
    const res = await this.evalRaw<{ ok?: boolean; code?: string; message?: string } | null>(script);
    if (!res || res.ok !== true) {
      fail(
        typeof res?.code === 'string' && res.code ? res.code : 'ELEMENT_NOT_ACTIONABLE',
        typeof res?.message === 'string' && res.message ? res.message : `Native browser action "${step.action}" failed.`,
      );
    }
    await this.refreshState().catch(() => {});
  }

  private async upload(step: NativeComActionStepInput, assertControl: () => void, ctx: UploadContext) {
    const deadline = Date.now() + (step.timeout_ms ?? 5000);
    const epoch = this.docEpoch;
    const origin = new URL(this.url).origin;
    const check = () => {
      assertControl();
      ctx.beforeUpload?.();
      if (epoch !== this.docEpoch || new URL(this.url).origin !== origin)
        fail('BROWSER_PAGE_CHANGED', 'Upload destination changed.');
    };
    const names = (step.paths ?? []).map(file => path.basename(file));
    const progress = (state: BrowserUploadProgress['state']) => {
      this.lastUpload = { state, files: names, total: names.length };
      ctx.onUpload?.(this.lastUpload);
      this.emitState();
    };
    try {
      const files = await resolveUploadPaths(ctx, step.paths);
      check();
      progress('uploading');
      const recipe = webAiRecipe(this.url);
      const effectiveStep: NativeComActionStepInput =
        step.action === 'drop_files' && recipe?.site === 'gemini' && (!step.upload_mode || step.upload_mode === 'auto' || step.upload_mode === 'drop')
          ? { ...step, action: 'upload', upload_mode: 'paste', selector: recipe.editor, ref: undefined, point: undefined }
          : step;
      const target = await this.evalRaw<{ mode: 'input' | 'file_chooser' | 'paste' | 'drop'; x: number; y: number; rect?: BrowserVisualTargetBox } | null>(
        uploadTargetScript(effectiveStep, true, origin));
      if (!target || !['input', 'file_chooser', 'drop', 'paste'].includes(target.mode))
        fail('ELEMENT_NOT_ACTIONABLE', 'Choose an available upload target.');
      if (!files.length && target.mode !== 'input') fail('INVALID_REQUEST', 'Only file inputs can be cleared.');
      check();
      await this.glide(effectiveStep, target, deadline);
      const rechecked = await resolveUploadPaths(ctx, step.paths);
      check();
      if (files.length !== rechecked.length || files.some((file, i) => file !== rechecked[i]))
        fail('SCOPE_DENIED', 'Upload paths changed while selecting the target.');
      const timeout = Math.min(15000, Math.max(1000, step.timeout_ms ?? 5000));
      await this.postBridge('/v1/upload', {
        mode: target.mode, files, timeout_ms: timeout, expected_origin: origin,
        ...(target.mode === 'file_chooser' ? { click_x: target.x, click_y: target.y }
          : { target_script: uploadTargetScript({ ...effectiveStep, upload_mode: target.mode }, false, origin) }),
      }, timeout + 15000);
      if (files.length > 0 && target.mode !== 'file_chooser' && !shouldUseFastCursor()) {
        await new Promise(resolve => setTimeout(resolve, 120));
      }
      progress('done');
      await this.showVisualCursor({ mode: 'upload', label: '已上传', targetBox: target.rect });
    } catch (error) {
      progress('error');
      await this.showVisualCursor({ mode: 'upload', label: '上传失败', targetBox: null });
      throw error;
    }
  }

  async attachFiles(input: StageFiles) {
    const check = () => {
      this.requireOpen();
      this.expireOwner();
      if (this.mode !== 'owner' || this.ownerId !== input.owner_id || this.controlEpoch !== input.control_epoch)
        fail('BROWSER_CONTROL_CHANGED', 'Browser control changed.');
      if (input.page_revision !== this.pageRevision || input.viewport_epoch !== this.viewportEpoch)
        fail('BROWSER_PAGE_CHANGED', 'The attachment destination changed.');
    };
    check();
    const payload = ownerUploadPayload(input.files);
    return this.enqueue(async () => {
      check();
      const recipe = webAiRecipe(this.url);
      if (!recipe) fail('SCOPE_DENIED', 'Attachments require an available Web AI composer.');
      const root = await mkdtemp(path.join(tmpdir(), 'crossnode-attach-'));
      try {
        const paths: string[] = [];
        for (const [index, file] of payload.entries()) {
          const dir = path.join(root, String(index));
          await mkdir(dir);
          const dest = path.join(dir, file.name);
          await writeFile(dest, file.buffer, { flag: 'wx' });
          paths.push(dest);
        }
        await this.upload({ action: 'upload', paths, selector: recipe.editor, upload_mode: input.mode }, check,
          { uploadRoot: root });
        this.pageRevision++;
        return this.state();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }

  async inspectNativeSendSubmission(step: BrowserActionStepInput, recipe: WebAiRecipe) {
    if (!['press', 'click', 'dblclick'].includes(step.action)) return;
    const key = (step.value || 'Enter').trim();
    if (step.action === 'press' && (!/(?:^|\+)(?:numpad)?enter$/i.test(key) || /shift\+/i.test(key) || step.modifiers?.includes('Shift'))) return;
    const result = await this.evalRaw<{ matched: boolean; label: string; preview: string }>(`(() => {
      ${DEEP_QUERY_SCRIPT}
      const { selector, ref, point, send, editor, press } = ${JSON.stringify({
        selector: step.selector, ref: step.ref, point: step.point, send: recipe.send, editor: recipe.editor, press: step.action === 'press',
      })};
      let el = null;
      if (point) {
        el = document.elementFromPoint(point.x, point.y);
        while (el?.shadowRoot) {
          const inner = el.shadowRoot.elementFromPoint(point.x, point.y);
          if (!inner || inner === el) break;
          el = inner;
        }
      } else if (ref) el = window.__crossnodeRefs?.map?.[ref];
      else if (selector) el = queryAllDeep(selector).find(isElVisible);
      const button = el?.closest('button,[role="button"],input[type="submit"]') || el;
      const label = button ? ['aria-label','title','data-testid'].map(k => button.getAttribute(k)).concat(button.textContent).filter(Boolean).join(' ').trim() : '';
      const pattern = /\\b(?:send|submit|ask|run|execute|generate)\\b|发送|提交|运行|执行|生成/i;
      let matched = press || (selector && (selector.trim() === send.trim() || pattern.test(selector))) ||
        pattern.test(label) || button?.matches('button[type="submit"],input[type="submit"]');
      try { matched ||= !!el?.closest(send); } catch {}
      const preview = queryAllDeep(editor).map(e => (e.value ?? e.innerText ?? e.textContent ?? '').trim()).find(Boolean) || '';
      return { matched: !!matched, label: label.slice(0,80), preview: preview.slice(0,400) };
    })()`);
    if (typeof result?.matched !== 'boolean') fail('BROWSER_PAGE_CHANGED', 'Unable to inspect send target. Refresh the page snapshot before retrying.');
    if (!result.matched || this.consumeApprovedSend(recipe.site, this.docEpoch, result.preview)) return;
    const attention = this.requestSendConfirmation({
      site: recipe.site, url: this.url, action: step.action, doc_epoch: this.docEpoch,
      summary: (step.action === 'press' ? 'Press ' + key : 'Click ' + (result.label || 'send control')) + ' on ' + recipe.site,
      prompt_preview: result.preview, target_ref: step.ref, target_selector: step.selector,
    });
    await this.showAttentionCursor('等待发送确认…');
    return attention;
  }

  async executeStep(
    step: NativeComActionStepInput,
    assertControl: () => void,
    upload: UploadContext = {},
  ): Promise<void | { final_text: string; final_text_truncated: boolean }> {
    this.requireOpen();
    assertControl();
    if (step.action === 'dialog') {
      const result = await this.postBridge<{ state: NativeComBridgeState }>('/v1/dialog', {
        accept: step.accept !== false, prompt_text: step.value, use_popup: this.dialogPopup,
      });
      this.applyBridgeState(result.state);
      return;
    }
    this.assertNoDialog();
    this.assertVerified();
    if (step.action === 'upload' || step.action === 'drop_files') return this.upload(step, assertControl, upload);
    if (step.action === 'wait_for' || step.action === 'wait') {
      await this.showVisualCursor(actionVisual(step));
      try {
        return await this.runWaitFor(step as BrowserActionStepInput, assertControl);
      } finally {
        await this.showVisualCursor({ mode: 'thinking', label: this.agentLabel + ' 思考中…' });
      }
    }

    const modMask = modifiersToBitmask(step.modifiers);

    if (step.action === 'click' || step.action === 'dblclick') {
      const target = await this.locateTargetPoint(step, step);
      assertControl();
      const clickCount = step.action === 'dblclick' ? 2 : (step.click_count ?? 1);
      const handled = await this.postInput({
        kind: 'click',
        x: target.x,
        y: target.y,
        button: step.button ?? 'left',
        click_count: clickCount,
        ...(modMask > 0 ? { modifiers: modMask } : {}),
      });
      if (!handled) await this.runLegacyDomAction(step);
      return;
    }

    if (step.action === 'hover') {
      const target = await this.locateTargetPoint(step, step);
      assertControl();
      const handled = await this.postInput({
        kind: 'hover',
        x: target.x,
        y: target.y,
        ...(modMask > 0 ? { modifiers: modMask } : {}),
      });
      if (!handled) await this.runLegacyDomAction(step);
      return;
    }

    if (step.action === 'drag') {
      const deadline = Date.now() + (step.timeout_ms ?? 5000);
      const from = await this.locateTargetPoint(step, step, {
        ref: step.target_ref,
        selector: step.target_selector,
        point: step.target_point,
      });
      assertControl();
      const to = from.to;
      if (!to) fail('ELEMENT_NOT_ACTIONABLE', 'Unable to locate drag destination.');
      const glideMs = await this.showVisualCursor({
        mode: 'acting', label: '拖拽中…', x: to.x, y: to.y, targetBox: to.rect, ripple: true,
      });
      const arrival = Math.min(deadline, Date.now() + glideMs);
      assertControl();
      const handled = await this.postInput({
        kind: 'drag',
        from_x: from.x,
        from_y: from.y,
        to_x: to.x,
        to_y: to.y,
        steps: 8,
        ...(modMask > 0 ? { modifiers: modMask } : {}),
      });
      if (!handled) await this.runLegacyDomAction(step);
      const remaining = arrival - Date.now();
      if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
      return;
    }

    if (step.action === 'scroll') {
      const hasTarget = Boolean(step.ref || step.selector || step.point);
      const pos = hasTarget
        ? await this.locateTargetPoint(step, step)
        : {
            x: Math.round((this.width > 0 ? this.width : 800) / 2),
            y: Math.round((this.height > 0 ? this.height : 600) / 2),
            alreadyFocused: false,
          };
      const deltaX = typeof step.delta_x === 'number' && Number.isFinite(step.delta_x) ? step.delta_x : 0;
      const deltaY = typeof step.delta_y === 'number' && Number.isFinite(step.delta_y) ? step.delta_y : 480;
      if (!hasTarget) await this.glide(step, pos);
      assertControl();
      const handled = await this.postInput({
        kind: 'wheel',
        x: pos.x,
        y: pos.y,
        delta_x: deltaX,
        delta_y: deltaY,
        ...(modMask > 0 ? { modifiers: modMask } : {}),
      });
      if (!handled) await this.runLegacyDomAction(step);
      return;
    }

    if (step.action === 'fill' || step.action === 'type' || step.action === 'clear') {
      const hasExplicitTarget = Boolean(step.ref || step.selector || step.point);
      const target = await this.locateTargetPoint({
        ref: step.ref,
        selector: step.selector,
        point: step.point,
        allowActiveElement: !hasExplicitTarget,
      }, step);
      assertControl();

      const actions: NativeComInputAction[] = [];
      if (hasExplicitTarget || !target.alreadyFocused) {
        actions.push({
          kind: 'click',
          x: target.x,
          y: target.y,
          button: 'left',
          click_count: 1,
        });
      }
      const shouldClear = step.action === 'fill' || step.action === 'clear' || Boolean(step.clear);
      if (shouldClear) {
        actions.push(
          {
            kind: 'key',
            key: 'a',
            code: 'KeyA',
            windows_virtual_key_code: 65,
            modifiers: 2,
          },
          {
            kind: 'key',
            key: 'Backspace',
            code: 'Backspace',
            windows_virtual_key_code: 8,
          },
        );
      }
      const text = step.action === 'clear' ? '' : String(step.value ?? '').replace(/\r\n?/g, '\n');
      if (text.length > 0 || actions.length === 0) {
        actions.push({ kind: 'insert_text', text });
      }
      const handled = await this.postInput({ actions });
      if (!handled) await this.runLegacyDomAction(step);
      return;
    }

    if (step.action === 'press') {
      const keyAction = parsePressChordToKeyAction(String(step.value || 'Enter'), step.modifiers);
      const hasTarget = Boolean(step.ref || step.selector || step.point);
      if (hasTarget) {
        const target = await this.locateTargetPoint(step, step);
        assertControl();
        const handled = await this.postInput({
          actions: [
            { kind: 'click', x: target.x, y: target.y, button: 'left', click_count: 1 },
            keyAction,
          ],
        });
        if (!handled) await this.runLegacyDomAction(step);
        return;
      }
      await this.glide(step);
      assertControl();
      const handled = await this.postInput(keyAction);
      if (!handled) await this.runLegacyDomAction(step);
      return;
    }

    if (['select', 'check', 'uncheck'].includes(step.action)) {
      await this.locateTargetPoint(step, step);
      assertControl();
    }
    await this.runLegacyDomAction(step);
  }

  async executeBatch(
    input: { steps: BrowserActionStepInput[]; stop_on_error?: boolean },
    actor?: BrowserActor,
    upload: UploadContext = actor ?? {},
    inspect?: (step: BrowserActionStepInput) => Promise<BrowserAttention | undefined>,
    resolveFiles = actor?.resolveDownloadFiles,
  ): Promise<{
    outcomes: BrowserBatchStepOutcome[];
    halted: boolean;
  }> {
    const stopOnError = input.stop_on_error !== false;
    const outcomes: BrowserBatchStepOutcome[] = [];
    let halted = false;
    const batchDeadline =
      Date.now() +
      (input.steps.some((step) => step.wait_state === 'stable' || (step.timeout_ms ?? 0) > 60_000)
        ? 120_000
        : 60_000);

    await this.runAction(actor, async (controlEpoch) => {
      const initialDocEpoch = this.docEpoch;
      for (let index = 0; index < input.steps.length; index++) {
        const step = input.steps[index]!;
        const started = Date.now();
        try {
          if (Date.now() > batchDeadline) {
            fail('TIMEOUT', 'browser_batch exceeded its execution deadline.');
          }
          this.assertAgentControl(actor ? { ...actor, expected_revision: undefined } : undefined, controlEpoch);
          if (
            this.docEpoch !== initialDocEpoch &&
            step.action !== 'wait_for' &&
            step.action !== 'dialog' &&
            (step.selector || step.point)
          ) {
            fail(
              'BROWSER_PAGE_CHANGED',
              'The page navigated mid-batch; take a fresh snapshot before targeting elements by selector or coordinates.',
            );
          }
          if (await inspect?.(step)) {
            outcomes.push({ index, action: step.action, status: 'failed', duration_ms: Date.now() - started,
              error: { code: 'SEND_CONFIRMATION_REQUIRED', message: 'Paused before sending. Waiting for owner confirmation.' } });
            halted = true;
            break;
          }
          const check = () => {
            this.assertAgentControl(actor ? { ...actor, expected_revision: undefined } : undefined, controlEpoch);
          };
          const execute = () => this.executeStep(
            {
              ...step,
              timeout_ms: Math.min(
                step.timeout_ms ?? (step.wait_state === 'stable' ? 60_000 : 5000),
                Math.max(1, batchDeadline - Date.now()),
              ),
            },
            () => {
              this.assertAgentControl(actor ? { ...actor, expected_revision: undefined } : undefined, controlEpoch);
            },
            upload,
          );
          const result = inspect || resolveFiles ? await this.withDownloadCapture(resolveFiles, check, execute) : await execute();
          outcomes.push({
            index,
            action: step.action,
            status: 'succeeded',
            ...(result ?? {}),
            duration_ms: Date.now() - started,
          });
          this.record?.('action.' + step.action, {
            batch_index: index,
            ...(step.ref ? { ref: step.ref } : {}),
            ...(step.selector ? { selector: step.selector } : {}),
            value_length: step.value?.length ?? 0,
          });
        } catch (error) {
          const code = error instanceof CrossnodeError ? error.code : 'BROWSER_EFFECT_UNKNOWN';
          const message = error instanceof Error ? error.message : String(error);
          outcomes.push({
            index,
            action: step.action,
            status: 'failed',
            duration_ms: Date.now() - started,
            error: { code, message },
          });
          if (
            stopOnError ||
            code === 'BROWSER_EFFECT_UNKNOWN' ||
            code === 'BROWSER_OWNER_CONTROLLED' ||
            code === 'BROWSER_CONTROL_CHANGED' ||
            code === 'TIMEOUT'
          ) {
            halted = true;
            break;
          }
        }
      }
    });

    return { outcomes, halted };
  }

  async evaluateExpression(input: BrowserEvalInput): Promise<BrowserEvalResult> {
    this.assertNoDialog();
    this.assertVerified();
    await this.showVisualCursor({ mode: 'reading', label: '检查页面…' });
    this.requireOpen();
    const timeoutMs = Math.max(100, Math.min(10_000, input.timeout_ms ?? 5_000));
    const awaitPromise = input.await_promise !== false;
    const token = 'eval_' + randomUUID().replaceAll('-', '');

    const kickoffScript = `(() => {
      const __encode = (res) => {
        const kind = res === null ? 'null' : Array.isArray(res) ? 'array' : typeof res;
        if (res === undefined) return { type: 'undefined', json: 'null', truncated: false };
        let json;
        try {
          json = JSON.stringify(res);
          if (json === undefined) json = 'null';
        } catch {
          json = JSON.stringify(String(res));
        }
        const maxChars = ${MAX_EVAL_JSON_BYTES};
        if (json.length > maxChars) {
          return { type: kind, json: json.slice(0, maxChars), truncated: true };
        }
        return { type: kind, json, truncated: false };
      };
      try {
        const __res = (${input.expression});
        if (${JSON.stringify(awaitPromise)} && __res && (typeof __res === 'object' || typeof __res === 'function') && typeof __res.then === 'function') {
          const store = (window.__crossnodeAsyncEval = window.__crossnodeAsyncEval || Object.create(null));
          const key = ${JSON.stringify(token)};
          store[key] = { done: false };
          Promise.resolve(__res).then(
            (val) => { store[key] = { done: true, ok: true, data: __encode(val) }; },
            (err) => { store[key] = { done: true, ok: false, error: err instanceof Error ? err.message : String(err) }; }
          );
          return { async: true, token: key };
        }
        return { async: false, ok: true, data: __encode(__res) };
      } catch (err) {
        return { async: false, ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    })()`;

    const started = Date.now();
    const first = await this.evalRaw<{
      async?: boolean;
      token?: string;
      ok?: boolean;
      error?: string;
      data?: { type: string; json: string; truncated: boolean };
    } | null>(kickoffScript, false, timeoutMs + 2_000);

    const finalize = (data: { type: string; json: string; truncated: boolean }): BrowserEvalResult => {
      const byteLen = Buffer.byteLength(data.json, 'utf8');
      if (data.truncated || byteLen > MAX_EVAL_JSON_BYTES) {
        return {
          value: truncateUtf8(data.json, MAX_EVAL_JSON_BYTES),
          type: data.type,
          truncated: true,
        };
      }
      return {
        value: JSON.parse(data.json),
        type: data.type,
        truncated: false,
      };
    };

    if (!first) {
      fail('INVALID_REQUEST', 'browser_eval returned no result.');
    }
    if (!first.async) {
      if (!first.ok) {
        fail('INVALID_REQUEST', `browser_eval failed: ${String(first.error ?? 'Uncaught exception').slice(0, 500)}`);
      }
      return finalize(first.data ?? { type: 'undefined', json: 'null', truncated: false });
    }

    const pollKey = first.token ?? token;
    const pollScript = `(() => {
      const store = window.__crossnodeAsyncEval;
      if (!store || !store[${JSON.stringify(pollKey)}]) return { missing: true };
      const slot = store[${JSON.stringify(pollKey)}];
      if (!slot.done) return { done: false };
      delete store[${JSON.stringify(pollKey)}];
      return slot;
    })()`;

    const deadline = started + timeoutMs;
    try {
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(35, Math.max(1, deadline - Date.now()))));
        const polled = await this.evalRaw<{
          missing?: boolean;
          done?: boolean;
          ok?: boolean;
          error?: string;
          data?: { type: string; json: string; truncated: boolean };
        } | null>(pollScript, false, Math.max(1000, deadline - Date.now() + 1000));
        if (!polled || polled.missing) {
          fail('BROWSER_EFFECT_UNKNOWN', 'Async evaluation context was navigated or cleared.');
        }
        if (!polled.done) continue;
        if (!polled.ok) {
          fail('INVALID_REQUEST', `browser_eval failed: ${String(polled.error ?? 'Rejected promise').slice(0, 500)}`);
        }
        return finalize(polled.data ?? { type: 'undefined', json: 'null', truncated: false });
      }
      fail('TIMEOUT', `browser_eval timed out after ${timeoutMs}ms.`);
    } finally {
      await this.evalRaw(
        `(() => { if (window.__crossnodeAsyncEval) delete window.__crossnodeAsyncEval[${JSON.stringify(pollKey)}]; })()`,
      ).catch(() => {});
    }
  }

  private resolveFfmpegExecutable(): string {
    const explicit = process.env.CROSSNODE_FFMPEG_PATH ?? process.env.FFMPEG_PATH;
    if (explicit && path.isAbsolute(explicit) && existsSync(explicit)) return explicit;
    const name = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
    for (const rel of ['../../../dist/native/media-tools/' + name, './media-tools/' + name]) {
      try {
        const candidate = fileURLToPath(new URL(rel, import.meta.url));
        if (path.isAbsolute(candidate) && existsSync(candidate)) return candidate;
      } catch {}
    }
    return name;
  }

  private readImageDimensions(bytes: Buffer, mimeType: 'image/png' | 'image/jpeg'): { width: number; height: number } | null {
    if (mimeType === 'image/png' && bytes.byteLength >= 24 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
      const width = bytes.readUInt32BE(16);
      const height = bytes.readUInt32BE(20);
      if (width > 0 && height > 0) return { width, height };
    }
    if (mimeType === 'image/jpeg' && bytes.byteLength >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
      let off = 2;
      while (off + 1 < bytes.byteLength) {
        while (off < bytes.byteLength && bytes[off] !== 0xff) off += 1;
        while (off < bytes.byteLength && bytes[off] === 0xff) off += 1;
        if (off >= bytes.byteLength) break;
        const marker = bytes[off];
        off += 1;
        if (marker === 0xd9 || marker === 0xda) break;
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
        if (off + 2 > bytes.byteLength) break;
        const len = bytes.readUInt16BE(off);
        if (len < 2 || off + len > bytes.byteLength) break;
        if (
          ((marker >= 0xc0 && marker <= 0xc3) ||
            (marker >= 0xc5 && marker <= 0xc7) ||
            (marker >= 0xc9 && marker <= 0xcb) ||
            (marker >= 0xcd && marker <= 0xcf)) &&
          len >= 7
        ) {
          const height = bytes.readUInt16BE(off + 3);
          const width = bytes.readUInt16BE(off + 5);
          if (width > 0 && height > 0) return { width, height };
          break;
        }
        off += len;
      }
    }
    return null;
  }

  private cropImageBuffer(
    bytes: Buffer,
    mimeType: 'image/png' | 'image/jpeg',
    clip: { x: number; y: number; width: number; height: number; vw: number; vh: number },
  ): Buffer<ArrayBuffer> | null {
    const dims = this.readImageDimensions(bytes, mimeType);
    if (!dims || clip.vw <= 0 || clip.vh <= 0) return null;
    const scaleX = dims.width / clip.vw;
    const scaleY = dims.height / clip.vh;
    const x = Math.max(0, Math.min(dims.width - 1, Math.floor(clip.x * scaleX)));
    const y = Math.max(0, Math.min(dims.height - 1, Math.floor(clip.y * scaleY)));
    const w = Math.max(1, Math.min(dims.width - x, Math.ceil(clip.width * scaleX)));
    const h = Math.max(1, Math.min(dims.height - y, Math.ceil(clip.height * scaleY)));
    if (w >= dims.width && h >= dims.height && x === 0 && y === 0) return Buffer.from(Uint8Array.from(bytes));
    const codec = mimeType === 'image/jpeg' ? ['-vcodec', 'mjpeg', '-q:v', '3'] : ['-vcodec', 'png'];
    const ffmpegExe = this.resolveFfmpegExecutable();
    const proc = spawnSync(
      ffmpegExe,
      ['-hide_banner', '-loglevel', 'error', '-f', 'image2pipe', '-i', 'pipe:0', '-vf', `crop=${w}:${h}:${x}:${y}:exact=1`, '-frames:v', '1', '-f', 'image2pipe', ...codec, 'pipe:1'],
      { input: bytes, timeout: 8_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
    );
    if (proc.status === 0 && proc.stdout && proc.stdout.byteLength > 0) {
      return Buffer.from(Uint8Array.from(proc.stdout));
    }
    return null;
  }

  async captureScreenshot(options: BrowserScreenshotOptions = {}): Promise<NativeComScreenshotResult> {
    this.requireOpen();
    this.assertNoDialog();
    const format = options.format ?? 'auto';
    let overlayInjected = false;
    try {
      await this.hideAgentCursorForScreenshot();
      let elementClip: { x: number; y: number; width: number; height: number; vw: number; vh: number } | null = null;
      if (options.ref || options.selector) {
        const clipRes = await this.evalRaw<{ found?: boolean; x?: number; y?: number; width?: number; height?: number; vw?: number; vh?: number }>(
          `(() => {
            const ref = ${JSON.stringify(options.ref ?? null)};
            const selector = ${JSON.stringify(options.selector ?? null)};
            ${DEEP_QUERY_SCRIPT}
            const el = ref ? window.__crossnodeRefs?.map?.[ref] : queryAllDeep(selector).find(isElVisible);
            if (!(el instanceof Element) || !el.isConnected) return { found: false };
            try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
            const r = el.getBoundingClientRect();
            const vw = window.innerWidth || document.documentElement.clientWidth || 0;
            const vh = window.innerHeight || document.documentElement.clientHeight || 0;
            const left = Math.max(0, Math.min(vw, r.left));
            const top = Math.max(0, Math.min(vh, r.top));
            const right = Math.max(left, Math.min(vw, r.right));
            const bottom = Math.max(top, Math.min(vh, r.bottom));
            return { found: true, x: left, y: top, width: right - left, height: bottom - top, vw, vh };
          })()`,
        );
        if (!clipRes?.found || !clipRes.width || !clipRes.height) {
          fail('ELEMENT_NOT_FOUND', `Element ${options.ref ?? options.selector} is not visible in viewport.`);
        }
        elementClip = {
          x: clipRes.x ?? 0,
          y: clipRes.y ?? 0,
          width: clipRes.width,
          height: clipRes.height,
          vw: clipRes.vw ?? 0,
          vh: clipRes.vh ?? 0,
        };
      }
      if (options.annotate_refs) {
        await this.captureSnapshot({ detail: 'compact', max_elements: 160, som_annotate: true });
        overlayInjected = true;
      }
      const res = await this.postBridge<{ base64?: string; mime_type?: string; bytes?: number }>(
        '/v1/screenshot',
        { format, full_page: Boolean(options.full_page) },
        20_000,
      );
      if (typeof res.base64 !== 'string' || !res.base64) {
        fail('IO_ERROR', 'Native screenshot returned empty image data.');
      }
      let bytes = Buffer.from(res.base64, 'base64');
      let mimeType: 'image/png' | 'image/jpeg' = res.mime_type === 'image/jpeg' ? 'image/jpeg' : 'image/png';
      if (elementClip) {
        const cropped = this.cropImageBuffer(bytes, mimeType, elementClip);
        if (cropped) bytes = cropped;
      }
      if (bytes.byteLength > MAX_SCREENSHOT_BYTES && format === 'auto' && mimeType === 'image/png') {
        const retry = await this.postBridge<{ base64?: string; mime_type?: string }>(
          '/v1/screenshot',
          { format: 'jpeg', full_page: Boolean(options.full_page) },
          20_000,
        );
        if (typeof retry.base64 === 'string' && retry.base64) {
          let retryBytes = Buffer.from(retry.base64, 'base64');
          if (elementClip) {
            const croppedRetry = this.cropImageBuffer(retryBytes, 'image/jpeg', elementClip);
            if (croppedRetry) retryBytes = croppedRetry;
          }
          bytes = retryBytes;
          mimeType = 'image/jpeg';
        }
      }
      if (bytes.byteLength > MAX_SCREENSHOT_BYTES) {
        fail('OUTPUT_LIMIT', 'Browser screenshot exceeds 1 MiB.');
      }
      return {
        bytes,
        mime_type: mimeType,
        compressed: mimeType === 'image/jpeg',
      };
    } finally {
      await this.restoreAgentCursorAfterScreenshot();
      if (overlayInjected) {
        await this.evalRaw(buildSomOverlayScript(false)).catch(() => {});
      }
    }
  }

  private diagSeq = 0;
  private bridgeSeq = 0;
  private readonly pageCursors = new Map<boolean, { documentId: string; seq: number }>();
  private evicted = 0;
  private readonly rings: Required<Pick<BrowserDiagnosticsSummary, DiagnosticKind>> = {
    console_errors: [], page_errors: [], failed_requests: [], downloads: [],
  };
  private diagTail = Promise.resolve();
  private nativeDiagnosticsAvailable = false;
  private capturingDownloads = false;
  private activeDownloads = new Set<string>();
  private recentDownloadAuthority?: {
    expiresAt: number;
    retainUntil: number;
    docEpoch: number;
    mode: 'agent' | 'owner';
    actorId: string;
    excluded: Set<string>;
    budget: { remaining: number };
    resolveFiles: () => Promise<Files>;
    check: () => void;
  };
  private graceFlushTimer?: ReturnType<typeof setTimeout>;

  private clearDownloadGrace() {
    clearTimeout(this.graceFlushTimer);
    this.graceFlushTimer = undefined;
    this.recentDownloadAuthority = undefined;
  }

  private activeGraceDownloadAuthority(downloadAtMs?: number) {
    const grace = this.recentDownloadAuthority;
    if (!grace) return undefined;
    const actorId = this.mode === 'agent' ? this.agentId : this.ownerId;
    const now = Date.now();
    if (
      this.closed || this.dialog || now > grace.retainUntil ||
      grace.docEpoch !== this.docEpoch || grace.mode !== this.mode || !actorId || grace.actorId !== actorId
    ) {
      this.clearDownloadGrace();
      return undefined;
    }
    if (typeof downloadAtMs === 'number' && Number.isFinite(downloadAtMs) && downloadAtMs > grace.expiresAt) {
      return undefined;
    }
    try {
      grace.check();
      return grace;
    } catch {
      this.clearDownloadGrace();
      return undefined;
    }
  }

  private async resolveSafeStagedPath(item: StagedDownload): Promise<string | null> {
    if (!item.path) return null;
    const root = path.join(tmpdir(), 'crossnode-webview-downloads', this.browserId);
    const realRoot = await realpath(root).catch(() => null);
    const realItem = realRoot ? await realpath(item.path).catch(() => null) : null;
    const relative = realRoot && realItem ? path.relative(realRoot, realItem) : '..';
    const parts = relative ? relative.split(path.sep) : [];
    const stat = realItem ? await lstat(item.path).catch(() => null) : null;
    if (
      !realRoot || !realItem || !stat || stat.isSymbolicLink() ||
      path.isAbsolute(relative) || parts.length === 0 || parts.length > 2 || parts.includes('..') ||
      !path.basename(realItem).startsWith(item.id + '-')
    ) {
      return null;
    }
    return realItem;
  }

  private addDiagnostic<K extends DiagnosticKind>(kind: K, item: Omit<DiagnosticEntry<K>, 'seq'>) {
    const ring = this.rings[kind] as DiagnosticEntry<K>[];
    ring.push({ ...item, seq: ++this.diagSeq } as DiagnosticEntry<K>);
    if (ring.length > 50) this.evicted = Math.max(this.evicted, ring.shift()!.seq);
  }

  private async saveDownload(item: StagedDownload, budget: { remaining: number }, resolveFiles?: () => Promise<Files>, beforeCommit?: () => void) {
    const filename = sanitizeDownloadFilename(item.filename);
    const entry: Omit<BrowserDownloadEntry, 'seq'> = {
      filename, url: sanitizeDiagnosticUrl(item.url), at: diagnosticTime(item.at), status: 'failed',
    };
    let safeStagedPath: string | null = null;
    try {
      if (item.state !== 'completed') return;
      if (!resolveFiles) {
        entry.status = 'denied';
        entry.error = 'Automatic download requires an authorized workspace edit action.';
        return;
      }
      const assertAuthorized = () => {
        if (this.closed) fail('SCOPE_DENIED', 'Download action is no longer active.');
        beforeCommit?.();
      };
      assertAuthorized();
      await resolveFiles();
      safeStagedPath = await this.resolveSafeStagedPath(item);
      if (!safeStagedPath) fail('SCOPE_DENIED', 'Invalid staged download location.');
      const handle = await open(item.path, 'r');
      let bytes: Buffer;
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.nlink !== 1) fail('SCOPE_DENIED', 'Expected a regular download without hard links.');
        if (Math.max(stat.size, item.total_bytes) > budget.remaining)
          fail('PAYLOAD_TOO_LARGE', 'Downloads exceed the buffered attachment limit for this action.');
        budget.remaining -= stat.size;
        bytes = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
          if (!bytesRead) fail('IO_ERROR', 'Incomplete download.');
          offset += bytesRead;
        }
      } finally { await handle.close(); }
      const files = await resolveFiles();
      assertAuthorized();
      const saved = await files.writeBinary('crossnode-downloads/' + randomUUID() + '-' + filename, bytes, { overwrite: false, beforeCommit: assertAuthorized });
      entry.status = 'saved';
      entry.saved_path = entry.relative_path = saved.path;
      entry.size_bytes = saved.bytes;
    } catch (error) {
      if (error instanceof CrossnodeError && ['SCOPE_DENIED', 'APPROVAL_REQUIRED'].includes(error.code)) entry.status = 'denied';
      entry.error = error instanceof CrossnodeError ? sanitizeText(error.message, 300) : 'Unable to save staged download.';
    } finally {
      this.addDiagnostic('downloads', entry);
      if (entry.status === 'saved' || (entry.status === 'denied' && !this.capturingDownloads && item.state === 'completed')) {
        const target = safeStagedPath ?? (await this.resolveSafeStagedPath(item));
        if (target) await unlink(target).catch(() => {});
      }
    }
  }

  collectDiagnostics(afterSeq?: number, resolveDownloadFiles?: () => Promise<Files>) {
    return this.readDiagnostics(afterSeq, resolveDownloadFiles);
  }

  private async readDiagnostics(
    afterSeq?: number,
    resolveDownloadFiles?: () => Promise<Files>,
    beforeCommit?: () => void,
    capture?: {
      eligible: (id: string) => boolean;
      budget: { remaining: number };
      grace?: NativeComDriver['recentDownloadAuthority'];
    },
    skipPageEval = false,
  ) {
    if (this.capturingDownloads && !capture) return this.diagnostics(afterSeq);
    const activeGrace = !capture && !resolveDownloadFiles ? this.activeGraceDownloadAuthority() : capture?.grace;
    const budget = capture?.budget ?? activeGrace?.budget ?? { remaining: Math.min(maxAttachmentBytes, maxRpcAttachmentBytes) };
    this.diagTail = this.diagTail.then(async () => {
      this.nativeDiagnosticsAvailable = false;
      const native = await this.postBridge<NativeDiagnostics>('/v1/diagnostics', { after_seq: this.bridgeSeq }, 2500).catch(() => null);
      if (native && Array.isArray(native.downloads) && Array.isArray(native.failed_requests)) {
        this.nativeDiagnosticsAvailable = true;
        this.activeDownloads = new Set(native.active);
        const entries = [...native.failed_requests, ...native.downloads].sort((a, b) => a.seq - b.seq);
        for (const item of entries) {
          if (item.seq <= this.bridgeSeq) continue;
          if (item.seq > this.bridgeSeq + 1) this.evicted = ++this.diagSeq;
          this.bridgeSeq = item.seq;
          if ('state' in item) {
            let itemResolve = resolveDownloadFiles;
            let itemBeforeCommit = beforeCommit;
            let itemBudget = budget;
            if (item.popup) {
              itemResolve = undefined;
            } else if (capture) {
              if (!capture.eligible(item.id)) {
                const itemAt = typeof item.at === 'number' && Number.isFinite(item.at) ? item.at : Date.now();
                if (activeGrace && !activeGrace.excluded.has(item.id) && itemAt <= activeGrace.expiresAt) {
                  itemResolve = activeGrace.resolveFiles;
                  itemBeforeCommit = activeGrace.check;
                  itemBudget = activeGrace.budget;
                } else {
                  itemResolve = undefined;
                }
              }
            } else if (!itemResolve && activeGrace && !activeGrace.excluded.has(item.id)) {
              const itemAt = typeof item.at === 'number' && Number.isFinite(item.at) ? item.at : Date.now();
              if (itemAt <= activeGrace.expiresAt) {
                itemResolve = activeGrace.resolveFiles;
                itemBeforeCommit = activeGrace.check;
                itemBudget = activeGrace.budget;
              }
            }
            await this.saveDownload(item, itemBudget, itemResolve, itemBeforeCommit);
          } else {
            this.addDiagnostic('failed_requests', { method: item.method, url: sanitizeDiagnosticUrl(item.url),
              status: item.status, failure: sanitizeText(item.status_text ?? '', 300), resource_type: 'other', at: diagnosticTime(item.at) });
          }
        }
      }
      if (this.dialog || skipPageEval) return;
      const page = await this.evalRaw<PageDiagnostics>('window.__crossnodeDiag || null', this.popupOpen, 1500);
      if (!page || !Array.isArray(page.console_errors) || !Array.isArray(page.page_errors)) return;
      let cursor = this.pageCursors.get(this.popupOpen);
      if (!cursor || cursor.documentId !== page.documentId) {
        cursor = { documentId: page.documentId, seq: 0 };
        this.pageCursors.set(this.popupOpen, cursor);
      }
      const entries = [...page.console_errors.map(e => ({ ...e, console: true })), ...page.page_errors.map(e => ({ ...e, console: false }))];
      for (const item of entries.sort((a, b) => a.seq - b.seq)) {
        const raw = item.text ?? item.message;
        if (!Number.isSafeInteger(item.seq) || item.seq <= cursor.seq || typeof raw !== 'string') continue;
        if (item.seq > cursor.seq + 1) this.evicted = ++this.diagSeq;
        cursor.seq = item.seq;
        const message = sanitizeEmbeddedUrls(raw);
        const at = diagnosticTime(item.at);
        if (item.console) this.addDiagnostic('console_errors', { text: sanitizeText(message, 500), level: 'error', at });
        else this.addDiagnostic('page_errors', { message: sanitizeText(message, 1000), at });
      }
    }).catch(() => {});
    await this.diagTail;
    return this.diagnostics(afterSeq);
  }

  async withDownloadCapture<T>(resolveFiles: (() => Promise<Files>) | undefined, check: () => void, work: () => Promise<T>) {
    // Only downloads started during this action (or within its bounded post-action SPA grace window) may use its workspace authority.
    const priorGrace = this.activeGraceDownloadAuthority();
    const capture = { budget: { remaining: Math.min(maxAttachmentBytes, maxRpcAttachmentBytes) }, eligible: (_id: string) => false };
    this.capturingDownloads = true;
    try {
      await this.readDiagnostics(undefined, undefined, undefined, { ...capture, grace: priorGrace }, true);
      this.clearDownloadGrace();
      const excluded = this.activeDownloads;
      const authorized = this.nativeDiagnosticsAvailable ? resolveFiles : undefined;
      check();
      const value = await work();
      capture.eligible = id => !excluded.has(id);
      await this.readDiagnostics(undefined, authorized, check, capture);
      const pending = new Set([...this.activeDownloads].filter(capture.eligible));
      capture.eligible = id => pending.has(id);
      while (authorized && this.nativeDiagnosticsAvailable && !this.closed && !this.dialog &&
          [...this.activeDownloads].some(capture.eligible)) {
        check();
        await new Promise(resolve => setTimeout(resolve, 100));
        await this.readDiagnostics(undefined, authorized, check, capture, true);
      }
      const actorId = this.mode === 'agent' ? this.agentId : this.ownerId;
      if (authorized && this.nativeDiagnosticsAvailable && !this.closed && !this.dialog && actorId && (this.mode === 'agent' || this.mode === 'owner')) {
        const now = Date.now();
        this.clearDownloadGrace();
        this.recentDownloadAuthority = {
          expiresAt: now + 20_000,
          retainUntil: now + 90_000,
          docEpoch: this.docEpoch,
          mode: this.mode,
          actorId,
          excluded: new Set(excluded),
          budget: capture.budget,
          resolveFiles: authorized,
          check,
        };
        if (!shouldUseFastCursor()) {
          this.graceFlushTimer = setTimeout(() => {
            this.graceFlushTimer = undefined;
            if (this.activeGraceDownloadAuthority()) {
              void this.readDiagnostics(undefined, undefined, undefined, undefined, true);
            }
          }, 5_500);
          this.graceFlushTimer.unref();
        }
      }
      return value;
    } finally {
      this.capturingDownloads = false;
    }
  }

  diagnostics(afterSeq?: number): BrowserDiagnosticsSummary {
    const cursor = Math.max(0, Math.floor(afterSeq ?? 0));
    const entries = Object.values(this.rings).flat().filter(e => e.seq > cursor).sort((a, b) => a.seq - b.seq);
    const slice = afterSeq === undefined ? entries.slice(-20) : entries.slice(0, 20);
    const selected = new Set(slice.map(e => e.seq));
    const pick = <T extends { seq: number }>(ring: T[]) => ring.filter(e => selected.has(e.seq)).map(e => ({ ...e }));
    const downloads = pick(this.rings.downloads);
    return {
      console_errors: pick(this.rings.console_errors), page_errors: pick(this.rings.page_errors),
      failed_requests: pick(this.rings.failed_requests), ...(downloads.length ? { downloads } : {}),
      next_diag_seq: slice.at(-1)?.seq ?? Math.max(cursor, this.diagSeq),
      pending_dialog: this.pendingDialog(), dropped: this.evicted > cursor,
    };
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.stopCursorKeepalive();
    const dismiss = this.dismissVisualCursor();
    this.closed = true;
    this.controlEpoch++;
    this.ownerId = null;
    this.agentId = null;
    this.clearDownloadGrace();
    this.stateListeners.clear();
    this.closePromise = dismiss.then(() => this.postBridge('/v1/close', {}, 5_000))
      .then(() => {})
      .catch(() => {});
    return this.closePromise;
  }
}
