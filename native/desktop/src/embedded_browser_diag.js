(() => {
  if (window.__crossnodeDiag) return;
  const diag = { documentId: crypto.randomUUID?.() || String(performance.timeOrigin), seq: 0, console_errors: [], page_errors: [] };
  const net = { inflight: 0, lastActivity: Date.now() };
  const now = Date.now.bind(Date);
  Object.defineProperties(window, {
    __crossnodeDiag: { value: diag },
    __crossnodeNet: { value: net },
  });
  const record = (ring, message) => {
    try {
      const entry = { seq: ++diag.seq, at: now() };
      if (ring === diag.console_errors) entry.text = String(message).slice(0, 500);
      else entry.message = String(message).slice(0, 1000);
      ring.push(entry);
      if (ring.length > 100) ring.shift();
    } catch {}
  };
  try {
    const original = console.error;
    console.error = function (...args) {
      try { record(diag.console_errors, args.join(' ')); } catch {}
      return Reflect.apply(original, this, args);
    };
  } catch {}
  addEventListener('error', event => record(diag.page_errors, event.message));
  addEventListener('unhandledrejection', event => record(diag.page_errors, event.reason));
  try {
    const resources = new PerformanceObserver(() => { net.lastActivity = now(); });
    resources.observe({ type: 'resource' });
  } catch {}
  const begin = () => {
    net.inflight++;
    net.lastActivity = now();
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      net.inflight--;
      net.lastActivity = now();
    };
  };
  try {
    const original = window.fetch;
    if (original) window.fetch = function (...args) {
      const finish = begin();
      try {
        const result = Reflect.apply(original, this, args);
        // Preserve rejection propagation, including unhandledrejection on ignored requests.
        return result.finally(finish);
      } catch (error) {
        finish();
        throw error;
      }
    };
  } catch {}
  try {
    const proto = XMLHttpRequest.prototype;
    const original = proto.send;
    proto.send = function (...args) {
      const finish = begin();
      const events = ['load', 'error', 'abort', 'timeout', 'loadend'];
      const complete = () => {
        finish();
        for (const type of events) {
          try { EventTarget.prototype.removeEventListener.call(this, type, complete, true); } catch {}
        }
      };
      try {
        for (const type of events) EventTarget.prototype.addEventListener.call(this, type, complete, true);
        return Reflect.apply(original, this, args);
      } catch (error) {
        complete();
        throw error;
      }
    };
  } catch {}
})();
