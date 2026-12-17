/* KlickPint — admin dashboard */
'use strict';

const $ = (id) => document.getElementById(id);
const loginWrap = $('loginWrap');
const admin     = $('admin');

let autoTimer = null;

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function showLogin() {
  loginWrap.style.display = 'flex';
  admin.classList.remove('ready');
  clearInterval(autoTimer);
}

function showAdmin() {
  loginWrap.style.display = 'none';
  admin.classList.add('ready');
  loadAll();
  scheduleAuto();
}

/* ── Auth ──────────────────────────────────────────────────────────────── */
async function checkSession() {
  try {
    const r = await fetch('/api/admin/session');
    const j = await r.json();
    if (j.authenticated) showAdmin(); else showLogin();
  } catch (_) {
    showLogin();
  }
}

$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('loginBtn');
  const err = $('loginErr');
  err.classList.remove('show');
  btn.disabled = true;
  btn.textContent = 'Signing in…';

  try {
    const r = await fetch('/api/admin/login', {
      method : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body   : JSON.stringify({ password: $('pw').value }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      err.textContent = j.error || 'Sign-in failed.';
      err.classList.add('show');
      return;
    }
    $('pw').value = '';
    showAdmin();
  } catch (_) {
    err.textContent = 'Cannot reach the server.';
    err.classList.add('show');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Sign in';
  }
});

$('logoutBtn').addEventListener('click', async () => {
  try { await fetch('/api/admin/logout', { method: 'POST' }); } catch (_) {}
  showLogin();
});

/* ── Data loading ──────────────────────────────────────────────────────── */
async function loadSummary() {
  const r = await fetch('/api/admin/summary');
  if (r.status === 401) return showLogin();
  const s = await r.json();

  $('statTotal').textContent   = s.totalDownloads.toLocaleString();
  $('statToday').textContent   = s.todayDownloads.toLocaleString();
  $('statFetches').textContent = s.todayFetches.toLocaleString();
  $('statIPs').textContent     = s.activeIPs.toLocaleString();
  $('statBanned').textContent = s.bannedIPs.toLocaleString();
  $('statCache').textContent  = `${s.cache.size}/${s.cache.maxSize}`;
  $('statMem').textContent    = s.memory;
  $('statUptime').textContent = fmtUptime(s.uptime);

  const st = $('pinterestStatus');
  if (s.pinterestHealth.ok) {
    st.innerHTML = '<span class="dot ok"></span> Pinterest OK';
  } else {
    st.innerHTML = `<span class="dot down"></span> Cooling down (${s.pinterestHealth.cooldownLeft}s left)`;
  }

  // Scheduled check of the two sources of pin data that still work: the pin
  // page and the widget API. Downloads are OK while either delivers. Hover
  // shows each source per kind, and the email setup.
  const w  = s.downloadHealth;
  const ws = $('widgetStatus');
  if (w) {
    const when = (t) => t ? new Date(t).toLocaleString() : 'never';
    const src  = (r) => !r ? '?' : r.ok ? 'OK' : r.error;
    const kind = (k) => {
      const d = w.detail && w.detail[k];
      return d ? `page ${src(d.html)} · widget ${src(d.widget)}` : 'not checked';
    };
    ws.title = [
      `Image: ${kind('image')}`,
      `Video: ${kind('video')}`,
      `Last check: ${when(w.checkedAt)}`,
      `Last success: ${when(w.lastOkAt)}`,
      w.emailConfigured ? 'Email alerts: on' : 'Email alerts: OFF (set SMTP_USER/SMTP_PASS)',
    ].join('\n');
    // One failed check is often Pinterest throttling us for a moment, so it
    // is a warning; DOWN needs as many failures in a row as the alert email.
    const failed = (n) => n === 1 ? '1 failed check' : `${n} failed checks`;
    const why    = w.rateLimited ? `rate-limited (${failed(w.fails)})` : failed(w.fails);
    if (!w.checked)  ws.innerHTML = '<span class="dot wait"></span> Downloads: not checked yet';
    else if (w.ok)   ws.innerHTML = w.widgetOk
      ? '<span class="dot ok"></span> Downloads OK'
      : '<span class="dot ok"></span> Downloads OK (widget API failing, pin page working)';
    else if (w.fails < (w.failsToAlert || 2))
                     ws.innerHTML = `<span class="dot warn"></span> Downloads: ${why}, retrying`;
    else             ws.innerHTML = `<span class="dot down"></span> Downloads DOWN${w.rateLimited ? ' (rate-limited)' : ''} since ${esc(when(w.downSince))}`;
  }
}

function buildQuery() {
  const params = new URLSearchParams();
  const q = $('fSearch').value.trim();
  const event = $('fEvent').value;
  const success = $('fSuccess').value;
  if (q) params.set('q', q);
  if (event) params.set('event', event);
  if (success) params.set('success', success);
  params.set('limit', '150');
  return params.toString();
}

async function loadActivity() {
  const r = await fetch('/api/admin/activity?' + buildQuery());
  if (r.status === 401) return showLogin();
  const { total, entries } = await r.json();

  $('actCount').textContent = `${entries.length} shown of ${total} matching`;
  $('actEmpty').style.display = entries.length ? 'none' : 'block';

  $('actBody').innerHTML = entries.map(rowHtml).join('');
}

function rowHtml(e) {
  const time = new Date(e.ts).toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const eventBadge = e.event === 'download'
    ? '<span class="badge badge-event download">Download</span>'
    : '<span class="badge badge-event">Fetch</span>';
  const outcome = e.success
    ? '<span class="badge badge-ok">OK</span>'
    : `<span class="badge badge-fail" title="${esc(e.error || '')}">Failed</span>`;
  const pinLink = e.pinId
    ? `<a href="https://www.pinterest.com/pin/${esc(e.pinId)}/" target="_blank" rel="noopener noreferrer">#${esc(e.pinId)}</a>`
    : '<span style="color:var(--text-3)">—</span>';

  return `<tr>
    <td class="ts">${esc(time)}</td>
    <td>${eventBadge}</td>
    <td class="ip">${esc(e.ip || '—')}</td>
    <td class="pin">${pinLink}</td>
    <td class="title">${esc(e.title || (e.event === 'download' ? '' : '') || '—')}</td>
    <td>${esc(e.label || (e.qualities != null ? e.qualities + ' options' : '—'))}${e.attempt > 1 ? ' <span class="muted">(retry)</span>' : ''}</td>
    <td>${e.source ? `<span class="src-chip src-${esc(e.source)}">${esc(SOURCE_NAMES[e.source] || e.source)}</span>` : '<span class="muted">—</span>'}</td>
    <td>${outcome}${e.ms != null ? ` <span class="muted">${(e.ms / 1000).toFixed(1)}s</span>` : ''}</td>
  </tr>`;
}

/* ── Contact messages ──────────────────────────────────────────────────── */
const TOPICS = {
  help: 'Download help', copyright: 'Copyright', privacy: 'Privacy', business: 'Business', other: 'Other',
};

async function loadMessages() {
  const r = await fetch('/api/admin/messages');
  if (r.status === 401) return showLogin();
  const { total, emailConfigured, messages } = await r.json();
  $('msgCount').textContent = total ? String(total) : '';
  $('msgTabCount').textContent = total ? String(total) : '';
  $('msgWarn').classList.toggle('show', !emailConfigured);
  $('msgEmpty').style.display = messages.length ? 'none' : 'block';
  $('msgList').innerHTML = messages.map((m) => {
    const time = new Date(m.ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    const subject = encodeURIComponent('Re: your message to KlickPint');
    const quoted  = encodeURIComponent('\n\n---\nYou wrote:\n' + m.message);
    return `<article class="msg" data-id="${esc(m.id)}">
      <div class="msg-meta">
        <span class="msg-topic">${esc(TOPICS[m.topic] || m.topic)}</span>
        <strong>${esc(m.name || 'No name')}</strong>
        <span>${esc(m.email)}</span>
        <span>· ${esc(time)}</span>
        <span>· ${m.emailed ? 'emailed' : 'not emailed'}</span>
        <span>· ${esc(m.ip || '')}</span>
      </div>
      ${m.pin ? `<div class="msg-pin">Pin: <a href="${esc(/^https?:\/\//i.test(m.pin) ? m.pin : '#')}" target="_blank" rel="noopener noreferrer">${esc(m.pin)}</a></div>` : ''}
      <div class="msg-body">${esc(m.message)}</div>
      <div class="msg-actions">
        <a href="mailto:${esc(m.email)}?subject=${subject}&body=${quoted}">Reply by email</a>
        <button type="button" data-del="${esc(m.id)}">Delete</button>
      </div>
    </article>`;
  }).join('');
}

$('msgList').addEventListener('click', async (e) => {
  const id = e.target.getAttribute && e.target.getAttribute('data-del');
  if (!id) return;
  if (!confirm('Delete this message permanently?')) return;
  const r = await fetch('/api/admin/messages/' + encodeURIComponent(id), { method: 'DELETE' });
  if (r.status === 401) return showLogin();
  if (!r.ok) return toast('Could not delete the message', 'err');
  toast('Message deleted', 'ok');
  loadMessages();
});

/* ── Analytics (traffic sources + download insights) ──────────────────── */
const SOURCE_NAMES = {
  direct: 'Direct', search: 'Search engines', social: 'Social media', ai: 'AI assistants',
  referral: 'Other websites', campaign: 'Campaigns (UTM)', paid: 'Paid ads', email: 'Email',
  internal: 'Internal', unknown: 'Unknown', other: 'Other',
};
const MEDIA_NAMES = { video: 'Video', image: 'Image', gif: 'GIF' };
const ERROR_NAMES = {
  NO_MEDIA: 'No video/image in pin', PIN_NOT_FOUND: 'Pin deleted / not found', INVALID_URL: 'Not a Pinterest link',
  COOLDOWN: 'Site in Pinterest cooldown', PINTEREST_BLOCKED: 'Pinterest refused', TIMEOUT: 'Timed out',
  FETCH_FAILED: 'Other fetch error', RATE_LIMIT: 'Rate limited', OTHER: 'Other',
};
const LANG_NAMES = { en: 'English', pt: 'Português' };

let rangeDays = Number(localStorage.getItem('kp-admin-days')) || 7;
const fmt = (n) => (n == null ? '–' : Number(n).toLocaleString());
const pct = (a, b) => (b ? Math.round((100 * a) / b) + '%' : '–');

let regionNames = null;
try { regionNames = new Intl.DisplayNames(['en'], { type: 'region' }); } catch (_) {}
function countryName(cc) {
  if (!cc || cc === '??') return 'Unknown';
  const flag = String.fromCodePoint(...[...cc].map((c) => 0x1f1a5 + c.charCodeAt(0)));
  let name = cc;
  try { name = (regionNames && regionNames.of(cc)) || cc; } catch (_) {}
  return `${flag} ${name}`;
}

function fmtUptime(sec) {
  if (sec == null) return '–';
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}

// A list of [label, count] rows drawn as horizontal bars.
function bars(el, rows, opts = {}) {
  const node = typeof el === 'string' ? $(el) : el;
  if (!rows || !rows.length) { node.innerHTML = '<div class="empty-sm">No data yet</div>'; return; }
  const total = opts.total || rows.reduce((a, r) => a + r[1], 0);
  const max = Math.max(...rows.map((r) => r[1]), 1);
  node.innerHTML = rows.map(([k, n]) => {
    const label = opts.label ? opts.label(k) : k;
    const cls = opts.cls ? ' ' + opts.cls(k) : '';
    return `<div class="bar-row" title="${esc(label)}: ${fmt(n)}">
      <div class="bar-label">${esc(label)}</div>
      <div class="bar-track"><div class="bar-fill${cls}" style="width:${Math.max(2, (100 * n) / max)}%"></div></div>
      <div class="bar-n">${fmt(n)} <span class="muted">${pct(n, total)}</span></div>
    </div>`;
  }).join('');
}

// 24 cells, darker = more.
function hours(el, map) {
  const vals = Array.from({ length: 24 }, (_, h) => (map && map[h]) || 0);
  const max = Math.max(...vals, 1);
  $(el).innerHTML = vals.map((v, h) =>
    `<div class="hr" title="${String(h).padStart(2, '0')}:00 – ${fmt(v)}"><div class="hr-cell" style="opacity:${v ? 0.15 + (0.85 * v) / max : 0.06}"></div><div class="hr-l">${h % 3 === 0 ? h : ''}</div></div>`
  ).join('');
}

function chart(t, days) {
  const el = $('chart');
  // One day: page views per hour. Longer: one group of bars per day.
  const pts = days === 1
    ? Array.from({ length: 24 }, (_, h) => ({ label: String(h).padStart(2, '0') + ':00', views: t.hours[h] || 0 }))
    : t.series.map((s) => ({ label: s.day.slice(5), ...s }));
  const max = Math.max(...pts.map((p) => Math.max(p.views || 0, p.visitors || 0, p.downloads || 0)), 1);
  const every = Math.ceil(pts.length / 15);
  el.innerHTML = `<div class="chart-in">${pts.map((p, i) => `
    <div class="col" title="${esc(p.label)}\nPage views: ${fmt(p.views)}${days === 1 ? '' : `\nVisitors: ${fmt(p.visitors)}\nLookups: ${fmt(p.lookups)}\nDownloads: ${fmt(p.downloads)}`}">
      <div class="col-bars">
        <div class="cb views" style="height:${(100 * (p.views || 0)) / max}%"></div>
        ${days === 1 ? '' : `<div class="cb visitors" style="height:${(100 * (p.visitors || 0)) / max}%"></div>
        <div class="cb dls" style="height:${(100 * (p.downloads || 0)) / max}%"></div>`}
      </div>
      <div class="col-l">${i % every === 0 ? esc(p.label) : ''}</div>
    </div>`).join('')}</div>`;
}

async function loadAnalytics() {
  const r = await fetch('/api/admin/analytics?days=' + rangeDays);
  if (r.status === 401) return showLogin();
  const a = await r.json();
  const t = a.traffic, d = a.downloads;
  const perDay = (n) => {
    if (a.days === 1 || !n) return '';
    const v = n / a.days;
    return `≈ ${v >= 10 ? fmt(Math.round(v)) : v.toFixed(1)} per day`;
  };

  $('rangeNote').textContent = a.days === 1
    ? `Today (${a.to}) · ${a.tz}`
    : `${a.from} → ${a.to} · ${a.tz}`;

  // KPIs
  $('kVisitors').textContent = fmt(t.visitors);  $('kVisitorsD').textContent = a.days > 1 ? 'counted per day, summed' : '';
  $('kViews').textContent    = fmt(t.views);     $('kViewsD').textContent = perDay(t.views);
  $('kSessions').textContent = fmt(t.sessions);  $('kSessionsD').textContent = t.sessions ? `${t.pagesPerSession} pages per session` : '';
  $('kLookups').textContent  = fmt(d.lookups);   $('kLookupsD').textContent = perDay(d.lookups);
  $('kSuccess').textContent  = d.successRate == null ? '–' : d.successRate + '%';
  $('kSuccessD').textContent = d.lookups ? `${fmt(d.lookupsOk)} of ${fmt(d.lookups)}` : '';
  $('kDownloads').textContent = fmt(d.downloads); $('kDownloadsD').textContent = perDay(d.downloads);
  const tLookups = t.sources.reduce((s, x) => s + x.lookups, 0);
  $('kConv').textContent  = t.sessions ? fmt(Math.round((100 * tLookups) / t.sessions)) : '–';
  $('kSpeed').textContent = d.avgLookupMs == null ? '–' : (d.avgLookupMs / 1000).toFixed(1) + 's';
  $('kSpeedD').textContent = d.avgLookupMs == null ? 'no timed lookups yet' : 'server time per lookup';

  chart(t, a.days);

  // Overview cards
  bars('ovSources', t.sources.filter((s) => s.sessions).map((s) => [s.cat, s.sessions]),
    { label: (k) => SOURCE_NAMES[k] || k, cls: (k) => 'src-' + k });
  bars('ovMedia', d.mediaTypes, { label: (k) => MEDIA_NAMES[k] || k });
  bars('ovErrors', d.errors, { label: (k) => ERROR_NAMES[k] || k, cls: () => 'bad' });

  // Sources table
  const totalSessions = t.sessions || 0;
  $('srcTable').innerHTML = t.sources.length ? t.sources.map((s) => `<tr>
      <td><span class="src-chip src-${esc(s.cat)}">${esc(SOURCE_NAMES[s.cat] || s.cat)}</span></td>
      <td class="num">${fmt(s.sessions)}</td>
      <td class="num">${pct(s.sessions, totalSessions)}</td>
      <td class="num">${fmt(s.lookups)}</td>
      <td class="num">${fmt(s.lookupsOk)}</td>
      <td class="num">${fmt(s.downloads)}</td>
      <td class="num">${s.sessions ? (s.lookups / s.sessions).toFixed(2) : '–'}</td>
    </tr>`).join('') : '<tr><td colspan="7" class="empty-sm">No visits recorded in this range yet.</td></tr>';

  bars('tLabels', t.sourceLabels.map((s) => [`${SOURCE_NAMES[s.cat] || s.cat}: ${s.label}`, s.sessions]));
  bars('tReferrers', t.referrers);
  bars('tUtm', t.utm);
  bars('tLanding', t.landing);
  bars('tPages', t.pages);
  bars('tCountries', t.countries, { label: countryName });
  bars('tDevices', t.devices, { label: (k) => k[0].toUpperCase() + k.slice(1) });
  bars('tBrowsers', t.browsers);
  bars('tOs', t.os);
  bars('tLangs', t.langs, { label: (k) => LANG_NAMES[k] || k });
  hours('tHours', t.hours);
  $('tzNote').textContent = `hours in ${a.tz}`;

  const visits = a.recentVisits || [];
  $('visitsEmpty').style.display = visits.length ? 'none' : 'block';
  $('visitsBody').innerHTML = visits.map((v) => `<tr>
      <td class="ts">${esc(new Date(v.ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }))}</td>
      <td class="mono">${esc(v.page)}${v.first ? ' <span class="muted">(landing)</span>' : ''}</td>
      <td><span class="src-chip src-${esc(v.source)}">${esc(SOURCE_NAMES[v.source] || v.source)}</span> <span class="muted">${esc(v.label === '(direct)' ? '' : v.label)}</span></td>
      <td>${esc(countryName(v.country))}</td>
      <td>${esc(v.device)} · ${esc(v.os)}</td>
      <td>${esc(v.browser)}</td>
    </tr>`).join('');

  // Downloads tab
  $('dLookups').textContent   = fmt(d.lookups);
  $('dOk').textContent        = fmt(d.lookupsOk);
  $('dDownloads').textContent = fmt(d.downloads);
  $('dIPs').textContent       = fmt(d.uniqueIPs);
  $('dRetries').textContent   = fmt(d.proxyRetries);
  bars('dMedia', d.mediaTypes, { label: (k) => MEDIA_NAMES[k] || k });
  bars('dQualities', d.qualities);
  bars('dErrors', d.errors, { label: (k) => ERROR_NAMES[k] || k, cls: () => 'bad' });
  hours('dHours', d.lookupHours);
  $('dCoverage').textContent = a.days > 30 ? 'activity log keeps 30 days, so this covers the last 30' : '';
  $('pinsEmpty').style.display = d.topPins.length ? 'none' : 'block';
  $('pinsBody').innerHTML = d.topPins.map((p) => `<tr>
      <td class="mono"><a href="https://www.pinterest.com/pin/${esc(p.pinId)}/" target="_blank" rel="noopener noreferrer">#${esc(p.pinId)}</a></td>
      <td class="title">${esc(p.title || '—')}</td>
      <td>${esc(MEDIA_NAMES[p.mediaType] || p.mediaType)}</td>
      <td class="num">${fmt(p.lookups)}</td>
      <td class="num">${fmt(p.downloads)}</td>
    </tr>`).join('');
}

/* ── Tabs + range ──────────────────────────────────────────────────────── */
function showTab(name) {
  document.querySelectorAll('.tab').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === name)));
  document.querySelectorAll('.tab-panel').forEach((p) => { p.hidden = p.dataset.panel !== name; });
  try { localStorage.setItem('kp-admin-tab', name); } catch (_) {}
}
document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
document.querySelectorAll('[data-goto]').forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); showTab(a.dataset.goto); }));

function setRange(days) {
  rangeDays = days;
  try { localStorage.setItem('kp-admin-days', String(days)); } catch (_) {}
  document.querySelectorAll('.range-btn').forEach((b) => b.classList.toggle('active', Number(b.dataset.days) === days));
}
document.querySelectorAll('.range-btn').forEach((b) => b.addEventListener('click', () => {
  setRange(Number(b.dataset.days));
  loadAnalytics().catch(() => toast('Failed to load analytics', 'err'));
}));
setRange([1, 7, 30, 90].includes(rangeDays) ? rangeDays : 7);
try { const t = localStorage.getItem('kp-admin-tab'); if (t && document.querySelector(`.tab[data-tab="${t}"]`)) showTab(t); } catch (_) {}

async function loadAll() {
  try {
    await Promise.all([loadSummary(), loadActivity(), loadMessages(), loadAnalytics()]);
  } catch (_) {
    toast('Failed to load admin data', 'err');
  }
}

/* ── Filters + auto-refresh ───────────────────────────────────────────── */
let searchDebounce;
$('fSearch').addEventListener('input', () => {
  clearTimeout(searchDebounce);
  searchDebounce = setTimeout(loadActivity, 300);
});
$('fEvent').addEventListener('change', loadActivity);
$('fSuccess').addEventListener('change', loadActivity);
$('refreshBtn').addEventListener('click', loadAll);

function scheduleAuto() {
  clearInterval(autoTimer);
  if (!$('fAuto').checked) return;
  autoTimer = setInterval(() => {
    if (document.visibilityState === 'visible') loadAll();
  }, 8000);
}
$('fAuto').addEventListener('change', scheduleAuto);

checkSession();
