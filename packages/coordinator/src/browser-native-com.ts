import { randomUUID, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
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
  includeHidden: boolean;
  docEpoch: number;
}): string {
  const cfg = JSON.stringify({
    selector: options.selector ?? null,
    maxTextChars: options.maxTextChars,
    maxElements: options.maxElements,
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

    function queryDeep(sel, root) {
      try {
        const direct = root.querySelector(sel);
        if (direct) return direct;
      } catch { /* ignore invalid selector */ }
      const stack = [root];
      while (stack.length) {
        const cur = stack.pop();
        const children = cur.children || [];
        for (let i = children.length - 1; i >= 0; i--) {
          const child = children[i];
          if (child.shadowRoot) {
            try {
              const hit = child.shadowRoot.querySelector(sel);
              if (hit) return hit;
            } catch { /* ignore */ }
            stack.push(child.shadowRoot);
          }
          stack.push(child);
        }
      }
      return null;
    }

    function isVisible(el) {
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

    function pushTreeLine(depth, line) {
      if (treeLines.length >= maxTreeLines) {
        treeTruncated = true;
        return;
      }
      const indent = '  '.repeat(Math.min(depth, 10));
      treeLines.push(indent + line);
    }

    function walk(node, depth) {
      if (!node || depth > 40) return;
      if (node.nodeType === 1) {
        const el = node;
        if (SKIP_TAGS.has(el.tagName)) return;
        if (!isVisible(el)) return;
        const role = implicitRole(el);
        const interactive = isInteractive(el, role);
        const isLandmark = role === 'heading' || role === 'navigation' || role === 'main' || role === 'form' || role === 'dialog';
        let ref = null;
        if (interactive) {
          const rect = el.getBoundingClientRect();
          const hasBox = rect.width > 0 && rect.height > 0;
          if (hasBox || cfg.includeHidden || el.tagName === 'OPTION') {
            if (elements.length < cfg.maxElements) {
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
              pushTreeLine(depth, '- ' + role + (name ? ' ' + JSON.stringify(name) : '') + ' [ref=' + ref + ']' + valPart + flagPart);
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

    function queryAllDeep(selector) {
      const out = [];
      const seen = new Set();
      function visit(root) {
        try {
          const list = root.querySelectorAll(selector);
          for (const el of list) {
            if (!seen.has(el)) { seen.add(el); out.push(el); }
          }
        } catch { /* ignore */ }
        const nodes = root.querySelectorAll ? root.querySelectorAll('*') : [];
        for (const n of nodes) {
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

  private postBridge<T>(endpoint: string, payload: Record<string, unknown>, timeoutMs = 20_000): Promise<T> {
    const body = JSON.stringify({ browser_id: this.browserId, ...payload });
    return new Promise<T>((resolve, reject) => {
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
            const status = res.statusCode ?? 500;
            if (status >= 200 && status < 300) {
              resolve(parsed as T);
              return;
            }
            const msg = typeof parsed.error === 'string' && parsed.error ? parsed.error : `Native COM bridge HTTP ${status}`;
            if (status === 403) reject(new CrossnodeError('SCOPE_DENIED', msg));
            else if (status === 404) reject(new CrossnodeError('BROWSER_CLOSED', msg));
            else if (status === 400) reject(new CrossnodeError('INVALID_REQUEST', msg));
            else if (status === 504) reject(new CrossnodeError('TIMEOUT', msg));
            else reject(new CrossnodeError('IO_ERROR', msg));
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

  async executeStep(
    step: NativeComActionStepInput,
    assertControl: () => void,
  ): Promise<void | { final_text: string; final_text_truncated: boolean }> {
    this.requireOpen();
    assertControl();
    if (step.action === 'wait_for' || step.action === 'wait') {
      return this.runWaitFor(step as BrowserActionStepInput, assertControl);
    }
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

  async executeBatch(
    input: { steps: BrowserActionStepInput[]; stop_on_error?: boolean },
    actor?: BrowserActor,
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

  async captureScreenshot(options: BrowserScreenshotOptions = {}): Promise<NativeComScreenshotResult> {
    this.requireOpen();
    const format = options.format ?? 'auto';
    let overlayInjected = false;
    try {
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
      if (bytes.byteLength > MAX_SCREENSHOT_BYTES && format === 'auto' && mimeType === 'image/png') {
        const retry = await this.postBridge<{ base64?: string; mime_type?: string }>(
          '/v1/screenshot',
          { format: 'jpeg' },
          20_000,
        );
        if (typeof retry.base64 === 'string' && retry.base64) {
          bytes = Buffer.from(retry.base64, 'base64');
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
