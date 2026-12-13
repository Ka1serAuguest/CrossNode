export interface EdgeBridgeExtensionConfig {
  port: number;
  token: string;
  profileId: string;
  instanceId: string;
}

export interface EdgeBridgeExtensionFiles {
  'manifest.json': string;
  'bridge-config.json': string;
  'background.js': string;
}

const EDGE_BRIDGE_BACKGROUND_JS = String.raw`(() => {
  'use strict';

  const ALARM_NAME = 'cns-keepalive';
  const HEARTBEAT_MS = 18000;
  const RING_LIMIT = 100;

  let ws = null;
  let connecting = false;
  let reconnectTimer = null;
  let heartbeatTimer = null;
  let reconnectAttempt = 0;

  /** @type {Map<number, { seq: number, items: Array<object> }>} */
  const networkByTab = new Map();

  function sanitizeUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
    try {
      const u = new URL(rawUrl.trim());
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        return u.origin + u.pathname;
      }
      if (u.protocol === 'ws:' || u.protocol === 'wss:') {
        return u.protocol + '//' + u.host + u.pathname;
      }
      if (u.protocol === 'file:') {
        return 'file://[redacted]';
      }
      return u.protocol + '//';
    } catch {
      return '';
    }
  }

  function pushTabNetwork(tabId, entry) {
    if (typeof tabId !== 'number' || tabId < 0) return;
    let ring = networkByTab.get(tabId);
    if (!ring) {
      ring = { seq: 0, items: [] };
      networkByTab.set(tabId, ring);
    }
    const seq = ++ring.seq;
    ring.items.push({ seq, ...entry });
    if (ring.items.length > RING_LIMIT) {
      ring.items.shift();
    }
  }

  chrome.webRequest.onCompleted.addListener(
    (details) => {
      if (details.tabId < 0) return;
      pushTabNetwork(details.tabId, {
        kind: 'completed',
        method: details.method || 'GET',
        url: sanitizeUrl(details.url),
        resourceType: details.type || 'other',
        statusCode: details.statusCode,
        fromCache: Boolean(details.fromCache),
        at: new Date().toISOString(),
      });
    },
    { urls: ['<all_urls>'] }
  );

  chrome.webRequest.onErrorOccurred.addListener(
    (details) => {
      if (details.tabId < 0) return;
      pushTabNetwork(details.tabId, {
        kind: 'error',
        method: details.method || 'GET',
        url: sanitizeUrl(details.url),
        resourceType: details.type || 'other',
        error: String(details.error || 'UNKNOWN_ERROR').slice(0, 300),
        at: new Date().toISOString(),
      });
    },
    { urls: ['<all_urls>'] }
  );

  function installMainWorldConsoleCollector() {
    try {
      if (window.__cnsConsoleCollectorInstalled) return true;
      const state = {
        seq: 0,
        console: [],
        errors: [],
      };
      const limit = 100;
      const cleanText = (val, maxLen) => {
        let s;
        if (typeof val === 'string') {
          s = val;
        } else if (val instanceof Error) {
          s = val.message || String(val);
        } else {
          try {
            s = JSON.stringify(val);
          } catch {
            s = String(val);
          }
        }
        s = String(s ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
        return s.length > maxLen ? s.slice(0, maxLen - 1) + '…' : s;
      };
      const pushConsole = (level, args) => {
        const text = Array.from(args).map((a) => cleanText(a, 300)).join(' ').slice(0, 500);
        state.console.push({
          seq: ++state.seq,
          level,
          text,
          at: new Date().toISOString(),
        });
        if (state.console.length > limit) state.console.shift();
      };
      const origError = console.error;
      const origWarn = console.warn;
      console.error = function (...args) {
        try { pushConsole('error', args); } catch {}
        return origError.apply(this, args);
      };
      console.warn = function (...args) {
        try { pushConsole('warning', args); } catch {}
        return origWarn.apply(this, args);
      };
      window.addEventListener('error', (ev) => {
        try {
          state.errors.push({
            seq: ++state.seq,
            message: cleanText(ev.message || (ev.error && ev.error.message) || 'Uncaught error', 1000),
            stack: ev.error && ev.error.stack ? cleanText(ev.error.stack, 2000) : undefined,
            at: new Date().toISOString(),
          });
          if (state.errors.length > limit) state.errors.shift();
        } catch {}
      });
      window.addEventListener('unhandledrejection', (ev) => {
        try {
          const reason = ev.reason;
          const msg = reason instanceof Error ? reason.message : cleanText(reason, 1000);
          state.errors.push({
            seq: ++state.seq,
            message: 'Unhandled rejection: ' + msg,
            stack: reason instanceof Error && reason.stack ? cleanText(reason.stack, 2000) : undefined,
            at: new Date().toISOString(),
          });
          if (state.errors.length > limit) state.errors.shift();
        } catch {}
      });
      Object.defineProperty(window, '__cnsConsoleCollectorInstalled', {
        value: true,
        enumerable: false,
        configurable: true,
      });
      Object.defineProperty(window, '__cnsConsoleState', {
        value: state,
        enumerable: false,
        configurable: true,
      });
      return true;
    } catch {
      return false;
    }
  }

  function readMainWorldConsoleCollector() {
    try {
      const state = window.__cnsConsoleState;
      if (!state) return { console: [], errors: [] };
      return {
        console: Array.isArray(state.console) ? state.console.slice(-100) : [],
        errors: Array.isArray(state.errors) ? state.errors.slice(-100) : [],
      };
    } catch {
      return { console: [], errors: [] };
    }
  }

  async function maybeInjectCollector(tabId, url) {
    if (typeof tabId !== 'number' || tabId < 0) return;
    if (typeof url !== 'string' || (!url.startsWith('http://') && !url.startsWith('https://'))) return;
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: installMainWorldConsoleCollector,
      });
    } catch {
      // Ignore restricted or unloaded frames.
    }
  }

  function sendJson(payload) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  function pushEvent(event, data) {
    sendJson({ type: 'event', event, data });
  }

  chrome.tabs.onCreated.addListener((tab) => {
    if (typeof tab.id !== 'number') return;
    pushEvent('tab.created', {
      tabId: tab.id,
      windowId: tab.windowId,
      openerTabId: typeof tab.openerTabId === 'number' ? tab.openerTabId : null,
      url: tab.url || tab.pendingUrl || '',
      title: tab.title || '',
      status: tab.status || 'loading',
      active: Boolean(tab.active),
    });
  });

  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.status === 'loading' || changeInfo.status === 'complete') {
      void maybeInjectCollector(tabId, tab.url || changeInfo.url || '');
    }
    if (
      changeInfo.url !== undefined ||
      changeInfo.title !== undefined ||
      changeInfo.status !== undefined
    ) {
      pushEvent('tab.updated', {
        tabId,
        windowId: tab.windowId,
        url: tab.url || tab.pendingUrl || '',
        title: tab.title || '',
        status: tab.status || changeInfo.status || 'complete',
        active: Boolean(tab.active),
      });
    }
  });

  chrome.tabs.onActivated.addListener((activeInfo) => {
    chrome.tabs.get(activeInfo.tabId).then((tab) => {
      const payload = {
        tabId: tab.id,
        windowId: tab.windowId,
        url: tab.url || tab.pendingUrl || '',
        title: tab.title || '',
        status: tab.status || 'complete',
        active: true,
      };
      pushEvent('tab.activated', payload);
      pushEvent('tab.updated', payload);
    }).catch(() => {});
  });

  chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
    networkByTab.delete(tabId);
    pushEvent('tab.removed', {
      tabId,
      windowId: removeInfo.windowId,
      isWindowClosing: Boolean(removeInfo.isWindowClosing),
    });
  });

  chrome.windows.onRemoved.addListener((windowId) => {
    pushEvent('window.removed', { windowId });
  });

  function isBlankUrl(url) {
    if (!url) return true;
    const u = String(url).trim().toLowerCase();
    return (
      u === '' ||
      u === 'about:blank' ||
      u.startsWith('edge://newtab') ||
      u.startsWith('chrome://newtab')
    );
  }

  function makeRpcError(code, message) {
    const err = new Error(message);
    err.code = code;
    return err;
  }

  function serializeTab(tab) {
    return {
      tabId: tab.id,
      windowId: tab.windowId,
      url: tab.url || tab.pendingUrl || '',
      title: tab.title || '',
      status: tab.status || 'complete',
      active: Boolean(tab.active),
    };
  }

  async function waitForTabLoad(tabId, timeoutMs, waitOptions = {}) {
    const deadlineMs = Math.max(500, Math.min(120000, Number(timeoutMs) || 30000));
    const expectLeaveBlank = Boolean(waitOptions.expectLeaveBlank);
    const expectCycle = Boolean(waitOptions.expectCycle);
    return new Promise((resolve, reject) => {
      let settled = false;
      let sawActivity = !expectCycle;
      let timer = null;
      let pollTimer = null;

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (pollTimer) clearInterval(pollTimer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        chrome.tabs.onRemoved.removeListener(onRemoved);
      };

      const finishOk = (tab) => {
        if (settled) return;
        settled = true;
        cleanup();
        void maybeInjectCollector(tabId, tab.url || '');
        resolve(serializeTab(tab));
      };

      const finishErr = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const isReady = (tab) => {
        if (!tab || tab.status !== 'complete' || tab.pendingUrl) return false;
        if (expectLeaveBlank && isBlankUrl(tab.url)) return false;
        if (!sawActivity) return false;
        return true;
      };

      function onUpdated(updatedId, changeInfo, tab) {
        if (updatedId !== tabId) return;
        if (changeInfo.status === 'loading' || changeInfo.url !== undefined) {
          sawActivity = true;
        }
        if (changeInfo.status === 'complete') {
          sawActivity = true;
        }
        if (isReady(tab)) {
          finishOk(tab);
        }
      }

      function onRemoved(removedId) {
        if (removedId !== tabId) return;
        finishErr(makeRpcError('NOT_FOUND', 'Edge tab closed during navigation.'));
      }

      chrome.tabs.onUpdated.addListener(onUpdated);
      chrome.tabs.onRemoved.addListener(onRemoved);

      timer = setTimeout(() => {
        chrome.tabs.get(tabId).then((tab) => {
          finishOk(tab);
        }).catch(() => {
          finishErr(makeRpcError('TIMEOUT', 'Navigation timed out after ' + deadlineMs + 'ms.'));
        });
      }, deadlineMs);

      pollTimer = setInterval(() => {
        chrome.tabs.get(tabId).then((tab) => {
          if (tab.status === 'loading' || tab.pendingUrl) sawActivity = true;
          if (isReady(tab)) finishOk(tab);
        }).catch(() => {
          finishErr(makeRpcError('NOT_FOUND', 'Edge tab is no longer available.'));
        });
      }, 60);

      // If expectCycle was requested, allow fast cached/same-document navigations to settle after 250ms if already complete.
      if (expectCycle) {
        setTimeout(() => {
          sawActivity = true;
        }, 250);
      }

      chrome.tabs.get(tabId).then((tab) => {
        if (isReady(tab)) finishOk(tab);
      }).catch(() => {
        finishErr(makeRpcError('NOT_FOUND', 'Edge tab not found.'));
      });
    });
  }

  function captureDomSnapshotInPage(opts) {
    const detail = opts && opts.detail === 'full' ? 'full' : 'compact';
    const rootSelector = opts && typeof opts.selector === 'string' && opts.selector.trim() ? opts.selector.trim() : null;
    const maxTextChars = Math.max(1, Number(opts && opts.maxTextChars) || (detail === 'full' ? 60000 : 4000));
    const maxElements = Math.max(0, Number(opts && opts.maxElements) || (detail === 'full' ? 100 : 40));
    const includeHidden = Boolean(opts && opts.includeHidden);

    if (!globalThis.__cnsDocEpoch) {
      globalThis.__cnsDocEpoch = 1;
    }
    globalThis.__cnsSnapshotSeq = (Number(globalThis.__cnsSnapshotSeq) || 0) + 1;
    globalThis.__cnsPageRev = (Number(globalThis.__cnsPageRev) || 0) + 1;
    const snapshotId = globalThis.__cnsSnapshotSeq;
    const docEpoch = globalThis.__cnsDocEpoch;
    const pageRevision = globalThis.__cnsPageRev;

    const refMap = new Map();
    globalThis.__cnsEdgeRefs = refMap;

    function queryDeep(root, selector) {
      try {
        const direct = root.querySelector(selector);
        if (direct) return direct;
      } catch {
        return null;
      }
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let cur = walker.nextNode();
      while (cur) {
        if (cur.shadowRoot) {
          const found = queryDeep(cur.shadowRoot, selector);
          if (found) return found;
        }
        cur = walker.nextNode();
      }
      return null;
    }

    const startRoot = rootSelector
      ? queryDeep(document, rootSelector)
      : (document.body || document.documentElement);

    if (rootSelector && !startRoot) {
      return {
        snapshot_id: snapshotId,
        doc_epoch: docEpoch,
        page_revision: pageRevision,
        url: location.href,
        title: document.title || '',
        tree: '[no element matched selector: ' + rootSelector + ']',
        tree_truncated: false,
        diff_applied: false,
        refs: [],
        elements: [],
        elements_truncated: false,
        text: '',
        text_truncated: false,
        viewport: {
          width: window.innerWidth || 1280,
          height: window.innerHeight || 800,
          scrollX: window.scrollX || 0,
          scrollY: window.scrollY || 0,
          devicePixelRatio: window.devicePixelRatio || 1,
        },
      };
    }

    const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK', 'HEAD']);
    const ACTIONABLE_ROLES = new Set([
      'button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio',
      'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option',
      'slider', 'spinbutton', 'listbox', 'treeitem',
    ]);

    function cleanStr(raw, maxLen = 200) {
      const s = String(raw ?? '').replace(/\s+/g, ' ').trim();
      return s.length > maxLen ? s.slice(0, maxLen - 1) + '…' : s;
    }

    function isElementVisible(el) {
      if (!(el instanceof Element)) return false;
      if (SKIP_TAGS.has(el.tagName)) return false;
      if (includeHidden) return true;
      if (el.hasAttribute('hidden')) return false;
      if (el.getAttribute('aria-hidden') === 'true') return false;
      const style = window.getComputedStyle(el);
      if (!style) return false;
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
        return false;
      }
      if (el.tagName === 'OPTION') return true;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 && rect.height <= 0 && document.activeElement !== el) {
        if (style.display !== 'contents') return false;
      }
      return true;
    }

    function inferRole(el) {
      const explicit = (el.getAttribute('role') || '').trim().split(/\s+/)[0]?.toLowerCase();
      if (explicit) return explicit;
      const tag = el.tagName.toUpperCase();
      if (tag === 'A' && el.hasAttribute('href')) return 'link';
      if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
      if (tag === 'TEXTAREA') return 'textbox';
      if (tag === 'SELECT') return el.hasAttribute('multiple') || Number(el.getAttribute('size')) > 1 ? 'listbox' : 'combobox';
      if (tag === 'OPTION') return 'option';
      if (tag === 'IMG') return 'img';
      if (/^H[1-6]$/.test(tag)) return 'heading';
      if (tag === 'NAV') return 'navigation';
      if (tag === 'MAIN') return 'main';
      if (tag === 'FORM') return 'form';
      if (tag === 'INPUT') {
        const t = (el.getAttribute('type') || 'text').toLowerCase();
        if (t === 'hidden') return 'hidden';
        if (t === 'button' || t === 'submit' || t === 'reset' || t === 'image') return 'button';
        if (t === 'checkbox') return 'checkbox';
        if (t === 'radio') return 'radio';
        if (t === 'search') return 'searchbox';
        if (t === 'range') return 'slider';
        if (t === 'number') return 'spinbutton';
        return 'textbox';
      }
      const ce = el.getAttribute('contenteditable');
      if (ce === '' || ce === 'true' || ce === 'plaintext-only') return 'textbox';
      return tag.toLowerCase();
    }

    function isEditableRoot(el) {
      const ce = el.getAttribute('contenteditable');
      if (ce === '' || ce === 'true' || ce === 'plaintext-only') return true;
      if (el instanceof HTMLElement && el.isContentEditable) {
        const parent = el.parentElement;
        return !parent || !parent.isContentEditable;
      }
      return false;
    }

    function isInteractive(el, role) {
      const tag = el.tagName.toUpperCase();
      if (tag === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'hidden') return false;
      if (ACTIONABLE_ROLES.has(role)) {
        // Avoid assigning duplicate textbox refs to non-explicit child nodes inside a contenteditable root.
        if (role === 'textbox' && tag !== 'INPUT' && tag !== 'TEXTAREA' && !el.getAttribute('role') && !isEditableRoot(el)) {
          return false;
        }
        return true;
      }
      if (tag === 'BUTTON' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'SUMMARY') return true;
      if (tag === 'A' && el.hasAttribute('href')) return true;
      if (tag === 'INPUT') return true;
      if (isEditableRoot(el)) return true;
      if (el.hasAttribute('onclick')) return true;
      const tabIdx = el.getAttribute('tabindex');
      if (tabIdx !== null && Number(tabIdx) >= 0 && !['BODY', 'MAIN', 'DIV', 'SECTION', 'ARTICLE'].includes(tag)) {
        return true;
      }
      return false;
    }

    function computeAccessibleName(el) {
      const ariaLabel = el.getAttribute('aria-label');
      if (ariaLabel && ariaLabel.trim()) return cleanStr(ariaLabel, 160);
      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        const parts = labelledBy
          .split(/\s+/)
          .map((id) => document.getElementById(id)?.textContent || '')
          .filter(Boolean);
        if (parts.length) return cleanStr(parts.join(' '), 160);
      }
      if (el.id) {
        try {
          const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
          if (lbl && lbl.textContent) return cleanStr(lbl.textContent, 160);
        } catch {}
      }
      const wrappingLabel = el.closest && el.closest('label');
      if (wrappingLabel && wrappingLabel !== el) {
        const cloneText = cleanStr(wrappingLabel.textContent || '', 160);
        if (cloneText) return cloneText;
      }
      const placeholder = el.getAttribute('placeholder');
      if (placeholder && placeholder.trim()) return cleanStr(placeholder, 160);
      const alt = el.getAttribute('alt');
      if (alt && alt.trim()) return cleanStr(alt, 160);
      const title = el.getAttribute('title');
      if (title && title.trim()) return cleanStr(title, 160);
      if (el.tagName === 'INPUT') {
        const val = el.value;
        const t = (el.getAttribute('type') || 'text').toLowerCase();
        if (['button', 'submit', 'reset'].includes(t) && val) return cleanStr(val, 160);
      }
      return cleanStr(el.innerText || el.textContent || '', 160);
    }

    function deepActiveElement() {
      let a = document.activeElement;
      while (a && a.shadowRoot && a.shadowRoot.activeElement) {
        a = a.shadowRoot.activeElement;
      }
      return a;
    }

    const activeEl = deepActiveElement();
    const refs = [];
    const elements = [];
    const treeLines = [];
    let elementsTruncated = false;
    let refCounter = 0;

    function visit(node, depth) {
      if (!node) return;
      if (node instanceof Element) {
        if (!isElementVisible(node)) return;
        const role = inferRole(node);
        const tag = node.tagName.toLowerCase();
        const interactive = isInteractive(node, role);
        const isHeading = role === 'heading' || /^h[1-6]$/.test(tag);

        if (interactive) {
          if (elements.length >= maxElements) {
            elementsTruncated = true;
          } else {
            const ref = 'e' + (++refCounter);
            refMap.set(ref, node);
            const rect = node.getBoundingClientRect();
            const bbox = {
              x: Math.round(rect.left),
              y: Math.round(rect.top),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
            };
            const name = computeAccessibleName(node);
            const text = cleanStr(node.innerText || node.textContent || name, 160);
            const typeAttr = node.getAttribute('type');
            let value;
            if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement) {
              const t = (typeAttr || '').toLowerCase();
              value = t === 'password' ? (node.value ? '••••••••' : '') : cleanStr(node.value, 400);
            } else if (isEditableRoot(node)) {
              value = cleanStr(node.innerText || node.textContent || '', 400);
            }
            const disabled = Boolean(
              (node instanceof HTMLButtonElement ||
                node instanceof HTMLInputElement ||
                node instanceof HTMLSelectElement ||
                node instanceof HTMLTextAreaElement) &&
                node.disabled
            ) || node.getAttribute('aria-disabled') === 'true';

            let checked;
            if (node instanceof HTMLInputElement && (node.type === 'checkbox' || node.type === 'radio')) {
              checked = node.indeterminate ? 'mixed' : Boolean(node.checked);
            } else if (node.hasAttribute('aria-checked')) {
              const ac = node.getAttribute('aria-checked');
              checked = ac === 'mixed' ? 'mixed' : ac === 'true';
            }

            let expanded;
            if (node.hasAttribute('aria-expanded')) {
              expanded = node.getAttribute('aria-expanded') === 'true';
            } else if (tag === 'details') {
              expanded = node.hasAttribute('open');
            }

            const selected = node instanceof HTMLOptionElement
              ? Boolean(node.selected)
              : node.getAttribute('aria-selected') === 'true'
                ? true
                : undefined;
            const focused = activeEl === node;

            refs.push({
              ref,
              snapshot_id: snapshotId,
              doc_epoch: docEpoch,
              frame_id: 'main',
              backend_dom_node_id: refCounter,
              role,
              name,
              tag,
              ...(value !== undefined ? { value } : {}),
              ...(disabled ? { disabled: true } : {}),
              ...(checked !== undefined ? { checked } : {}),
              ...(expanded !== undefined ? { expanded } : {}),
              ...(selected !== undefined ? { selected } : {}),
              ...(focused ? { focused: true } : {}),
              bbox,
            });

            elements.push({
              ref,
              tag,
              role,
              id: node.id || null,
              name: node.getAttribute('name') || (name || null),
              text,
              type: typeAttr || null,
              ...(value !== undefined ? { value } : {}),
              ...(disabled ? { disabled: true } : {}),
              ...(checked !== undefined ? { checked } : {}),
              ...(expanded !== undefined ? { expanded } : {}),
            });

            const indent = '  '.repeat(Math.min(depth, 8));
            const flags = [
              '[ref=' + ref + ']',
              value ? 'value=' + JSON.stringify(value.slice(0, 120)) : '',
              checked !== undefined ? '[checked=' + checked + ']' : '',
              expanded !== undefined ? '[expanded=' + expanded + ']' : '',
              disabled ? '[disabled]' : '',
              focused ? '[focused]' : '',
            ].filter(Boolean).join(' ');
            treeLines.push((indent + '- ' + role + (name ? ' ' + JSON.stringify(name) : '') + ' ' + flags).trimEnd());
          }
        } else if (isHeading) {
          const headingText = cleanStr(node.innerText || node.textContent || '', 160);
          if (headingText) {
            const indent = '  '.repeat(Math.min(depth, 8));
            treeLines.push(indent + '- heading ' + JSON.stringify(headingText));
          }
        }

        const nextDepth = interactive || isHeading ? depth + 1 : depth;
        if (node.shadowRoot) {
          for (const child of node.shadowRoot.children) {
            visit(child, nextDepth);
          }
        }
        for (const child of node.children) {
          visit(child, nextDepth);
        }
        return;
      }

      if (node.children) {
        for (const child of node.children) {
          visit(child, depth);
        }
      }
    }

    if (startRoot) {
      visit(startRoot, 0);
    }

    let rawText = '';
    if (startRoot instanceof HTMLElement) {
      rawText = startRoot.innerText || startRoot.textContent || '';
    } else if (startRoot) {
      rawText = startRoot.textContent || '';
    }
    rawText = rawText.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    const textTruncated = rawText.length > maxTextChars;
    const text = textTruncated ? rawText.slice(0, maxTextChars) : rawText;

    const maxTreeChars = detail === 'full' ? 40000 : 12000;
    const fullTree = treeLines.join('\n');
    const treeTruncated = fullTree.length > maxTreeChars;
    const tree = treeTruncated ? fullTree.slice(0, maxTreeChars) : fullTree;

    const scrollEl = document.scrollingElement || document.documentElement;
    return {
      snapshot_id: snapshotId,
      doc_epoch: docEpoch,
      page_revision: pageRevision,
      url: location.href,
      title: document.title || '',
      tree,
      tree_truncated: treeTruncated,
      diff_applied: false,
      refs,
      elements,
      elements_truncated: elementsTruncated,
      text,
      text_truncated: textTruncated,
      viewport: {
        width: window.innerWidth || 1280,
        height: window.innerHeight || 800,
        scrollX: Math.round(window.scrollX || 0),
        scrollY: Math.round(window.scrollY || 0),
        scrollWidth: scrollEl ? scrollEl.scrollWidth : (window.innerWidth || 1280),
        scrollHeight: scrollEl ? scrollEl.scrollHeight : (window.innerHeight || 800),
        devicePixelRatio: window.devicePixelRatio || 1,
      },
    };
  }

  async function executeDomActionInPage(step) {
    const failObj = (code, message) => ({ ok: false, error: { code, message } });

    function splitSelectors(sel) {
      const result = [];
      let depth = 0;
      let quote = '';
      let cur = '';
      for (let i = 0; i < sel.length; i++) {
        const ch = sel[i];
        if (quote) {
          cur += ch;
          if (ch === quote && sel[i - 1] !== '\\') quote = '';
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          cur += ch;
          continue;
        }
        if (ch === '(' || ch === '[') depth++;
        else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
        else if (ch === ',' && depth === 0) {
          if (cur.trim()) result.push(cur.trim());
          cur = '';
          continue;
        }
        cur += ch;
      }
      if (cur.trim()) result.push(cur.trim());
      return result;
    }

    function isVisible(el) {
      if (!(el instanceof Element) || !el.isConnected) return false;
      if (el.hasAttribute('hidden')) return false;
      const style = window.getComputedStyle(el);
      if (!style || style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 || rect.height > 0 || style.display === 'contents';
    }

    function queryAllDeep(root, selector, acc = []) {
      try {
        for (const el of root.querySelectorAll(selector)) acc.push(el);
      } catch {
        throw new Error('INVALID_SELECTOR');
      }
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let cur = walker.nextNode();
      while (cur) {
        if (cur.shadowRoot) queryAllDeep(cur.shadowRoot, selector, acc);
        cur = walker.nextNode();
      }
      return acc;
    }

    function elementAtPointDeep(x, y) {
      let el = document.elementFromPoint(x, y);
      while (el && el.shadowRoot && typeof el.shadowRoot.elementFromPoint === 'function') {
        const inner = el.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === el) break;
        el = inner;
      }
      return el;
    }

    function deepActive() {
      let a = document.activeElement;
      while (a && a.shadowRoot && a.shadowRoot.activeElement) {
        a = a.shadowRoot.activeElement;
      }
      return a;
    }

    function resolveTarget(required) {
      if (step.ref) {
        const refMap = globalThis.__cnsEdgeRefs;
        if (!(refMap instanceof Map)) {
          return { error: failObj('BROWSER_SNAPSHOT_REQUIRED', 'Take a browser_snapshot before targeting elements by ref.') };
        }
        const el = refMap.get(step.ref);
        if (!el || !el.isConnected) {
          return { error: failObj('BROWSER_PAGE_CHANGED', 'Element ref "' + step.ref + '" is stale or detached. Take a fresh browser_snapshot.') };
        }
        return { el };
      }
      if (step.selector) {
        const candidates = splitSelectors(step.selector);
        if (!candidates.length) {
          return { error: failObj('INVALID_REQUEST', 'Invalid element selector.') };
        }
        let firstAttached = null;
        for (const cand of candidates) {
          let matches;
          try {
            matches = queryAllDeep(document, cand);
          } catch {
            return { error: failObj('INVALID_REQUEST', 'Invalid element selector: ' + cand) };
          }
          for (const m of matches) {
            if (!firstAttached) firstAttached = m;
            if (isVisible(m)) return { el: m };
          }
        }
        if (firstAttached) {
          return { error: failObj('ELEMENT_NOT_ACTIONABLE', 'Matched elements are hidden or non-actionable: ' + step.selector) };
        }
        return { error: failObj('ELEMENT_NOT_ACTIONABLE', 'No element matched selector: ' + step.selector) };
      }
      if (step.point && typeof step.point.x === 'number' && typeof step.point.y === 'number') {
        const el = elementAtPointDeep(step.point.x, step.point.y);
        if (!el) {
          return { error: failObj('ELEMENT_NOT_ACTIONABLE', 'No element found at coordinates (' + step.point.x + ', ' + step.point.y + ').') };
        }
        return { el, point: step.point };
      }
      if (required) {
        return { error: failObj('INVALID_REQUEST', 'Action "' + step.action + '" requires ref, selector, or point.') };
      }
      return { el: null };
    }

    function modifierFlags(mods) {
      const set = new Set(Array.isArray(mods) ? mods : []);
      return {
        altKey: set.has('Alt'),
        ctrlKey: set.has('Control'),
        metaKey: set.has('Meta'),
        shiftKey: set.has('Shift'),
      };
    }

    function centerOf(el, explicitPoint) {
      if (explicitPoint) return { x: explicitPoint.x, y: explicitPoint.y };
      const r = el.getBoundingClientRect();
      return {
        x: Math.round(r.left + Math.max(1, r.width) / 2),
        y: Math.round(r.top + Math.max(1, r.height) / 2),
      };
    }

    function dispatchPointerHover(el, pt, mods) {
      const init = {
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX: pt.x,
        clientY: pt.y,
        screenX: pt.x,
        screenY: pt.y,
        ...mods,
      };
      el.dispatchEvent(new PointerEvent('pointerover', { ...init, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
      el.dispatchEvent(new MouseEvent('mouseover', init));
      el.dispatchEvent(new PointerEvent('pointerenter', { ...init, bubbles: false, cancelable: false, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
      el.dispatchEvent(new MouseEvent('mouseenter', { ...init, bubbles: false, cancelable: false }));
      el.dispatchEvent(new PointerEvent('pointermove', { ...init, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
      el.dispatchEvent(new MouseEvent('mousemove', init));
    }

    function setNativeInputValue(el, nextValue) {
      const proto = el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      const prev = el.value;
      if (desc && typeof desc.set === 'function') {
        desc.set.call(el, nextValue);
      } else {
        el.value = nextValue;
      }
      if (el._valueTracker && typeof el._valueTracker.setValue === 'function') {
        el._valueTracker.setValue(prev);
      }
    }

    function clearEditableElement(el) {
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        el.focus();
        el.dispatchEvent(new InputEvent('beforeinput', {
          bubbles: true,
          cancelable: true,
          composed: true,
          inputType: 'deleteContentBackward',
          data: null,
        }));
        setNativeInputValue(el, '');
        el.dispatchEvent(new InputEvent('input', {
          bubbles: true,
          composed: true,
          inputType: 'deleteContentBackward',
          data: null,
        }));
        el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        return;
      }
      if (el instanceof HTMLElement && el.isContentEditable) {
        el.focus();
        const sel = window.getSelection();
        if (sel) {
          const range = document.createRange();
          range.selectNodeContents(el);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        try {
          document.execCommand('delete', false);
        } catch {}
        if ((el.innerText || el.textContent || '').trim() !== '') {
          el.textContent = '';
          el.dispatchEvent(new InputEvent('input', {
            bubbles: true,
            composed: true,
            inputType: 'deleteContentBackward',
            data: null,
          }));
        }
      }
    }

    function fillEditableElement(el, value, shouldClear) {
      const strVal = String(value ?? '');
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        if (el.disabled || el.readOnly) {
          return failObj('ELEMENT_NOT_ACTIONABLE', 'Input element is disabled or read-only.');
        }
        el.focus();
        const finalVal = shouldClear === false ? el.value + strVal : strVal;
        el.dispatchEvent(new InputEvent('beforeinput', {
          bubbles: true,
          cancelable: true,
          composed: true,
          inputType: shouldClear === false ? 'insertText' : 'insertReplacementText',
          data: strVal,
        }));
        setNativeInputValue(el, finalVal);
        el.dispatchEvent(new InputEvent('input', {
          bubbles: true,
          composed: true,
          inputType: 'insertText',
          data: strVal,
        }));
        el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        return null;
      }

      const editable = el instanceof HTMLElement && el.isContentEditable
        ? el
        : (el.querySelector && el.querySelector('[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]'));
      if (editable instanceof HTMLElement && editable.isContentEditable) {
        editable.focus();
        if (shouldClear !== false) {
          clearEditableElement(editable);
        } else {
          const sel = window.getSelection();
          if (sel) {
            const range = document.createRange();
            range.selectNodeContents(editable);
            range.collapse(false);
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
        if (strVal.length > 0) {
          editable.dispatchEvent(new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            composed: true,
            inputType: 'insertText',
            data: strVal,
          }));
          let inserted = false;
          try {
            inserted = document.execCommand('insertText', false, strVal);
          } catch {
            inserted = false;
          }
          const currentText = editable.innerText || editable.textContent || '';
          if (!inserted || !currentText.includes(strVal)) {
            editable.textContent = shouldClear === false ? currentText + strVal : strVal;
            editable.dispatchEvent(new InputEvent('input', {
              bubbles: true,
              composed: true,
              inputType: 'insertText',
              data: strVal,
            }));
          }
        }
        return null;
      }
      return failObj('ELEMENT_NOT_ACTIONABLE', 'Target element is neither an input/textarea nor contenteditable.');
    }

    function keyMeta(rawKey) {
      const k = String(rawKey || 'Enter');
      const map = {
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
      if (map[k]) return map[k];
      if (k.length === 1) {
        const upper = k.toUpperCase();
        const isLetter = upper >= 'A' && upper <= 'Z';
        const isDigit = k >= '0' && k <= '9';
        return {
          key: k,
          code: isLetter ? 'Key' + upper : isDigit ? 'Digit' + k : '',
          keyCode: upper.charCodeAt(0),
        };
      }
      return { key: k, code: k, keyCode: 0 };
    }

    const action = step.action;
    const mods = modifierFlags(step.modifiers);

    if (action === 'scroll') {
      const resolved = resolveTarget(false);
      if (resolved.error) return resolved.error;
      const dx = Number(step.delta_x) || 0;
      const dy = step.delta_y !== undefined ? Number(step.delta_y) : 400;
      if (resolved.el && resolved.el !== document.body && resolved.el !== document.documentElement) {
        const st = window.getComputedStyle(resolved.el);
        const scrollable = /(auto|scroll)/.test((st.overflow || '') + (st.overflowY || '') + (st.overflowX || ''));
        if (scrollable && typeof resolved.el.scrollBy === 'function') {
          resolved.el.scrollBy(dx, dy);
        } else {
          resolved.el.scrollIntoView({ block: 'center', behavior: 'instant' });
          window.scrollBy(dx, dy);
        }
      } else {
        window.scrollBy(dx, dy);
      }
      globalThis.__cnsPageRev = (Number(globalThis.__cnsPageRev) || 0) + 1;
      return { ok: true, result: { page_revision: globalThis.__cnsPageRev } };
    }

    if (action === 'press') {
      const resolved = resolveTarget(false);
      if (resolved.error) return resolved.error;
      const rawChord = String(step.value || 'Enter').trim() || 'Enter';
      const parts = rawChord.split('+').filter(Boolean);
      const chordMods = { ...mods };
      let baseKey = rawChord;
      if (parts.length > 1) {
        baseKey = parts[parts.length - 1];
        for (const p of parts.slice(0, -1)) {
          const low = p.toLowerCase();
          if (low === 'ctrl' || low === 'control') chordMods.ctrlKey = true;
          else if (low === 'shift') chordMods.shiftKey = true;
          else if (low === 'alt' || low === 'option') chordMods.altKey = true;
          else if (low === 'meta' || low === 'cmd' || low === 'command') chordMods.metaKey = true;
        }
      }
      const target = resolved.el || deepActive() || document.body || document.documentElement;
      if (resolved.el && resolved.el instanceof HTMLElement) {
        resolved.el.focus();
      }
      const meta = keyMeta(baseKey);
      const evInit = {
        bubbles: true,
        cancelable: true,
        composed: true,
        key: meta.key,
        code: meta.code,
        keyCode: meta.keyCode,
        which: meta.keyCode,
        ...chordMods,
      };
      const notPrevented = target.dispatchEvent(new KeyboardEvent('keydown', evInit));
      if (notPrevented) {
        if (meta.key === 'Enter' && !chordMods.shiftKey) {
          if (target instanceof HTMLButtonElement || (target instanceof HTMLAnchorElement && target.href)) {
            target.click();
          } else if (target instanceof HTMLInputElement && target.form) {
            if (typeof target.form.requestSubmit === 'function') target.form.requestSubmit();
            else target.form.submit();
          }
        } else if (meta.key === 'Backspace' && !chordMods.ctrlKey && !chordMods.metaKey) {
          if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
            if (target.value.length > 0) {
              setNativeInputValue(target, target.value.slice(0, -1));
              target.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'deleteContentBackward', data: null }));
            }
          }
        }
      }
      target.dispatchEvent(new KeyboardEvent('keyup', evInit));
      globalThis.__cnsPageRev = (Number(globalThis.__cnsPageRev) || 0) + 1;
      return { ok: true, result: { page_revision: globalThis.__cnsPageRev } };
    }

    if (action === 'blur') {
      const resolved = resolveTarget(false);
      if (resolved.error) return resolved.error;
      const target = resolved.el || deepActive();
      if (target instanceof HTMLElement) target.blur();
      globalThis.__cnsPageRev = (Number(globalThis.__cnsPageRev) || 0) + 1;
      return { ok: true, result: { page_revision: globalThis.__cnsPageRev } };
    }

    const resolved = resolveTarget(true);
    if (resolved.error) return resolved.error;
    const el = resolved.el;
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    }
    const pt = centerOf(el, resolved.point);

    if (action === 'focus') {
      if (el instanceof HTMLElement) el.focus();
      globalThis.__cnsPageRev = (Number(globalThis.__cnsPageRev) || 0) + 1;
      return { ok: true, result: { page_revision: globalThis.__cnsPageRev } };
    }

    if (action === 'hover') {
      dispatchPointerHover(el, pt, mods);
      globalThis.__cnsPageRev = (Number(globalThis.__cnsPageRev) || 0) + 1;
      return { ok: true, result: { page_revision: globalThis.__cnsPageRev } };
    }

    if (action === 'click' || action === 'dblclick') {
      if (
        (el instanceof HTMLButtonElement ||
          el instanceof HTMLInputElement ||
          el instanceof HTMLSelectElement ||
          el instanceof HTMLTextAreaElement) &&
        el.disabled
      ) {
        return failObj('ELEMENT_NOT_ACTIONABLE', 'Cannot click a disabled element.');
      }
      const btnName = step.button || 'left';
      const button = btnName === 'right' ? 2 : btnName === 'middle' ? 1 : 0;
      const buttons = button === 2 ? 2 : button === 1 ? 4 : 1;
      dispatchPointerHover(el, pt, mods);
      const baseInit = {
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX: pt.x,
        clientY: pt.y,
        screenX: pt.x,
        screenY: pt.y,
        button,
        buttons,
        ...mods,
      };
      const performSingleClick = (detailCount) => {
        el.dispatchEvent(new PointerEvent('pointerdown', { ...baseInit, detail: detailCount, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
        el.dispatchEvent(new MouseEvent('mousedown', { ...baseInit, detail: detailCount }));
        if (el instanceof HTMLElement) el.focus();
        el.dispatchEvent(new PointerEvent('pointerup', { ...baseInit, buttons: 0, detail: detailCount, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
        el.dispatchEvent(new MouseEvent('mouseup', { ...baseInit, buttons: 0, detail: detailCount }));
        if (button === 0 && !mods.altKey && !mods.ctrlKey && !mods.metaKey && !mods.shiftKey && el instanceof HTMLElement && detailCount === 1) {
          el.click();
        } else if (button === 2) {
          el.dispatchEvent(new MouseEvent('contextmenu', { ...baseInit, buttons: 0, detail: detailCount }));
        } else {
          el.dispatchEvent(new MouseEvent(button === 0 ? 'click' : 'auxclick', { ...baseInit, buttons: 0, detail: detailCount }));
        }
      };

      const count = action === 'dblclick' ? 2 : Math.max(1, Number(step.click_count) || 1);
      for (let i = 1; i <= count; i++) {
        performSingleClick(i);
      }
      if (action === 'dblclick' || count >= 2) {
        el.dispatchEvent(new MouseEvent('dblclick', { ...baseInit, buttons: 0, detail: 2 }));
      }
      globalThis.__cnsPageRev = (Number(globalThis.__cnsPageRev) || 0) + 1;
      return { ok: true, result: { page_revision: globalThis.__cnsPageRev } };
    }

    if (action === 'clear') {
      clearEditableElement(el);
      globalThis.__cnsPageRev = (Number(globalThis.__cnsPageRev) || 0) + 1;
      return { ok: true, result: { page_revision: globalThis.__cnsPageRev } };
    }

    if (action === 'fill') {
      const err = fillEditableElement(el, step.value ?? '', step.clear !== false);
      if (err) return err;
      globalThis.__cnsPageRev = (Number(globalThis.__cnsPageRev) || 0) + 1;
      return { ok: true, result: { page_revision: globalThis.__cnsPageRev } };
    }

    if (action === 'type') {
      if (step.clear === true) clearEditableElement(el);
      const text = String(step.value ?? '');
      if (el instanceof HTMLElement) el.focus();
      if (text.length <= 200) {
        for (const ch of text) {
          const meta = keyMeta(ch);
          const kInit = { bubbles: true, cancelable: true, composed: true, key: meta.key, code: meta.code, keyCode: meta.keyCode, which: meta.keyCode };
          el.dispatchEvent(new KeyboardEvent('keydown', kInit));
          const err = fillEditableElement(el, ch, false);
          if (err) return err;
          el.dispatchEvent(new KeyboardEvent('keyup', kInit));
        }
      } else {
        const err = fillEditableElement(el, text, false);
        if (err) return err;
      }
      globalThis.__cnsPageRev = (Number(globalThis.__cnsPageRev) || 0) + 1;
      return { ok: true, result: { page_revision: globalThis.__cnsPageRev } };
    }

    if (action === 'select') {
      if (!(el instanceof HTMLSelectElement)) {
        return failObj('ELEMENT_NOT_ACTIONABLE', 'Action "select" requires a <select> element.');
      }
      if (el.disabled) {
        return failObj('ELEMENT_NOT_ACTIONABLE', 'Cannot select on a disabled <select> element.');
      }
      const desired = String(step.value ?? '');
      const opts = Array.from(el.options);
      const match =
        opts.find((o) => o.value === desired) ||
        opts.find((o) => o.label === desired) ||
        opts.find((o) => (o.textContent || '').trim() === desired);
      if (!match) {
        return failObj('INVALID_REQUEST', 'No <option> matched value or label: ' + desired);
      }
      el.focus();
      el.value = match.value;
      match.selected = true;
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      globalThis.__cnsPageRev = (Number(globalThis.__cnsPageRev) || 0) + 1;
      return { ok: true, result: { page_revision: globalThis.__cnsPageRev } };
    }

    if (action === 'check' || action === 'uncheck') {
      const want = action === 'check';
      if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
        if (el.disabled) return failObj('ELEMENT_NOT_ACTIONABLE', 'Checkbox/radio is disabled.');
        if (Boolean(el.checked) !== want) {
          el.click();
        }
        globalThis.__cnsPageRev = (Number(globalThis.__cnsPageRev) || 0) + 1;
        return { ok: true, result: { page_revision: globalThis.__cnsPageRev } };
      }
      const ariaChecked = el.getAttribute('aria-checked');
      if (ariaChecked !== null) {
        if ((ariaChecked === 'true') !== want && el instanceof HTMLElement) {
          el.click();
        }
        globalThis.__cnsPageRev = (Number(globalThis.__cnsPageRev) || 0) + 1;
        return { ok: true, result: { page_revision: globalThis.__cnsPageRev } };
      }
      return failObj('ELEMENT_NOT_ACTIONABLE', 'Target element is not a checkbox, radio, or switch.');
    }

    return failObj('INVALID_REQUEST', 'Unsupported browser action on Edge Bridge: ' + String(action));
  }

  function checkWaitConditionInPage(cond) {
    const state = cond.wait_state || (cond.selector || cond.ref ? 'visible' : undefined);
    if (cond.wait_url) {
      if (!location.href.includes(cond.wait_url)) return { ready: false };
    }
    if (cond.wait_text) {
      const bodyText = (document.body && (document.body.innerText || document.body.textContent)) || '';
      if (!bodyText.includes(cond.wait_text)) return { ready: false };
    }
    let targetEl = null;
    if (cond.ref) {
      const refMap = globalThis.__cnsEdgeRefs;
      targetEl = refMap instanceof Map ? refMap.get(cond.ref) || null : null;
    } else if (cond.selector) {
      try {
        targetEl = document.querySelector(cond.selector);
      } catch {
        return { error: { code: 'INVALID_REQUEST', message: 'Invalid wait selector: ' + cond.selector } };
      }
    }
    const isVis = (el) => {
      if (!el || !el.isConnected) return false;
      const st = window.getComputedStyle(el);
      if (!st || st.display === 'none' || st.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 || r.height > 0;
    };

    if (state === 'stable') {
      let stopActive = false;
      if (cond.stop_selector) {
        try {
          for (const node of document.querySelectorAll(cond.stop_selector)) {
            if (isVis(node)) {
              stopActive = true;
              break;
            }
          }
        } catch {}
      }
      const container = targetEl || document.body || document.documentElement;
      const currentText = container ? String(container.innerText || container.textContent || '').trim() : '';
      return { ready: true, stableProbe: { stopActive, currentText } };
    }

    if (cond.selector || cond.ref) {
      if (state === 'attached') return { ready: Boolean(targetEl && targetEl.isConnected) };
      if (state === 'detached') return { ready: !targetEl || !targetEl.isConnected };
      if (state === 'hidden') return { ready: !isVis(targetEl) };
      if (state === 'visible' || !state) return { ready: isVis(targetEl) };
    }
    return { ready: true };
  }

  async function handleWaitAction(tabId, step) {
    const timeoutMs = Math.max(50, Math.min(120000, Number(step.timeout_ms) || (step.wait_state === 'stable' ? 60000 : 5000)));
    const hasCondition = Boolean(step.wait_text || step.wait_url || step.selector || step.ref || step.wait_state);
    if (!hasCondition) {
      const sleepMs = Math.min(timeoutMs, Number(step.value) || Number(step.timeout_ms) || 250);
      await new Promise((r) => setTimeout(r, sleepMs));
      return { ok: true, result: {} };
    }

    const started = Date.now();
    const stableMs = Math.max(200, Number(step.stable_ms) || 1200);
    let lastText = null;
    let stableSince = 0;

    while (Date.now() - started <= timeoutMs) {
      let probe = null;
      try {
        const tab = await chrome.tabs.get(tabId);
        if (step.wait_url && !(tab.url || '').includes(step.wait_url)) {
          await new Promise((r) => setTimeout(r, 80));
          continue;
        }
        if (step.wait_state === 'network_idle') {
          const ring = networkByTab.get(tabId);
          const recent = ring && ring.items.length ? ring.items[ring.items.length - 1] : null;
          const idleFor = recent ? Date.now() - Date.parse(recent.at) : 1000;
          if (tab.status === 'complete' && idleFor >= 500) {
            return { ok: true, result: {} };
          }
          await new Promise((r) => setTimeout(r, 100));
          continue;
        }
        const execRes = await chrome.scripting.executeScript({
          target: { tabId },
          world: 'ISOLATED',
          func: checkWaitConditionInPage,
          args: [step],
        });
        probe = execRes && execRes[0] ? execRes[0].result : null;
      } catch {
        // Frame may be navigating; keep polling until deadline.
        await new Promise((r) => setTimeout(r, 100));
        continue;
      }

      if (probe && probe.error) {
        return { ok: false, error: probe.error };
      }
      if (probe && probe.ready) {
        if (step.wait_state === 'stable' && probe.stableProbe) {
          const { stopActive, currentText } = probe.stableProbe;
          if (stopActive) {
            lastText = currentText;
            stableSince = 0;
          } else if (currentText !== lastText) {
            lastText = currentText;
            stableSince = Date.now();
          } else if (stableSince > 0 && Date.now() - stableSince >= stableMs) {
            const maxChars = 16000;
            const truncated = currentText.length > maxChars;
            return {
              ok: true,
              result: {
                final_text: truncated ? currentText.slice(0, maxChars) : currentText,
                final_text_truncated: truncated,
              },
            };
          } else if (stableSince === 0) {
            stableSince = Date.now();
          }
        } else {
          return { ok: true, result: {} };
        }
      }
      await new Promise((r) => setTimeout(r, 80));
    }

    return {
      ok: false,
      error: {
        code: 'TIMEOUT',
        message: 'Timed out waiting for condition after ' + timeoutMs + 'ms.',
      },
    };
  }

  async function evaluateInMainWorld(expression, awaitPromise) {
    const MAX_BYTES = 64 * 1024;
    try {
      let evaluated;
      let usedParen = false;
      try {
        evaluated = (0, eval)('(' + expression + ')');
        usedParen = true;
      } catch (err) {
        if (!(err instanceof SyntaxError)) {
          throw err;
        }
      }
      if (!usedParen) {
        try {
          evaluated = (0, eval)(expression);
        } catch (err) {
          if (err instanceof SyntaxError) {
            const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
            const fn = new AsyncFunction(expression);
            evaluated = fn();
          } else {
            throw err;
          }
        }
      }
      if (awaitPromise !== false && evaluated && typeof evaluated.then === 'function') {
        evaluated = await evaluated;
      }
      const kind = evaluated === null ? 'null' : Array.isArray(evaluated) ? 'array' : typeof evaluated;
      if (evaluated === undefined) {
        return { ok: true, type: 'undefined', json: 'null', truncated: false };
      }
      const seen = new WeakSet();
      let json;
      try {
        json = JSON.stringify(evaluated, (_key, val) => {
          if (typeof val === 'bigint') return val.toString() + 'n';
          if (typeof val === 'function') return '[Function]';
          if (val instanceof Node) return '[DOMNode ' + val.nodeName + ']';
          if (val && typeof val === 'object') {
            if (seen.has(val)) return '[Circular]';
            seen.add(val);
          }
          return val;
        });
      } catch {
        json = JSON.stringify(String(evaluated));
      }
      if (json === undefined) json = 'null';
      const bytes = new TextEncoder().encode(json).byteLength;
      if (bytes > MAX_BYTES) {
        return {
          ok: true,
          type: kind,
          json: json.slice(0, MAX_BYTES),
          truncated: true,
        };
      }
      return { ok: true, type: kind, json, truncated: false };
    } catch (err) {
      const msg = err instanceof Error ? (err.message || String(err)) : String(err);
      return { ok: false, error: msg.slice(0, 500) };
    }
  }

  function inspectSendInIsolatedWorld(args) {
    const { step, recipe } = args;
    const sendRe = /\b(?:send|submit|ask|run|execute|generate)\b|发送|提交|运行|执行|生成/i;
    const readPreview = (editorSel) => {
      if (!editorSel) return '';
      try {
        for (const node of document.querySelectorAll(editorSel)) {
          const text = typeof node.value === 'string' ? node.value : (node.innerText || node.textContent || '');
          const trimmed = String(text).trim();
          if (trimmed) return trimmed.slice(0, 400);
        }
      } catch {}
      return '';
    };

    const safeMatches = (node, sel) => {
      if (!node || !sel) return false;
      try {
        return node.matches(sel) || Boolean(node.closest(sel));
      } catch {
        return false;
      }
    };

    const checkEl = (el) => {
      if (!(el instanceof Element)) return { matched: false, label: '' };
      const btn = el.closest('button, [role="button"], input[type="submit"]') || el;
      const typeAttr = (btn.getAttribute('type') || '').toLowerCase();
      const label = [
        btn.getAttribute('aria-label'),
        btn.getAttribute('title'),
        btn.getAttribute('data-testid'),
        btn.textContent,
      ].filter(Boolean).join(' ').trim();
      const isSubmit = (btn.tagName === 'BUTTON' || btn.tagName === 'INPUT') && typeAttr === 'submit';
      const matched = safeMatches(el, recipe.send) || isSubmit || sendRe.test(label);
      return { matched, label: label.slice(0, 80) };
    };

    let matched = false;
    let label = '';
    if (step.ref) {
      const refMap = globalThis.__cnsEdgeRefs;
      const el = refMap instanceof Map ? refMap.get(step.ref) : null;
      if (el) {
        const res = checkEl(el);
        matched = res.matched;
        label = res.label;
      }
    } else if (step.selector) {
      const sel = step.selector.trim();
      if (sel === (recipe.send || '').trim() || sendRe.test(sel) || /type\s*=\s*["']?submit/i.test(sel)) {
        matched = true;
        label = sel.slice(0, 80);
      } else {
        try {
          const el = document.querySelector(sel);
          if (el) {
            const res = checkEl(el);
            matched = res.matched;
            label = res.label;
          }
        } catch {}
      }
    } else if (step.point) {
      const el = document.elementFromPoint(step.point.x, step.point.y);
      if (el) {
        const res = checkEl(el);
        matched = res.matched;
        label = res.label;
      }
    }

    return {
      matched,
      label,
      promptPreview: matched ? readPreview(recipe.editor) : '',
    };
  }

  function renderOccludedViewportFallbackInPage(opts) {
    const format = opts && opts.format === 'jpeg' ? 'image/jpeg' : 'image/png';
    const quality = Math.max(0.1, Math.min(1, (Number(opts && opts.quality) || 85) / 100));
    const width = Math.max(320, Math.min(2560, Math.round(window.innerWidth || 1280)));
    const height = Math.max(240, Math.min(1600, Math.round(window.innerHeight || 800)));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return null;
    }

    const bodyStyle = document.body ? window.getComputedStyle(document.body) : null;
    const htmlStyle = document.documentElement ? window.getComputedStyle(document.documentElement) : null;
    const rootBg =
      (bodyStyle && bodyStyle.backgroundColor && bodyStyle.backgroundColor !== 'rgba(0, 0, 0, 0)' && bodyStyle.backgroundColor !== 'transparent'
        ? bodyStyle.backgroundColor
        : htmlStyle && htmlStyle.backgroundColor && htmlStyle.backgroundColor !== 'rgba(0, 0, 0, 0)' && htmlStyle.backgroundColor !== 'transparent'
          ? htmlStyle.backgroundColor
          : '#ffffff');

    ctx.fillStyle = rootBg;
    ctx.fillRect(0, 0, width, height);

    const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK']);
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT);
    let count = 0;
    let node = walker.currentNode;
    while (node && count < 400) {
      if (node instanceof Element && !SKIP.has(node.tagName)) {
        const st = window.getComputedStyle(node);
        if (st && st.display !== 'none' && st.visibility !== 'hidden') {
          const r = node.getBoundingClientRect();
          if (r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < height && r.left < width) {
            count++;
            const bg = st.backgroundColor;
            if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent' && node !== document.body && node !== document.documentElement) {
              ctx.fillStyle = bg;
              ctx.fillRect(r.left, r.top, r.width, r.height);
            }
            const bw = parseFloat(st.borderTopWidth || '0');
            if (bw > 0 && st.borderTopStyle !== 'none') {
              ctx.strokeStyle = st.borderTopColor || '#cbd5e1';
              ctx.lineWidth = Math.min(4, bw);
              ctx.strokeRect(r.left, r.top, r.width, r.height);
            }
            if (node instanceof HTMLImageElement && node.complete && node.naturalWidth > 0) {
              try {
                ctx.drawImage(node, r.left, r.top, r.width, r.height);
              } catch {}
            } else if (node instanceof HTMLCanvasElement && node !== canvas && node.width > 0 && node.height > 0) {
              try {
                ctx.drawImage(node, r.left, r.top, r.width, r.height);
              } catch {}
            } else if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement) {
              const rawVal =
                node instanceof HTMLInputElement && node.type === 'password'
                  ? '••••••••'
                  : (node.value || node.getAttribute('placeholder') || '');
              if (rawVal) {
                ctx.save();
                ctx.beginPath();
                ctx.rect(r.left + 4, r.top + 2, Math.max(0, r.width - 8), Math.max(0, r.height - 4));
                ctx.clip();
                ctx.fillStyle = node.value ? (st.color || '#0f172a') : '#94a3b8';
                ctx.font = (st.fontSize || '14px') + ' ' + (st.fontFamily || 'sans-serif');
                ctx.textBaseline = 'middle';
                ctx.fillText(String(rawVal).slice(0, 120), r.left + 8, r.top + Math.min(20, r.height / 2));
                ctx.restore();
              }
            } else {
              let directText = '';
              for (const child of node.childNodes) {
                if (child.nodeType === Node.TEXT_NODE && child.nodeValue) {
                  directText += child.nodeValue;
                }
              }
              directText = directText.replace(/\s+/g, ' ').trim();
              if (directText) {
                ctx.save();
                ctx.beginPath();
                ctx.rect(r.left, r.top, r.width, r.height);
                ctx.clip();
                ctx.fillStyle = st.color || '#0f172a';
                const weight = st.fontWeight || '400';
                const size = st.fontSize || '14px';
                ctx.font = weight + ' ' + size + ' sans-serif';
                ctx.textBaseline = 'top';
                ctx.fillText(directText.slice(0, 160), r.left + 2, r.top + 2);
                ctx.restore();
              }
            }
          }
        }
      }
      node = walker.nextNode();
    }

    const marks = opts && Array.isArray(opts.marks) ? opts.marks : null;
    if (marks && marks.length) {
      ctx.font = 'bold 12px monospace';
      ctx.textBaseline = 'top';
      for (const mark of marks) {
        const label = String(mark.ref || '');
        const tw = ctx.measureText(label).width + 6;
        const x = Math.max(0, Math.round(mark.x));
        const y = Math.max(0, Math.round(mark.y));
        ctx.fillStyle = '#111111';
        ctx.fillRect(x, y, tw, 16);
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1;
        ctx.strokeRect(x, y, tw, 16);
        ctx.fillStyle = '#fff700';
        ctx.fillText(label, x + 3, y + 2);
      }
    }

    let dataUrl;
    try {
      dataUrl = format === 'image/jpeg' ? canvas.toDataURL('image/jpeg', quality) : canvas.toDataURL('image/png');
    } catch {
      // Fallback untainted minimal canvas if cross-origin image tainted the canvas.
      const safe = document.createElement('canvas');
      safe.width = width;
      safe.height = height;
      const sctx = safe.getContext('2d');
      if (sctx) {
        sctx.fillStyle = rootBg;
        sctx.fillRect(0, 0, width, height);
        sctx.fillStyle = '#0f172a';
        sctx.font = '16px sans-serif';
        sctx.fillText(document.title || location.href, 16, 28);
      }
      dataUrl = format === 'image/jpeg' ? safe.toDataURL('image/jpeg', quality) : safe.toDataURL('image/png');
    }
    return { dataUrl, width, height };
  }

  function toggleAnnotationOverlayInPage(marks) {
    const existing = document.getElementById('__cns_edge_som_overlay__');
    if (existing) existing.remove();
    const waitPaint = () =>
      new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve({ width: window.innerWidth || 1280, height: window.innerHeight || 800 });
        };
        setTimeout(finish, 80);
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => requestAnimationFrame(finish));
        }
      });
    if (!Array.isArray(marks) || !marks.length) {
      return waitPaint();
    }
    const layer = document.createElement('div');
    layer.id = '__cns_edge_som_overlay__';
    layer.setAttribute('aria-hidden', 'true');
    layer.style.cssText = 'all:initial;position:fixed;left:0;top:0;width:100vw;height:100vh;pointer-events:none;z-index:2147483647';
    const shadow = layer.attachShadow({ mode: 'closed' });
    for (const mark of marks) {
      const badge = document.createElement('span');
      badge.textContent = mark.ref;
      badge.style.cssText = 'position:absolute;background:#111;color:#fff700;border:1px solid white;border-radius:3px;padding:1px 3px;font:bold 12px/14px monospace';
      badge.style.left = Math.max(0, Math.round(mark.x)) + 'px';
      badge.style.top = Math.max(0, Math.round(mark.y)) + 'px';
      shadow.append(badge);
    }
    document.documentElement.append(layer);
    return waitPaint();
  }

  async function handleRpc(method, params = {}) {
    switch (method) {
      case 'ping':
        return { pong: true, ts: Date.now() };

      case 'tab.list': {
        const tabs = await chrome.tabs.query({});
        return { tabs: tabs.filter((t) => typeof t.id === 'number').map(serializeTab) };
      }

      case 'tab.open': {
        const url = String(params.url || 'about:blank');
        const active = params.active !== false;
        const reuseBlank = params.reuseBlank !== false;
        const offscreen = Boolean(params.offscreen);
        const reqWidth = params.width ? Math.max(320, Math.round(Number(params.width))) : undefined;
        const reqHeight = params.height ? Math.max(240, Math.round(Number(params.height))) : undefined;
        const allTabs = await chrome.tabs.query({});
        let targetTab = null;
        if (reuseBlank && allTabs.length === 1 && typeof allTabs[0].id === 'number' && isBlankUrl(allTabs[0].url || allTabs[0].pendingUrl)) {
          const blankTabId = allTabs[0].id;
          // Only create a fresh normal window when launching visibly (non-embedded).
          // When spawned off-screen for Win32 SetParent embedding, keep the existing
          // off-screen window intact so it never flashes on screen before SetParent.
          if (!offscreen) {
            try {
              await chrome.windows.create({
                tabId: blankTabId,
                focused: active,
                state: 'normal',
                ...(reqWidth ? { width: reqWidth } : {}),
                ...(reqHeight ? { height: reqHeight } : {}),
              });
            } catch {
              // Fallback to existing window if tab move is unsupported.
            }
          }
          targetTab = await chrome.tabs.update(blankTabId, { url, active });
        } else {
          const wins = await chrome.windows.getAll({ windowTypes: ['normal'] });
          if (wins.length > 0 && typeof wins[0].id === 'number') {
            targetTab = await chrome.tabs.create({ windowId: wins[0].id, url, active });
          } else {
            const createdWin = await chrome.windows.create({
              url,
              focused: !offscreen && active,
              state: 'normal',
              ...(offscreen ? { left: -32000, top: -32000 } : {}),
              ...(reqWidth ? { width: reqWidth } : {}),
              ...(reqHeight ? { height: reqHeight } : {}),
            });
            targetTab = createdWin.tabs && createdWin.tabs[0] ? createdWin.tabs[0] : null;
          }
        }
        if (!targetTab || typeof targetTab.id !== 'number') {
          throw makeRpcError('EDGE_BRIDGE_UNAVAILABLE', 'Failed to create or reuse Edge tab.');
        }
        const finalTab = isBlankUrl(url)
          ? serializeTab(targetTab)
          : await waitForTabLoad(targetTab.id, params.timeoutMs || 30000, { expectLeaveBlank: true });
        pushEvent('tab.updated', finalTab);
        if (finalTab.active) {
          pushEvent('tab.activated', finalTab);
        }
        return finalTab;
      }

      case 'tab.navigate': {
        const tabId = Number(params.tabId);
        const url = String(params.url || '');
        const waitPromise = waitForTabLoad(tabId, params.timeoutMs || 30000, {
          expectLeaveBlank: !isBlankUrl(url),
          expectCycle: true,
        });
        await chrome.tabs.update(tabId, { url });
        return await waitPromise;
      }

      case 'tab.back': {
        const tabId = Number(params.tabId);
        const waitPromise = waitForTabLoad(tabId, params.timeoutMs || 10000, { expectCycle: true });
        try {
          await chrome.tabs.goBack(tabId);
        } catch {
          const current = await chrome.tabs.get(tabId);
          return serializeTab(current);
        }
        return await waitPromise;
      }

      case 'tab.forward': {
        const tabId = Number(params.tabId);
        const waitPromise = waitForTabLoad(tabId, params.timeoutMs || 10000, { expectCycle: true });
        try {
          await chrome.tabs.goForward(tabId);
        } catch {
          const current = await chrome.tabs.get(tabId);
          return serializeTab(current);
        }
        return await waitPromise;
      }

      case 'tab.reload': {
        const tabId = Number(params.tabId);
        const waitPromise = waitForTabLoad(tabId, params.timeoutMs || 30000, { expectCycle: true });
        await chrome.tabs.reload(tabId);
        return await waitPromise;
      }

      case 'tab.close': {
        const tabId = Number(params.tabId);
        networkByTab.delete(tabId);
        try {
          await chrome.tabs.remove(tabId);
        } catch {
          // Tab already closed.
        }
        return { closed: true };
      }

      case 'tab.focus':
      case 'window.focus': {
        const tabId = Number(params.tabId);
        const tab = await chrome.tabs.get(tabId);
        const win = await chrome.windows.get(tab.windowId);
        const isOffscreen =
          (typeof win.left === 'number' && win.left <= -10000) ||
          (typeof win.top === 'number' && win.top <= -10000);
        const updateOpts = { focused: true };
        if (win.state === 'minimized') {
          updateOpts.state = 'normal';
        }
        if (isOffscreen) {
          updateOpts.state = 'normal';
          updateOpts.left = 120;
          updateOpts.top = 80;
          updateOpts.width = Math.max(win.width || 0, 1200);
          updateOpts.height = Math.max(win.height || 0, 820);
        }
        await chrome.windows.update(tab.windowId, updateOpts);
        const updatedTab = await chrome.tabs.update(tabId, { active: true });
        const serialized = serializeTab(updatedTab);
        pushEvent('tab.activated', serialized);
        pushEvent('tab.updated', serialized);
        return {
          ...serialized,
          focused: true,
        };
      }

      case 'window.setBounds': {
        const tabId = Number(params.tabId);
        const tab = await chrome.tabs.get(tabId);
        const win = await chrome.windows.get(tab.windowId);
        const isOffscreen =
          (typeof win.left === 'number' && win.left <= -10000) ||
          (typeof win.top === 'number' && win.top <= -10000);
        if (win.state === 'maximized' || win.state === 'minimized' || win.state === 'fullscreen') {
          await chrome.windows.update(tab.windowId, { state: 'normal' });
        }
        const shouldFocus = params.focused !== false;
        const restoreOnScreen = shouldFocus && isOffscreen && typeof params.left !== 'number' && typeof params.top !== 'number';
        const updateBounds = {
          ...(typeof params.left === 'number' ? { left: Math.round(params.left) } : restoreOnScreen ? { left: 120 } : {}),
          ...(typeof params.top === 'number' ? { top: Math.round(params.top) } : restoreOnScreen ? { top: 80 } : {}),
          ...(typeof params.width === 'number'
            ? { width: Math.max(200, Math.round(params.width)) }
            : restoreOnScreen
              ? { width: Math.max(win.width || 0, 1200) }
              : {}),
          ...(typeof params.height === 'number'
            ? { height: Math.max(200, Math.round(params.height)) }
            : restoreOnScreen
              ? { height: Math.max(win.height || 0, 820) }
              : {}),
          focused: shouldFocus,
        };
        const updatedWin = await chrome.windows.update(tab.windowId, updateBounds);
        if (shouldFocus) {
          await chrome.tabs.update(tabId, { active: true });
        }
        return {
          windowId: updatedWin.id,
          tabId,
          left: updatedWin.left ?? 0,
          top: updatedWin.top ?? 0,
          width: updatedWin.width ?? 0,
          height: updatedWin.height ?? 0,
          state: updatedWin.state ?? 'normal',
          focused: Boolean(updatedWin.focused),
        };
      }

      case 'tab.screenshot': {
        const tabId = Number(params.tabId);
        let tab = await chrome.tabs.get(tabId);
        const win = await chrome.windows.get(tab.windowId);
        if (win.state === 'minimized') {
          throw makeRpcError(
            'EDGE_WINDOW_MINIMIZED',
            'Edge window is minimized; restore or focus the Edge window before capturing a screenshot.'
          );
        }
        if (!tab.active) {
          tab = await chrome.tabs.update(tabId, { active: true });
          await new Promise((r) => setTimeout(r, 60));
        }
        const format = params.format === 'jpeg' ? 'jpeg' : 'png';
        const captureOpts = format === 'jpeg'
          ? { format: 'jpeg', quality: Math.max(1, Math.min(100, Math.round(Number(params.quality) || 85))) }
          : { format: 'png' };

        let dims = { width: win.width || 1280, height: win.height || 800 };
        const marks = Array.isArray(params.marks) && params.marks.length ? params.marks : null;
        try {
          if (marks || ((tab.url || '').startsWith('http://') || (tab.url || '').startsWith('https://'))) {
            const res = await chrome.scripting.executeScript({
              target: { tabId },
              world: 'ISOLATED',
              func: toggleAnnotationOverlayInPage,
              args: [marks],
            }).catch(() => null);
            if (res && res[0] && res[0].result) {
              dims = res[0].result;
            }
            if (marks) await new Promise((r) => setTimeout(r, 25));
          }
          let dataUrl = null;
          let lastCaptureErr = null;
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              if (attempt > 0) {
                await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
                await chrome.tabs.update(tabId, { active: true }).catch(() => {});
                await new Promise((r) => setTimeout(r, 80));
              }
              dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, captureOpts);
              if (dataUrl) break;
            } catch (captureErr) {
              lastCaptureErr = captureErr;
              const msg = captureErr instanceof Error ? captureErr.message : String(captureErr);
              if (!/readback|editable|dragging|visible/i.test(msg)) {
                throw captureErr;
              }
            }
          }
          if (!dataUrl && ((tab.url || '').startsWith('http://') || (tab.url || '').startsWith('https://'))) {
            // Re-verify window was not minimized in the meantime (minimized MUST return EDGE_WINDOW_MINIMIZED).
            const latestWin = await chrome.windows.get(tab.windowId);
            if (latestWin.state === 'minimized') {
              throw makeRpcError(
                'EDGE_WINDOW_MINIMIZED',
                'Edge window is minimized; restore or focus the Edge window before capturing a screenshot.'
              );
            }
            const fallback = await chrome.scripting.executeScript({
              target: { tabId },
              world: 'ISOLATED',
              func: renderOccludedViewportFallbackInPage,
              args: [{
                format,
                quality: captureOpts.quality || 85,
                marks,
              }],
            }).catch(() => null);
            if (fallback && fallback[0] && fallback[0].result && fallback[0].result.dataUrl) {
              dataUrl = fallback[0].result.dataUrl;
              dims = {
                width: fallback[0].result.width || dims.width,
                height: fallback[0].result.height || dims.height,
              };
            }
          }
          if (!dataUrl) {
            throw lastCaptureErr || makeRpcError('EDGE_BRIDGE_RPC_ERROR', 'Failed to capture visible Edge tab.');
          }
          return {
            dataUrl,
            width: dims.width,
            height: dims.height,
          };
        } finally {
          if (marks) {
            await chrome.scripting.executeScript({
              target: { tabId },
              world: 'ISOLATED',
              func: toggleAnnotationOverlayInPage,
              args: [null],
            }).catch(() => {});
          }
        }
      }

      case 'tab.snapshot': {
        const tabId = Number(params.tabId);
        const tab = await chrome.tabs.get(tabId);
        const url = tab.url || tab.pendingUrl || '';
        if (isBlankUrl(url) || (!url.startsWith('http://') && !url.startsWith('https://'))) {
          return {
            snapshot_id: 1,
            doc_epoch: 1,
            page_revision: 1,
            url,
            title: tab.title || '',
            tree: '',
            tree_truncated: false,
            diff_applied: false,
            refs: [],
            elements: [],
            elements_truncated: false,
            text: '',
            text_truncated: false,
            viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
          };
        }
        const results = await chrome.scripting.executeScript({
          target: { tabId },
          world: 'ISOLATED',
          func: captureDomSnapshotInPage,
          args: [{
            detail: params.detail,
            selector: params.selector,
            maxTextChars: params.maxTextChars,
            maxElements: params.maxElements,
            includeHidden: params.includeHidden,
          }],
        });
        if (!results || !results[0] || !results[0].result) {
          throw makeRpcError('EDGE_BRIDGE_UNAVAILABLE', 'Failed to capture DOM snapshot from Edge tab.');
        }
        return results[0].result;
      }

      case 'tab.action': {
        const tabId = Number(params.tabId);
        const step = params.step || {};
        if (step.action === 'back') return await handleRpc('tab.back', { tabId, timeoutMs: step.timeout_ms });
        if (step.action === 'forward') return await handleRpc('tab.forward', { tabId, timeoutMs: step.timeout_ms });
        if (step.action === 'reload') return await handleRpc('tab.reload', { tabId, timeoutMs: step.timeout_ms });
        if (step.action === 'wait' || step.action === 'wait_for') {
          const waitRes = await handleWaitAction(tabId, step);
          if (!waitRes.ok) throw makeRpcError(waitRes.error.code, waitRes.error.message);
          return waitRes.result;
        }

        const beforeTab = await chrome.tabs.get(tabId);
        const beforeUrl = beforeTab.url || '';

        const results = await chrome.scripting.executeScript({
          target: { tabId },
          world: 'ISOLATED',
          func: executeDomActionInPage,
          args: [step],
        });
        const outcome = results && results[0] ? results[0].result : null;
        if (!outcome) {
          // If clicking immediately navigated and tore down the isolated script frame, wait for load.
          await waitForTabLoad(tabId, step.timeout_ms || 10000, {}).catch(() => {});
          return {};
        }
        if (!outcome.ok) {
          throw makeRpcError(outcome.error?.code || 'INVALID_REQUEST', outcome.error?.message || 'Action failed.');
        }

        // Allow synchronous click/submit navigation to initiate, then wait for load if navigating.
        if (step.action === 'click' || step.action === 'dblclick' || step.action === 'press') {
          await new Promise((r) => setTimeout(r, 60));
          try {
            const afterTab = await chrome.tabs.get(tabId);
            if (afterTab.status === 'loading' || afterTab.pendingUrl || (afterTab.url && afterTab.url !== beforeUrl)) {
              await waitForTabLoad(tabId, step.timeout_ms || 15000, {});
            }
          } catch {}
        }
        return outcome.result || {};
      }

      case 'tab.inspectSend': {
        const tabId = Number(params.tabId);
        const results = await chrome.scripting.executeScript({
          target: { tabId },
          world: 'ISOLATED',
          func: inspectSendInIsolatedWorld,
          args: [{ step: params.step, recipe: params.recipe }],
        });
        return (results && results[0] && results[0].result) || { matched: false, label: '', promptPreview: '' };
      }

      case 'tab.evaluate': {
        const tabId = Number(params.tabId);
        const expression = String(params.expression ?? '');
        const awaitPromise = params.awaitPromise !== false;
        const timeoutMs = Math.max(100, Math.min(60000, Number(params.timeoutMs) || 10000));
        const execPromise = chrome.scripting.executeScript({
          target: { tabId },
          world: 'MAIN',
          func: evaluateInMainWorld,
          args: [expression, awaitPromise],
        });
        let timer = null;
        const res = await Promise.race([
          execPromise,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(makeRpcError('TIMEOUT', 'browser_eval timed out after ' + timeoutMs + 'ms.')), timeoutMs);
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer);
        });
        const payload = res && res[0] ? res[0].result : null;
        if (!payload) {
          throw makeRpcError('INVALID_REQUEST', 'browser_eval failed: empty evaluation result.');
        }
        if (!payload.ok) {
          throw makeRpcError('INVALID_REQUEST', 'browser_eval failed: ' + payload.error);
        }
        return {
          type: payload.type,
          json: payload.json,
          truncated: Boolean(payload.truncated),
        };
      }

      case 'tab.diagnostics': {
        const tabId = Number(params.tabId);
        const netRing = networkByTab.get(tabId);
        const network = netRing ? netRing.items.slice(-RING_LIMIT) : [];
        let mainDiag = { console: [], errors: [] };
        try {
          const tab = await chrome.tabs.get(tabId);
          const url = tab.url || '';
          if (url.startsWith('http://') || url.startsWith('https://')) {
            const res = await chrome.scripting.executeScript({
              target: { tabId },
              world: 'MAIN',
              func: readMainWorldConsoleCollector,
            });
            if (res && res[0] && res[0].result) {
              mainDiag = res[0].result;
            }
          }
        } catch {}
        return {
          console: mainDiag.console || [],
          pageErrors: mainDiag.errors || [],
          network,
        };
      }

      case 'browser.shutdown': {
        const wins = await chrome.windows.getAll({});
        await Promise.allSettled(wins.map((w) => (typeof w.id === 'number' ? chrome.windows.remove(w.id) : Promise.resolve())));
        return { closed: true };
      }

      default:
        throw makeRpcError('INVALID_REQUEST', 'Unknown Edge Bridge RPC method: ' + String(method));
    }
  }

  function clearHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function scheduleReconnect() {
    if (reconnectTimer) return;
    const delay = Math.min(3000, 400 * Math.pow(1.6, Math.min(reconnectAttempt, 5)));
    reconnectAttempt++;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void ensureConnected();
    }, delay);
  }

  async function readBridgeConfig() {
    const res = await fetch(chrome.runtime.getURL('bridge-config.json'), { cache: 'no-store' });
    if (!res.ok) throw new Error('Failed to load bridge-config.json');
    return await res.json();
  }

  async function ensureConnected() {
    if (connecting) return;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    connecting = true;
    try {
      const cfg = await readBridgeConfig();
      if (!cfg || !cfg.port || !cfg.token) {
        connecting = false;
        scheduleReconnect();
        return;
      }
      const wsUrl =
        'ws://127.0.0.1:' +
        encodeURIComponent(String(cfg.port)) +
        '/ws?token=' +
        encodeURIComponent(String(cfg.token)) +
        '&profile=' +
        encodeURIComponent(String(cfg.profileId || 'default')) +
        '&instance=' +
        encodeURIComponent(String(cfg.instanceId || ''));

      const socket = new WebSocket(wsUrl);
      ws = socket;

      socket.onopen = () => {
        connecting = false;
        reconnectAttempt = 0;
        clearHeartbeat();
        heartbeatTimer = setInterval(() => {
          sendJson({ type: 'ping', ts: Date.now() });
        }, HEARTBEAT_MS);
        sendJson({
          type: 'hello',
          profileId: cfg.profileId,
          instanceId: cfg.instanceId,
          extensionOrigin: location.origin,
        });
      };

      socket.onmessage = (ev) => {
        let msg;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ping') {
          sendJson({ type: 'pong', ts: Date.now() });
          return;
        }
        if (msg.type === 'pong') {
          return;
        }
        if (msg.id !== undefined && typeof msg.method === 'string') {
          const reqId = msg.id;
          handleRpc(msg.method, msg.params || {})
            .then((result) => {
              sendJson({ id: reqId, ok: true, result });
            })
            .catch((err) => {
              const code = (err && typeof err.code === 'string') ? err.code : 'EDGE_BRIDGE_RPC_ERROR';
              const message = err instanceof Error ? err.message : String(err);
              sendJson({ id: reqId, ok: false, error: { code, message } });
            });
        }
      };

      socket.onerror = () => {
        // Handled by onclose.
      };

      socket.onclose = () => {
        connecting = false;
        clearHeartbeat();
        if (ws === socket) {
          ws = null;
        }
        scheduleReconnect();
      };
    } catch {
      connecting = false;
      scheduleReconnect();
    }
  }

  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm && alarm.name === ALARM_NAME) {
      void ensureConnected();
    }
  });
  chrome.runtime.onStartup.addListener(() => {
    void ensureConnected();
  });
  chrome.runtime.onInstalled.addListener(() => {
    chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
    void ensureConnected();
  });

  void ensureConnected();
})();
`;

export function buildEdgeBridgeExtensionFiles(
  config: EdgeBridgeExtensionConfig,
): EdgeBridgeExtensionFiles {
  const manifest = {
    manifest_version: 3,
    name: 'CrossNode Edge Bridge',
    version: '1.0.0',
    description: 'Loopback extension bridge for CrossNode owner-authorized Microsoft Edge sessions.',
    permissions: ['tabs', 'scripting', 'webRequest', 'alarms'],
    host_permissions: ['<all_urls>'],
    background: {
      service_worker: 'background.js',
    },
  };

  const bridgeConfig = {
    port: config.port,
    token: config.token,
    profileId: config.profileId,
    instanceId: config.instanceId,
  };

  return {
    'manifest.json': JSON.stringify(manifest, null, 2) + '\n',
    'bridge-config.json': JSON.stringify(bridgeConfig, null, 2) + '\n',
    'background.js': EDGE_BRIDGE_BACKGROUND_JS,
  };
}
