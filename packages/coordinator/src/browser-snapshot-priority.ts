// Shared page source must stay independent of host bundler helpers.
export const snapshotPriorityScript = `((root, selectors) => {
  const pinned = new Set();
  if (!selectors.length) return pinned;
  const interactive = 'button,a[href],textarea,select,input:not([type=hidden]),[contenteditable]:not([contenteditable=false]),[role=button],[role=textbox],[tabindex]:not([tabindex="-1"])';

  function find(scope, selector) {
    for (const el of scope.querySelectorAll(selector)) {
      const box = el.getBoundingClientRect();
      if (getComputedStyle(el).visibility !== 'visible' || el.closest('[hidden],[aria-hidden=true]')) continue;
      if (box.width && box.height) return el;
      // Inline custom elements and display:contents wrappers can have no box of their own.
      if (selector !== interactive) {
        const child = (el.shadowRoot && find(el.shadowRoot, interactive)) ?? find(el, interactive);
        if (child) return child;
      }
    }
    for (const host of scope.querySelectorAll('*')) {
      if (!host.shadowRoot) continue;
      const match = find(host.shadowRoot, selector);
      if (match) return match;
    }
    return undefined;
  }

  for (const selector of selectors) {
    if (pinned.size >= 6) break;
    let match;
    try {
      match = find(root, selector);
    } catch {
      continue; // An invalid site override must not break ordinary snapshots.
    }
    if (!match) continue;
    if (match.matches(interactive)) pinned.add(match);
    const child = (match.shadowRoot && find(match.shadowRoot, interactive)) ?? find(match, interactive);
    if (child && pinned.size < 6) pinned.add(child);
    else if (!match.matches(interactive)) {
      const parent = match.closest(interactive);
      if (parent) pinned.add(parent);
    }
  }
  return pinned;
})`;
