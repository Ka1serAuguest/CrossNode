import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { ownerUploadPayload, resolveUploadPaths, type UploadContext } from './browser-actions.ts';
import type { BrowserUploadProgress } from '../../contracts/src/browser-target.ts';
import type { StageFiles } from './browser-live.ts';
import { webAiRecipe } from './browser-web-ai-hub.ts';
import { snapshotPriorityElements } from './browser-snapshot-priority.ts';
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
import type { BrowserActor, BrowserLiveFrame, BrowserLiveState } from './browser-live.ts';
import { publicBrowserTarget } from './browser-network.ts';
import type { BrowserDiagnosticsSummary } from './browser-observer.ts';

const OWNER_LEASE_MS = 30_000;
const AUTOMATIC_OWNER_IDLE_MS = 2_500;
const AGENT_LEASE_MS = 10_000;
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

function emptyDiagnostics(): BrowserDiagnosticsSummary {
  return {
    console_errors: [],
    page_errors: [],
    failed_requests: [],
    pending_dialog: null,
    next_diag_seq: 0,
    dropped: false,
  };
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

    const pinned = (${snapshotPriorityElements.toString()})(rootEl, cfg.prioritySelectors);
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

/** Builds a lightweight Shadow-DOM-isolated AGY/CC visual agent cursor & ripple overlay script. */
function buildAgentCursorScript(label: string, ripple: boolean): string {
  return `((point) => {
    const cfg = { ...${JSON.stringify({ label, ripple })}, x: point.x, y: point.y };
    const rootTarget = document.documentElement || document.body;
    if (!rootTarget) return false;

    let ctrl = window.__crossnodeAgentCursor;
    if (!ctrl || !ctrl.host || !ctrl.host.isConnected) {
      document.querySelectorAll('[data-crossnode-agent-cursor="1"]').forEach(el => el.remove());
      const host = document.createElement('div');
      host.setAttribute('data-crossnode-agent-cursor', '1');
      host.setAttribute('aria-hidden', 'true');
      host.style.cssText = 'all:initial;position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;z-index:2147483647;overflow:hidden;contain:layout style;';
      const shadow = host.attachShadow({ mode: 'closed' });
      const style = document.createElement('style');
      style.textContent = [
        ':host{all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;}',
        '.cn-cursor-wrap{position:fixed;left:0;top:0;pointer-events:none;will-change:transform,opacity;opacity:0;transition:transform 180ms cubic-bezier(0.22,1,0.36,1),opacity 220ms ease;}',
        '.cn-cursor-wrap.visible{opacity:1;}',
        '.cn-cursor-svg{display:block;width:24px;height:24px;filter:drop-shadow(0 2px 6px rgba(15,23,42,0.45));}',
        '.cn-pill{position:absolute;left:16px;top:16px;display:inline-flex;align-items:center;gap:5px;padding:3px 9px;border-radius:999px;background:rgba(15,23,42,0.82);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);color:#f8fafc;border:1px solid rgba(255,255,255,0.18);box-shadow:0 4px 14px rgba(0,0,0,0.28);font:500 11px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;white-space:nowrap;letter-spacing:0.01em;}',
        '.cn-dot{width:6px;height:6px;border-radius:50%;background:#60a5fa;box-shadow:0 0 8px rgba(96,165,250,0.9);flex:none;}',
        '.cn-ripple-layer{position:fixed;inset:0;pointer-events:none;overflow:hidden;}',
        '.cn-ripple{position:fixed;left:0;top:0;width:28px;height:28px;margin-left:-14px;margin-top:-14px;border-radius:50%;border:2px solid rgba(96,165,250,0.92);background:rgba(59,130,246,0.16);box-shadow:0 0 0 1px rgba(255,255,255,0.45);pointer-events:none;animation:cn-ripple-expand 460ms cubic-bezier(0.16,1,0.3,1) forwards;}',
        '@keyframes cn-ripple-expand{0%{transform:translate3d(var(--rx),var(--ry),0) scale(0.32);opacity:0.95;}100%{transform:translate3d(var(--rx),var(--ry),0) scale(1.95);opacity:0;}}'
      ].join('');
      const rippleLayer = document.createElement('div');
      rippleLayer.className = 'cn-ripple-layer';

      const wrap = document.createElement('div');
      wrap.className = 'cn-cursor-wrap';
      wrap.style.transform = 'translate3d(' + cfg.x + 'px,' + cfg.y + 'px,0)';

      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('class', 'cn-cursor-svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', 'none');
      const path = document.createElementNS(ns, 'path');
      path.setAttribute('d', 'M3.5 2.5L19.5 11.2L12.6 13.1L9.6 19.8L3.5 2.5Z');
      path.setAttribute('fill', 'rgba(59,130,246,0.82)');
      path.setAttribute('stroke', 'rgba(255,255,255,0.96)');
      path.setAttribute('stroke-width', '1.75');
      path.setAttribute('stroke-linejoin', 'round');
      svg.appendChild(path);

      const pill = document.createElement('div');
      pill.className = 'cn-pill';
      const dot = document.createElement('span');
      dot.className = 'cn-dot';
      const labelEl = document.createElement('span');
      pill.append(dot, labelEl);

      wrap.append(svg, pill);
      shadow.append(style, rippleLayer, wrap);
      rootTarget.append(host);

      ctrl = {
        host,
        wrap,
        labelEl,
        rippleLayer,
        fadeTimer: null,
      };
      try {
        Object.defineProperty(window, '__crossnodeAgentCursor', {
          value: ctrl,
          configurable: true,
          writable: true,
          enumerable: false,
        });
      } catch {
        window.__crossnodeAgentCursor = ctrl;
      }
    }

    if (ctrl.fadeTimer) {
      clearTimeout(ctrl.fadeTimer);
      ctrl.fadeTimer = null;
    }
    ctrl.host.style.display = '';
    ctrl.host.style.visibility = '';
    ctrl.labelEl.textContent = String(cfg.label || '');
    ctrl.wrap.style.transform = 'translate3d(' + cfg.x + 'px,' + cfg.y + 'px,0)';
    ctrl.wrap.classList.add('visible');

    if (cfg.ripple) {
      const ring = document.createElement('span');
      ring.className = 'cn-ripple';
      ring.style.setProperty('--rx', cfg.x + 'px');
      ring.style.setProperty('--ry', cfg.y + 'px');
      ctrl.rippleLayer.append(ring);
      setTimeout(() => { ring.remove(); }, 500);
    }

    ctrl.fadeTimer = setTimeout(() => {
      if (ctrl && ctrl.wrap) ctrl.wrap.classList.remove('visible');
    }, 2500);
    return true;
  })`;
}

function buildAgentCursorHideScript(): string {
  return `(() => {
    const ctrl = window.__crossnodeAgentCursor;
    if (ctrl) {
      if (ctrl.fadeTimer) {
        clearTimeout(ctrl.fadeTimer);
        ctrl.fadeTimer = null;
      }
      if (ctrl.wrap) ctrl.wrap.classList.remove('visible');
      if (ctrl.rippleLayer) ctrl.rippleLayer.textContent = '';
      if (ctrl.host) {
        ctrl.host.style.display = 'none';
        ctrl.host.style.visibility = 'hidden';
      }
    }
    document.querySelectorAll('[data-crossnode-agent-cursor="1"]').forEach(el => {
      el.style.display = 'none';
      el.style.visibility = 'hidden';
    });
    return true;
  })()`;
}

function buildAgentCursorDismissScript(): string {
  return `(() => {
    const ctrl = window.__crossnodeAgentCursor;
    if (ctrl && ctrl.fadeTimer) {
      clearTimeout(ctrl.fadeTimer);
      ctrl.fadeTimer = null;
    }
    document.querySelectorAll('[data-crossnode-agent-cursor="1"]').forEach(el => el.remove());
    try { delete window.__crossnodeAgentCursor; } catch { window.__crossnodeAgentCursor = undefined; }
    return true;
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
    return {mode: chosen, x: rect.left + rect.width/2, y: rect.top + rect.height/2};
  })()`;
}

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
      if (!(el instanceof Element) || !el.isConnected || isInternalOverlay(el)) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    }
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
    return { ok: true, x: center.x, y: center.y, alreadyFocused };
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
  private width: number;
  private height: number;
  private ownerId: string | null = null;
  private ownerExpires = 0;
  private automaticOwner = false;
  private agentId: string | null = null;
  private agentExpires = 0;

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

  private applyBridgeState(next: Partial<NativeComBridgeState>): void {
    let changed = false;
    if (typeof next.url === 'string' && next.url.trim().length > 0 && next.url !== this.url) {
      this.url = next.url;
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
    if (typeof next.loading === 'boolean' && next.loading !== this.loading) {
      this.loading = next.loading;
      changed = true;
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

  private async showAgentCursor(x: number, y: number, label: string, ripple: boolean): Promise<void> {
    if (this.closed) return;
    this.cursorActive = true;
    await this.evalRaw(`${buildAgentCursorScript(label, ripple)}(${JSON.stringify({ x, y })})`, false, 2_000).catch(() => {});
  }

  private async hideAgentCursor(): Promise<void> {
    if (this.closed) return;
    await this.evalRaw(buildAgentCursorHideScript(), false, 2_000).catch(() => {});
  }

  private async dismissAgentCursor(): Promise<void> {
    if (this.closed || !this.cursorActive) return;
    this.cursorActive = false;
    await this.evalRaw(buildAgentCursorDismissScript(), false, 2_000).catch(() => {});
  }

  private async locateTargetPoint(spec: InputTarget, label: string, ripple: boolean, destination?: InputTarget) {
    type Point = { x: number; y: number };
    const script = `(() => {
      const from = ${buildLocateTargetScript(spec)};
      if (!from.ok) return from;
      const to = ${destination ? buildLocateTargetScript(destination) : 'null'};
      if (to && !to.ok) return to;
      try { ${buildAgentCursorScript(label, ripple)}(from); } catch { /* optional overlay */ }
      return { ...from, to };
    })()`;
    const res = await this.evalRaw<{
      ok?: boolean; code?: string; message?: string;
      x?: number; y?: number; alreadyFocused?: boolean; to?: Point;
    } | null>(script);
    if (!res || res.ok !== true || typeof res.x !== 'number' || typeof res.y !== 'number') {
      fail(
        typeof res?.code === 'string' && res.code ? res.code : 'ELEMENT_NOT_ACTIONABLE',
        typeof res?.message === 'string' && res.message ? res.message : 'Unable to locate target element.',
      );
    }
    this.cursorActive = true;
    return { x: res.x, y: res.y, alreadyFocused: Boolean(res.alreadyFocused), to: res.to };
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    this.requireOpen();
    const result = this.tail.then(async () => {
      this.requireOpen();
      return work();
    });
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
      device_scale_factor: 1,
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
    this.agentId = actor.session_id;
    this.agentExpires = Date.now() + AGENT_LEASE_MS;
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
        if (actor && this.mode === 'agent') {
          this.agentExpires = Date.now() + AGENT_LEASE_MS;
        }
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
      await this.dismissAgentCursor();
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
    await this.dismissAgentCursor();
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
    this.controlEpoch++;
    this.record?.('control.returned', { control_epoch: this.controlEpoch });
    this.emitState();
    return this.state();
  }

  async releaseAgent(sessionId: string): Promise<BrowserLiveState> {
    idSchema.parse(sessionId);
    this.requireOpen();
    if (this.mode === 'agent' && this.agentId === sessionId) {
      this.agentId = null;
      this.agentExpires = 0;
      await this.dismissAgentCursor();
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
    const res = await this.postBridge<{ result_json?: string }>(
      '/v1/eval',
      { script, ...(usePopup ? { use_popup: true } : {}) },
      timeoutMs,
    );
    return parseEvalJsonResult(res.result_json ?? 'null') as T;
  }

  async navigateRaw(url: string, waitMs = 15_000): Promise<NativeComBridgeState> {
    this.requireOpen();
    const trimmed = url.trim();
    const lower = trimmed.toLowerCase();
    if (lower === 'back' || lower === 'forward' || lower === 'reload') {
      const next = await this.postBridge<NativeComBridgeState>(
        '/v1/nav',
        { op: lower, wait_ms: waitMs },
        waitMs + 5_000,
      );
      this.applyBridgeState(next);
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
    return next;
  }

  async captureSnapshot(options: NativeComSnapshotOptions = {}): Promise<NativeComSnapshotData> {
    this.requireOpen();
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
    const raw = await this.evalRaw<{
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
        this.url = data.url;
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

    if (options.som_annotate) {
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
      const target = await this.evalRaw<{ mode: 'input' | 'file_chooser' | 'paste' | 'drop'; x: number; y: number } | null>(
        uploadTargetScript(step, true, origin));
      if (!target || !['input', 'file_chooser', 'drop', 'paste'].includes(target.mode))
        fail('ELEMENT_NOT_ACTIONABLE', 'Choose an available upload target.');
      if (!files.length && target.mode !== 'input') fail('INVALID_REQUEST', 'Only file inputs can be cleared.');
      check();
      const rechecked = await resolveUploadPaths(ctx, step.paths);
      check();
      if (files.length !== rechecked.length || files.some((file, i) => file !== rechecked[i]))
        fail('SCOPE_DENIED', 'Upload paths changed while selecting the target.');
      const timeout = Math.min(15000, Math.max(1000, step.timeout_ms ?? 5000));
      await this.postBridge('/v1/upload', {
        mode: target.mode, files, timeout_ms: timeout, expected_origin: origin,
        ...(target.mode === 'file_chooser' ? { click_x: target.x, click_y: target.y }
          : { target_script: uploadTargetScript({ ...step, upload_mode: target.mode }, false, origin) }),
      }, timeout + 15000);
      progress('done');
    } catch (error) {
      progress('error');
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

  async executeStep(
    step: NativeComActionStepInput,
    assertControl: () => void,
    upload: UploadContext = {},
  ): Promise<void | { final_text: string; final_text_truncated: boolean }> {
    this.requireOpen();
    assertControl();
    if (step.action === 'upload' || step.action === 'drop_files') return this.upload(step, assertControl, upload);
    if (step.action === 'wait_for' || step.action === 'wait') {
      return this.runWaitFor(step as BrowserActionStepInput, assertControl);
    }

    const modMask = modifiersToBitmask(step.modifiers);

    if (step.action === 'click' || step.action === 'dblclick') {
      const target = await this.locateTargetPoint(step, step.action === 'dblclick' ? '双击' : '点击', true);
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
      const target = await this.locateTargetPoint(step, '悬停', false);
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
      const from = await this.locateTargetPoint(step, '拖拽', true, {
        ref: step.target_ref,
        selector: step.target_selector,
        point: step.target_point,
      });
      assertControl();
      const to = from.to;
      if (!to) fail('ELEMENT_NOT_ACTIONABLE', 'Unable to locate drag destination.');
      const handled = await this.postInput({
        kind: 'drag',
        from_x: from.x,
        from_y: from.y,
        to_x: to.x,
        to_y: to.y,
        steps: 8,
        ...(modMask > 0 ? { modifiers: modMask } : {}),
      });
      if (handled) {
        await this.showAgentCursor(to.x, to.y, '拖拽', false);
      } else {
        await this.runLegacyDomAction(step);
      }
      return;
    }

    if (step.action === 'scroll') {
      const hasTarget = Boolean(step.ref || step.selector || step.point);
      const pos = hasTarget
        ? await this.locateTargetPoint(step, '滚动', false)
        : {
            x: Math.round((this.width > 0 ? this.width : 800) / 2),
            y: Math.round((this.height > 0 ? this.height : 600) / 2),
            alreadyFocused: false,
          };
      assertControl();
      const deltaX = typeof step.delta_x === 'number' && Number.isFinite(step.delta_x) ? step.delta_x : 0;
      const deltaY = typeof step.delta_y === 'number' && Number.isFinite(step.delta_y) ? step.delta_y : 480;
      if (!hasTarget) await this.showAgentCursor(pos.x, pos.y, '滚动', false);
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
      }, '输入', true);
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
        const target = await this.locateTargetPoint(step, '点击', true);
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
      assertControl();
      const handled = await this.postInput(keyAction);
      if (!handled) await this.runLegacyDomAction(step);
      return;
    }

    await this.runLegacyDomAction(step);
  }

  async executeBatch(
    input: { steps: BrowserActionStepInput[]; stop_on_error?: boolean },
    actor?: BrowserActor,
    upload: UploadContext = actor ?? {},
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
          const result = await this.executeStep(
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
    const format = options.format ?? 'auto';
    let overlayInjected = false;
    try {
      await this.hideAgentCursor();
      let elementClip: { x: number; y: number; width: number; height: number; vw: number; vh: number } | null = null;
      if (options.ref || options.selector) {
        const clipRes = await this.evalRaw<{ found?: boolean; x?: number; y?: number; width?: number; height?: number; vw?: number; vh?: number }>(
          `(() => {
            const ref = ${JSON.stringify(options.ref ?? null)};
            const selector = ${JSON.stringify(options.selector ?? null)};
            let el = null;
            if (ref && window.__crossnodeRefMap && window.__crossnodeRefMap[ref]) {
              el = window.__crossnodeRefMap[ref];
            } else if (selector) {
              try { el = document.querySelector(selector); } catch { return { found: false }; }
            }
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
        { format },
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
          { format: 'jpeg' },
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
      if (overlayInjected) {
        await this.evalRaw(buildSomOverlayScript(false)).catch(() => {});
      }
    }
  }

  diagnostics(): BrowserDiagnosticsSummary {
    return emptyDiagnostics();
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.controlEpoch++;
    this.ownerId = null;
    this.agentId = null;
    this.stateListeners.clear();
    this.closePromise = this.postBridge('/v1/close', {}, 5_000)
      .then(() => {})
      .catch(() => {});
    return this.closePromise;
  }
}
