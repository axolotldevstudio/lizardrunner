// monitor.js — sends a small report when the page hits an uncaught error.
// This lets the server show crashes that only happen for players.
(function () {
  'use strict';
  if (window.LR_NG) return; // offline Newgrounds build makes no network calls

  const MAX_REPORTS = 5;
  let sent = 0;
  const seen = new Set();

  function endpoint() {
    const base = window.SERVER_CONFIG?.global || window.CONFIG?.BACKEND_URL;
    return base ? `${String(base).replace(/\/$/, '')}/client-error` : null;
  }

  function report(message, source, line, col) {
    if (sent >= MAX_REPORTS) return;
    const key = `${message}|${source}|${line}`;
    if (seen.has(key)) return;
    seen.add(key);
    const url = endpoint();
    if (!url) return;
    sent += 1;
    const payload = JSON.stringify({
      message: String(message || '').slice(0, 300),
      source: String(source || '').slice(0, 200),
      line: Number(line) || 0,
      col: Number(col) || 0,
      page: location.pathname + location.search,
      ts: Date.now()
    });
    try {
      if (navigator.sendBeacon) {
        navigator.sendBeacon(url, new Blob([payload], { type: 'application/json' }));
      } else {
        fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: payload,
          keepalive: true
        }).catch(() => {});
      }
    } catch (e) {}
  }

  window.addEventListener('error', (ev) => {
    if (ev && ev.message) report(ev.message, ev.filename, ev.lineno, ev.colno);
  });
  window.addEventListener('unhandledrejection', (ev) => {
    const reason = ev && ev.reason;
    report(
      reason && reason.message ? reason.message : String(reason || 'Unhandled rejection'),
      'promise', 0, 0
    );
  });
})();
