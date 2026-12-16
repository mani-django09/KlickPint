/* KlickPint — shared UI behaviour (theme, nav, toast) */
'use strict';

/* ── Theme ─────────────────────────────────────────────────────────────
   The initial theme is applied by a tiny inline script in <head> so there
   is no flash. Here we only wire up the toggle. */
(function theme() {
  const root = document.documentElement;
  const btn  = document.querySelector('.theme-btn');
  if (!btn) return;

  const sync = () => {
    const dark = root.getAttribute('data-theme') === 'dark';
    const pt = (root.lang || '').toLowerCase().startsWith('pt');
    btn.setAttribute('aria-label', dark
      ? (pt ? 'Mudar para o modo claro' : 'Switch to light mode')
      : (pt ? 'Mudar para o modo escuro' : 'Switch to dark mode'));
    btn.setAttribute('aria-pressed', String(dark));
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', dark ? '#07070A' : '#FFFFFF');
  };

  btn.addEventListener('click', () => {
    const next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    root.setAttribute('data-theme', next);
    try { localStorage.setItem('kp-theme', next); } catch (_) {}
    sync();
  });

  sync();
})();

/* ── Mobile nav ────────────────────────────────────────────────────────── */
(function nav() {
  const toggle = document.querySelector('.nav-toggle');
  const drawer = document.getElementById('navDrawer');
  if (!toggle || !drawer) return;

  const setOpen = (open) => {
    drawer.classList.toggle('open', open);
    toggle.setAttribute('aria-expanded', String(open));
  };

  toggle.addEventListener('click', () => setOpen(!drawer.classList.contains('open')));
  drawer.addEventListener('click', (e) => { if (e.target.tagName === 'A') setOpen(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setOpen(false); });
  window.addEventListener('resize', () => { if (window.innerWidth > 768) setOpen(false); });
})();

/* ── Sticky nav shadow ─────────────────────────────────────────────────── */
(function stickyNav() {
  const el = document.querySelector('.nav');
  if (!el) return;
  const onScroll = () => el.classList.toggle('is-stuck', window.scrollY > 4);
  onScroll();
  window.addEventListener('scroll', onScroll, { passive: true });
})();

/* ── Toast ─────────────────────────────────────────────────────────────── */
window.toast = function toast(msg, type) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.className = 'toast show' + (type ? ' ' + type : '');
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.remove('show'), 3200);
};

/* ── Footer year ───────────────────────────────────────────────────────── */
document.querySelectorAll('[data-year]').forEach((el) => {
  el.textContent = String(new Date().getFullYear());
});

/* ── Service worker (offline shell + installable PWA / share target) ───── */
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

/* ── First-party visit stats (admin panel → Traffic) ──────────────────────
   One small request per page: the path, where the visitor came from
   (document.referrer) and any utm_* tags. The server keeps only daily
   counts; see "TRAFFIC ANALYTICS" in server.js. The first page of a browser
   session learns its source category and keeps it in sessionStorage, so a
   lookup or download can be credited to the source that brought the visitor. */
function visitSource() {
  try { return sessionStorage.getItem('kp-src') || 'unknown'; } catch (_) { return 'unknown'; }
}
window.visitSource = visitSource;

(function trackVisit() {
  if (location.pathname.startsWith('/admin')) return;
  try {
    let first = true;
    try {
      first = !sessionStorage.getItem('kp-src');
      if (first) sessionStorage.setItem('kp-src', 'unknown');
    } catch (_) {}
    const q = new URLSearchParams(location.search);
    const body = JSON.stringify({
      p : location.pathname,
      r : document.referrer || '',
      first,
      us: q.get('utm_source') || '',
      um: q.get('utm_medium') || '',
      uc: q.get('utm_campaign') || '',
    });
    fetch('/api/track', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body, keepalive: true, credentials: 'same-origin',
    })
      .then((r) => (r.status === 200 ? r.json() : null))
      .then((j) => {
        if (first && j && j.src) { try { sessionStorage.setItem('kp-src', j.src); } catch (_) {} }
      })
      .catch(() => {});
  } catch (_) {}
})();
