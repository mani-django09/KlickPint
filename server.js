'use strict';

// Load .env before anything else reads process.env. deploy.sh creates a
// .env file from .env.example, but nothing was ever actually loading it —
// PORT/NODE_ENV only ever worked because ecosystem.config.js sets them
// directly as PM2 env vars. ADMIN_PASSWORD has no such fallback, so it
// needs .env to actually be read.
require('dotenv').config();

const express     = require('express');
const cors        = require('cors');
const path        = require('path');
const fs          = require('fs');
const crypto      = require('crypto');
const axios       = require('axios');
const cheerio     = require('cheerio');
const rateLimit   = require('express-rate-limit');
const helmet      = require('helmet');
const compression = require('compression');
const morgan      = require('morgan');

const app  = express();
const PORT = process.env.PORT || 3020;

// ══════════════════════════════════════════════════════════════════
//  ANTI-BAN: User-Agent Pool — rotate per request so Pinterest
//  doesn't see the same UA hammering from one IP
// ══════════════════════════════════════════════════════════════════
const UA_POOL = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.3 Safari/605.1.15',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:124.0) Gecko/20100101 Firefox/124.0',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.6367.82 Mobile Safari/537.36',
];

const UA_MOBILE = [
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4.1 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/124.0.6367.88 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.6367.82 Mobile Safari/537.36',
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.6367.82 Mobile Safari/537.36',
];

function randomUA(mobile = false) {
  const pool = mobile ? UA_MOBILE : UA_POOL;
  return pool[Math.floor(Math.random() * pool.length)];
}

// ── Rotate Accept-Language too for extra stealth ──────────────────
const ACCEPT_LANGS = [
  'en-US,en;q=0.9',
  'en-GB,en;q=0.9',
  'en-US,en;q=0.8,hi;q=0.6',
  'en-US,en;q=0.9,fr;q=0.7',
];
function randomLang() {
  return ACCEPT_LANGS[Math.floor(Math.random() * ACCEPT_LANGS.length)];
}

function buildHeaders(mobile = false) {
  return {
    'User-Agent'               : randomUA(mobile),
    'Accept-Language'          : randomLang(),
    'Accept'                   : 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Encoding'          : 'gzip, deflate, br',
    'Sec-Fetch-Dest'           : 'document',
    'Sec-Fetch-Mode'           : 'navigate',
    'Sec-Fetch-Site'           : 'none',
    'Sec-Fetch-User'           : '?1',
    'Upgrade-Insecure-Requests': '1',
    'Cache-Control'            : 'max-age=0',
  };
}

// ══════════════════════════════════════════════════════════════════
//  ANTI-BAN: Pinterest block detector
//  Track consecutive failures → cool-down if Pinterest blocks us
// ══════════════════════════════════════════════════════════════════
const pinterestHealth = {
  failures       : 0,
  lastFailTime   : 0,
  cooldownUntil  : 0,   // epoch ms
  FAIL_THRESHOLD : 8,   // consecutive failures before cool-down
  COOLDOWN_MS    : 5 * 60 * 1000,  // 5 min cool-down
};

function pinterestOk() {
  if (Date.now() < pinterestHealth.cooldownUntil) return false;
  return true;
}

function recordPinterestSuccess() {
  pinterestHealth.failures = 0;
}

function recordPinterestFailure() {
  pinterestHealth.failures++;
  pinterestHealth.lastFailTime = Date.now();
  if (pinterestHealth.failures >= pinterestHealth.FAIL_THRESHOLD) {
    pinterestHealth.cooldownUntil = Date.now() + pinterestHealth.COOLDOWN_MS;
    console.warn(`[WARN] Pinterest blocked? Starting ${pinterestHealth.COOLDOWN_MS / 1000}s cool-down.`);
    pinterestHealth.failures = 0;
  }
}

// Errors the user should see verbatim. Anything else is mapped to a generic
// message so axios internals ("Request failed with status code 429") never leak.
class PinError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code   = code;
    this.status = status;
  }
}

// ══════════════════════════════════════════════════════════════════
//  ANTI-BAN: Retry with exponential back-off
// ══════════════════════════════════════════════════════════════════
// Speed note: this used to default to 3 attempts with 1s/2s back-off and
// retried 403s too. A 403 from Pinterest is a refusal, not a blip — the
// same request a second later gets the same answer — so retrying it only
// added ~3.5s before getPinInfo fell back to the HTML scrape. 403 now fails
// fast (the caller's fallback is the real "retry"), and the back-off is
// short enough that one retry of a network blip or 5xx costs < 1s.
async function withRetry(fn, maxAttempts = 2, baseDelay = 300) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const is429  = err.response?.status === 429;
      const is403  = err.response?.status === 403;
      const isLast = attempt === maxAttempts || is403;

      // A deleted pin stays deleted; retrying only burns time and requests.
      if (err.response?.status === 404 || err.response?.status === 410) throw err;

      if (isLast) {
        // Record exactly once per failed operation, right before giving up
        // — not on every intermediate attempt. This used to fire on every
        // non-final retry AND again in getPinInfo's outer catch, so a single
        // pin that got 429'd for all 3 attempts counted as 2-3 failures
        // toward pinterestHealth.FAIL_THRESHOLD (8). In practice that meant
        // 2-3 unlucky requests — not 8 — could trip the site-wide 5-minute
        // "Pinterest rate-limited us" cooldown for every visitor.
        if (is429 || is403) recordPinterestFailure();
        throw err;
      }

      const delay = baseDelay * Math.pow(2, attempt - 1) + Math.random() * 200;
      console.warn(`[Retry ${attempt}/${maxAttempts}] ${err.message} — waiting ${Math.round(delay)}ms`);
      await new Promise(r => setTimeout(r, delay));
    }
  }
}

// ══════════════════════════════════════════════════════════════════
//  ABUSE PROTECTION: auto-ban IPs that hammer the server
// ══════════════════════════════════════════════════════════════════
const abuseTracker = new Map();   // ip → { count, firstSeen, banned }
const ABUSE_WINDOW  = 60 * 1000; // 1 minute window
const ABUSE_MAX     = 20;        // max 20 requests per minute per IP
const BAN_DURATION  = 30 * 60 * 1000; // 30 min ban

function checkAbuse(ip) {
  const now  = Date.now();
  const data = abuseTracker.get(ip) || { count: 0, firstSeen: now, bannedUntil: 0 };

  // Still banned?
  if (data.bannedUntil > now) return false;

  // Reset window if expired
  if (now - data.firstSeen > ABUSE_WINDOW) {
    data.count     = 1;
    data.firstSeen = now;
    abuseTracker.set(ip, data);
    return true;
  }

  data.count++;
  if (data.count > ABUSE_MAX) {
    data.bannedUntil = now + BAN_DURATION;
    console.warn(`[ABUSE] IP ${ip} auto-banned for ${BAN_DURATION / 60000} minutes (${data.count} req/min)`);
    abuseTracker.set(ip, data);
    return false;
  }

  abuseTracker.set(ip, data);
  return true;
}

// Clean up abuse tracker every 10 min to prevent memory leak
setInterval(() => {
  const now = Date.now();
  for (const [ip, data] of abuseTracker) {
    if (now - data.firstSeen > BAN_DURATION && data.bannedUntil < now) {
      abuseTracker.delete(ip);
    }
  }
}, 10 * 60 * 1000);

// ── Security & Performance ─────────────────────────────────────────────────
// Content-Security-Policy. The pages use a few inline scripts (theme bootstrap,
// gtag, JSON-LD), so 'unsafe-inline' stays for script/style. The real protection
// is the host allow-list: only our own origin plus Google Analytics
// and Google AdSense can load scripts, and nothing can be framed or posted
// elsewhere. Images/media may come from any https host because ads and Pinterest
// thumbnails/previews are served from many CDN hostnames.
const GOOGLE_ADS_HOSTS = [
  'https://pagead2.googlesyndication.com',
  'https://*.googlesyndication.com',
  'https://*.doubleclick.net',
  'https://*.g.doubleclick.net',
  'https://www.googleadservices.com',
  'https://partner.googleadservices.com',
  'https://adservice.google.com',
  'https://www.google.com',
  'https://*.adtrafficquality.google',
  'https://fundingchoicesmessages.google.com',
];
const GOOGLE_ANALYTICS_HOSTS = [
  'https://www.googletagmanager.com',
  'https://*.google-analytics.com',
  'https://*.analytics.google.com',
];
app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc : ["'self'"],
      scriptSrc  : ["'self'", "'unsafe-inline'", ...GOOGLE_ANALYTICS_HOSTS, ...GOOGLE_ADS_HOSTS],
      styleSrc   : ["'self'", "'unsafe-inline'"],
      fontSrc    : ["'self'", 'data:'],
      imgSrc     : ["'self'", 'data:', 'blob:', 'https:'],
      mediaSrc   : ["'self'", 'blob:', 'https:'],
      connectSrc : ["'self'", ...GOOGLE_ANALYTICS_HOSTS, ...GOOGLE_ADS_HOSTS],
      frameSrc   : [...GOOGLE_ADS_HOSTS],
      objectSrc  : ["'none'"],
      baseUri    : ["'self'"],
      formAction : ["'self'"],
      frameAncestors: ["'self'"],
      ...(process.env.NODE_ENV === 'production' ? { upgradeInsecureRequests: [] } : {}),
    },
  },
}));
app.use(compression());

// Log the path only — never the query string. /api/download carries the
// Pinterest CDN URL as a query param and the privacy policy promises we do
// not retain submitted URLs, so it must not land in the access log.
morgan.token('pathonly', req => req.originalUrl.split('?')[0]);
app.use(morgan(':remote-addr :method :pathonly :status :res[content-length] - :response-time ms'));
// The site and its API are same-origin, so cross-origin browser access is not
// needed. Only our own domains (and localhost for development) are allowed.
const ALLOWED_ORIGINS = new Set([
  'https://klickpint.online',
  'https://www.klickpint.online',
  'http://localhost:' + PORT,
  'http://127.0.0.1:' + PORT,
]);
app.use('/api', cors({
  origin(origin, cb) {
    // No Origin header = same-origin navigation, curl or a server: nothing to block.
    cb(null, !origin || ALLOWED_ORIGINS.has(origin));
  },
}));
app.use(express.json({ limit: '10kb' }));  // prevent large body attacks

// One URL per page. express.static answers /index.html, /about (via the
// html extension option) and /pinterest-gif-downloader.html with the same
// 200 page as the address the canonical tag names, so Google sees several
// URLs carrying identical content. Send each alias to its canonical address
// with a 301, keeping any query string.
const PUBLIC_DIR = path.join(__dirname, 'public');
const EXTENSIONLESS_PAGES = new Set([
  '/pinterest-gif-downloader', '/pinterest-image-downloader',
  '/pt/pinterest-gif-downloader', '/pt/pinterest-image-downloader',
]);
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const p = req.path;
  if (p.startsWith('/api/')) return next();
  let to = null;
  const idx = p.match(/^(.*\/)index(\.html)?$/);
  if (idx) to = idx[1];
  else if (p.endsWith('.html') && EXTENSIONLESS_PAGES.has(p.slice(0, -5))) to = p.slice(0, -5);
  else if (!/\.[a-z0-9]+$/i.test(p) && !p.endsWith('/') && !EXTENSIONLESS_PAGES.has(p)) {
    const file = path.normalize(path.join(PUBLIC_DIR, p + '.html'));
    if (file.startsWith(PUBLIC_DIR + path.sep) && fs.existsSync(file)) to = p + '.html';
  }
  if (!to) return next();
  const q = req.originalUrl.indexOf('?');
  res.redirect(301, to + (q >= 0 ? req.originalUrl.slice(q) : ''));
});

app.use(express.static(path.join(__dirname, 'public'), {
  maxAge     : '1d',
  etag       : true,
  extensions : ['html'],   // /privacy → privacy.html, /terms → terms.html etc.
  setHeaders(res, filePath) {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    } else if (/\.(woff2|png|jpe?g|webp|svg|ico)$/i.test(filePath)) {
      // Fonts and images never change in place; a replaced file gets a new name.
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else if ((filePath.endsWith('.js') || filePath.endsWith('.css')) && res.req?.query?.v) {
      // Versioned URL (?v=…): safe to cache for a week. Run `npm run bump-assets`
      // after editing any CSS/JS so every page points at a new version.
      res.setHeader('Cache-Control', 'public, max-age=604800');
    } else if (filePath.endsWith('.js') || filePath.endsWith('.css')) {
      // Short cache + ETag revalidation, NOT the 1-day default below.
      // JS/CSS carry bug fixes — a 24h max-age means a returning visitor's
      // browser would keep running an already-fixed bug for up to a day
      // with no way to notice, since a hard max-age skips the revalidation
      // request entirely (unlike ETag-based 304s, which are near-free).
      res.setHeader('Cache-Control', 'public, max-age=300, must-revalidate');
    }
  }
}));

// Trust proxy (important when behind Nginx/Cloudflare)
app.set('trust proxy', 1);

// ── In-memory analytics ────────────────────────────────────────────────────
const stats = {
  totalDownloads : 0,   // /api/fetch requests (lookups), not actual file downloads
  todayDownloads : 0,
  lastReset      : new Date().toDateString(),
  ipDownloads    : new Map(),
};

setInterval(() => {
  const today = new Date().toDateString();
  if (stats.lastReset !== today) {
    stats.todayDownloads = 0;
    stats.lastReset = today;
    stats.ipDownloads.clear();
    console.log('[Stats] Daily reset done');
  }
}, 60 * 1000);

// ── Rate Limiters ──────────────────────────────────────────────────────────
// Per-IP: 25 fetches per hour
const fetchLimiter = rateLimit({
  windowMs : 60 * 60 * 1000,
  max      : 25,
  // No custom keyGenerator: express-rate-limit's default already keys on the
  // (proxy-aware) IP and normalises IPv6 into /56 subnets. A hand-rolled
  // `req.ip` key lets a single IPv6 client rotate addresses past the limit.
  standardHeaders: true,
  legacyHeaders  : false,
  handler: (req, res) => {
    console.warn(`[RATELIMIT] ${req.ip} hit hourly limit`);
    const resetAt    = req.rateLimit?.resetTime ? new Date(req.rateLimit.resetTime).getTime() : 0;
    const retryAfter = resetAt ? Math.max(1, Math.ceil((resetAt - Date.now()) / 1000)) : 3600;
    res.status(429).json({
      code       : 'RATE_LIMIT',
      error      : `You have reached the hourly limit. Please try again in ${Math.ceil(retryAfter / 60)} min.`,
      retryAfter,
    });
  },
});

// Global: 200 req/min (hard cap, bot protection)
const globalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max     : 200,
  standardHeaders: true,
  legacyHeaders  : false,
  message : { error: 'Too many requests. Slow down.' },
});

app.use(globalLimiter);

// ── Abuse middleware ───────────────────────────────────────────────────────
app.use((req, res, next) => {
  const ip = req.ip;
  if (!checkAbuse(ip)) {
    return res.status(429).json({
      error   : 'ABUSE_DETECTED',
      message : 'Too many requests. Your IP has been temporarily blocked.',
    });
  }
  next();
});

// ══════════════════════════════════════════════════════════════════
//  VIDEO URL CACHE — same pin ke liye Pinterest API baar baar
//  call nahi hogi. 30 min cache = 80% fewer Pinterest requests.
// ══════════════════════════════════════════════════════════════════
const videoCache = new Map();          // pinId → { data, expiresAt }
const CACHE_TTL  = 30 * 60 * 1000;   // 30 minutes
const CACHE_MAX  = 500;               // max entries (memory guard)

function cacheGet(pinId) {
  const entry = videoCache.get(pinId);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) { videoCache.delete(pinId); return null; }
  return entry.data;
}

function cacheSet(pinId, data) {
  // Evict oldest if at limit
  if (videoCache.size >= CACHE_MAX) {
    const firstKey = videoCache.keys().next().value;
    videoCache.delete(firstKey);
  }
  videoCache.set(pinId, { data, expiresAt: Date.now() + CACHE_TTL });
}

// Clean expired entries every 10 min
setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of videoCache)
    if (now > entry.expiresAt) videoCache.delete(id);
}, 10 * 60 * 1000);

// ══════════════════════════════════════════════════════════════════
//  ACTIVITY LOG — powers the admin panel. Records every fetch/download
//  request: timestamp, IP, pin, quality, outcome. Kept for ADMIN_RETENTION_
//  DAYS then purged automatically. This is a deliberate, documented change
//  from the site's earlier "we don't log URLs, IP logs purged in 24h"
//  privacy claim — privacy.html has been updated to match.
// ══════════════════════════════════════════════════════════════════
const DATA_DIR            = path.join(__dirname, 'data');
const ACTIVITY_LOG_PATH   = path.join(DATA_DIR, 'activity.jsonl');
const ACTIVITY_MEM_MAX    = 500;                 // fast in-memory window for the admin UI
const ACTIVITY_DISK_MAX   = 20000;                // hard cap on stored entries
const ACTIVITY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) { console.error('[Activity] mkdir failed', e.message); }

const recentActivity = []; // newest last; capped ring buffer mirrored to disk
let activitySeq = 0;

// Only one cluster worker runs the periodic disk trim, otherwise every
// worker rewrites the same file on its own timer and they'd stomp on each
// other's writes. PM2 sets NODE_APP_INSTANCE per worker in cluster mode;
// instance "0" (or a non-cluster run, where the var is unset) owns it.
const IS_TRIM_OWNER = !process.env.NODE_APP_INSTANCE || process.env.NODE_APP_INSTANCE === '0';

function loadRecentActivityFromDisk() {
  try {
    const raw = fs.readFileSync(ACTIVITY_LOG_PATH, 'utf8');
    const lines = raw.split('\n').filter(Boolean).slice(-ACTIVITY_MEM_MAX);
    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        recentActivity.push(entry);
        if (entry.seq >= activitySeq) activitySeq = entry.seq + 1;
      } catch (_) {}
    }
  } catch (_) { /* file doesn't exist yet on first run */ }
}
loadRecentActivityFromDisk();

// Reads the FULL activity log fresh from disk. The admin endpoints use this
// instead of `recentActivity` — PM2 cluster mode runs 2 worker processes
// with no shared memory, so a request logged by worker A is invisible to
// worker B's copy of `recentActivity`. Since the load balancer can route
// any given admin request to either worker, the in-memory array alone would
// show an incomplete, randomly-flickering slice of real activity. The disk
// file is the one thing both workers actually share.
function readActivityLog() {
  try {
    const raw = fs.readFileSync(ACTIVITY_LOG_PATH, 'utf8');
    const rows = [];
    for (const line of raw.split('\n')) {
      if (!line) continue;
      try { rows.push(JSON.parse(line)); } catch (_) {}
    }
    return rows;
  } catch (_) {
    return recentActivity.slice(); // file not created yet (first request after boot)
  }
}

function logActivity(entry) {
  const record = {
    seq  : activitySeq++,
    ts   : new Date().toISOString(),
    ...entry,
  };
  recentActivity.push(record);
  if (recentActivity.length > ACTIVITY_MEM_MAX) recentActivity.shift();

  // Fire-and-forget append. A single JSON line under ~4KB appends atomically
  // on POSIX even with multiple cluster workers writing concurrently — no
  // interleaved/corrupted lines, unlike a naive read-modify-write.
  fs.appendFile(ACTIVITY_LOG_PATH, JSON.stringify(record) + '\n', (err) => {
    if (err) console.error('[Activity] write failed', err.message);
  });
}

// Purge entries past the retention window and cap file size. Rewrites the
// whole file, so only the elected trim-owner worker ever does this.
function trimActivityLog() {
  if (!IS_TRIM_OWNER) return;
  fs.readFile(ACTIVITY_LOG_PATH, 'utf8', (err, raw) => {
    if (err) return; // nothing to trim yet
    const cutoff = Date.now() - ACTIVITY_RETENTION_MS;
    const kept = raw.split('\n').filter(Boolean)
      .map(line => { try { return JSON.parse(line); } catch (_) { return null; } })
      .filter(e => e && new Date(e.ts).getTime() >= cutoff)
      .slice(-ACTIVITY_DISK_MAX);
    const tmpPath = ACTIVITY_LOG_PATH + '.tmp';
    fs.writeFile(tmpPath, kept.map(e => JSON.stringify(e)).join('\n') + (kept.length ? '\n' : ''), (werr) => {
      if (werr) return console.error('[Activity] trim write failed', werr.message);
      fs.rename(tmpPath, ACTIVITY_LOG_PATH, (rerr) => {
        if (rerr) console.error('[Activity] trim rename failed', rerr.message);
        else console.log(`[Activity] trimmed to ${kept.length} entries`);
      });
    });
  });
}
setInterval(trimActivityLog, 60 * 60 * 1000); // hourly

// ══════════════════════════════════════════════════════════════════
//  TRAFFIC ANALYTICS (first-party, for the admin panel)
//  Every public page sends one small beacon (/api/track, from app.js) with
//  its path, document.referrer and any utm_* tags. We keep only DAILY
//  COUNTS here, never a per-visit record with an IP:
//    - the referrer is reduced to its host name,
//    - country comes from Cloudflare's CF-IPCountry header,
//    - unique visitors are counted with a hash of IP + user agent salted
//      with a random value that changes every day; the hashes are thrown
//      away with the day, so visits can't be linked across days,
//    - day buckets older than TRAFFIC_KEEP_DAYS are deleted.
//  The "source" of a visit is decided on the first page of a browser
//  session (sessionStorage), then sent along with lookups and downloads so
//  the panel can show which sources actually lead to downloads.
//  Single-process note: the counters live in this process and are flushed
//  to data/traffic.json every minute and on shutdown. That matches how the
//  site runs (one systemd process); PM2 cluster mode would split them.
// ══════════════════════════════════════════════════════════════════
const TRAFFIC_PATH      = path.join(DATA_DIR, 'traffic.json');
const TRAFFIC_KEEP_DAYS = 90;
const STATS_TZ          = process.env.STATS_TZ || 'Asia/Kolkata';
const SOURCES           = ['direct', 'search', 'social', 'ai', 'referral', 'campaign', 'paid', 'email', 'internal', 'unknown'];

const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: STATS_TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const hourFmt = new Intl.DateTimeFormat('en-GB', { timeZone: STATS_TZ, hour: '2-digit', hourCycle: 'h23' });
function dayKey(ts = Date.now()) { return dayFmt.format(new Date(ts)); }      // YYYY-MM-DD in STATS_TZ
function hourOf(ts) { return Number(hourFmt.format(new Date(ts))) % 24; }

const SEARCH_RE = /(^|\.)(google\.[a-z.]+|bing\.com|yahoo\.[a-z.]+|duckduckgo\.com|yandex\.[a-z.]+|baidu\.com|ecosia\.org|search\.brave\.com|naver\.com|seznam\.cz|qwant\.com|startpage\.com|sogou\.com|so\.com|ask\.com|aol\.com)$/i;
const AI_RE     = /(^|\.)(chatgpt\.com|chat\.openai\.com|openai\.com|perplexity\.ai|gemini\.google\.com|copilot\.microsoft\.com|claude\.ai|you\.com|phind\.com|meta\.ai|deepseek\.com|grok\.com)$/i;
const SOCIAL_RE = /(^|\.)(pinterest\.[a-z.]+|pin\.it|facebook\.com|fb\.com|fb\.me|m\.facebook\.com|l\.facebook\.com|instagram\.com|l\.instagram\.com|t\.co|twitter\.com|x\.com|reddit\.com|youtube\.com|youtu\.be|tiktok\.com|linkedin\.com|lnkd\.in|whatsapp\.com|wa\.me|telegram\.org|t\.me|quora\.com|threads\.net|snapchat\.com|discord\.com|vk\.com|tumblr\.com)$/i;
const SITE_HOSTS = new Set(['klickpint.online', 'www.klickpint.online', 'localhost', '127.0.0.1']);

// Friendly label for a search engine / social / AI host, so "www.google.co.in"
// and "google.com" both count as "Google".
function hostLabel(host) {
  const h = host.replace(/^(www|m|l|lm|mobile)\./, '');
  const map = [
    [/^google\./, 'Google'], [/^bing\.com$/, 'Bing'], [/yahoo\./, 'Yahoo'], [/^duckduckgo\.com$/, 'DuckDuckGo'],
    [/^yandex\./, 'Yandex'], [/^baidu\.com$/, 'Baidu'], [/^ecosia\.org$/, 'Ecosia'], [/brave\.com$/, 'Brave Search'],
    [/^pinterest\.|^pin\.it$/, 'Pinterest'], [/facebook\.com$|^fb\.(com|me)$/, 'Facebook'], [/instagram\.com$/, 'Instagram'],
    [/^t\.co$|^twitter\.com$|^x\.com$/, 'X / Twitter'], [/reddit\.com$/, 'Reddit'], [/^youtube\.com$|^youtu\.be$/, 'YouTube'],
    [/tiktok\.com$/, 'TikTok'], [/linkedin\.com$|^lnkd\.in$/, 'LinkedIn'], [/whatsapp\.com$|^wa\.me$/, 'WhatsApp'],
    [/^t\.me$|telegram\.org$/, 'Telegram'], [/quora\.com$/, 'Quora'],
    [/chatgpt\.com$|openai\.com$/, 'ChatGPT'], [/perplexity\.ai$/, 'Perplexity'], [/^gemini\.google\.com$/, 'Gemini'],
    [/copilot\.microsoft\.com$/, 'Copilot'], [/claude\.ai$/, 'Claude'],
  ];
  for (const [re, label] of map) if (re.test(h)) return label;
  return h;
}

function classifySource(refHost, utm) {
  if (utm.source) {
    const m = (utm.medium || '').toLowerCase();
    const cat = /^(cpc|ppc|paid|paidsearch|paid_social|paidsocial|display|cpm|ads?)$/.test(m) ? 'paid'
      : /^e-?mail|newsletter$/.test(m) ? 'email'
      : /^social|social-network|social_media$/.test(m) ? 'social'
      : 'campaign';
    return { cat, label: utm.source };
  }
  if (!refHost) return { cat: 'direct', label: '(direct)' };
  if (SITE_HOSTS.has(refHost)) return { cat: 'internal', label: refHost };
  if (AI_RE.test(refHost))     return { cat: 'ai', label: hostLabel(refHost) };
  if (SEARCH_RE.test(refHost)) return { cat: 'search', label: hostLabel(refHost) };
  if (SOCIAL_RE.test(refHost)) return { cat: 'social', label: hostLabel(refHost) };
  return { cat: 'referral', label: refHost.replace(/^www\./, '') };
}

function deviceOf(ua) {
  if (/iPad|Tablet|PlayBook|Silk|(Android(?!.*Mobile))/i.test(ua)) return 'tablet';
  if (/Mobi|iPhone|iPod|Android|Windows Phone|Opera Mini/i.test(ua)) return 'mobile';
  return 'desktop';
}
function browserOf(ua) {
  if (/Edg\//.test(ua)) return 'Edge';
  if (/OPR\/|Opera/.test(ua)) return 'Opera';
  if (/SamsungBrowser/.test(ua)) return 'Samsung Internet';
  if (/UCBrowser/.test(ua)) return 'UC Browser';
  if (/FBAN|FBAV|Instagram|Pinterest\//.test(ua)) return 'In-app browser';
  if (/Firefox|FxiOS/.test(ua)) return 'Firefox';
  if (/CriOS|Chrome\//.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua)) return 'Safari';
  return 'Other';
}
function osOf(ua) {
  if (/Windows/.test(ua)) return 'Windows';
  if (/Android/.test(ua)) return 'Android';
  if (/iPhone|iPad|iPod/.test(ua)) return 'iOS';
  if (/Mac OS X|Macintosh/.test(ua)) return 'macOS';
  if (/CrOS/.test(ua)) return 'ChromeOS';
  if (/Linux/.test(ua)) return 'Linux';
  return 'Other';
}
const BOT_RE = /bot|crawl|spider|slurp|preview|fetch|monitor|lighthouse|headless|curl|wget|python|axios|node-fetch|go-http|java\/|httpclient|facebookexternalhit|embedly|vkshare|whatsapp\/|telegrambot/i;

const traffic = { days: {}, today: { day: '', salt: '', hashes: [] } };
let trafficVisitorSet = new Set();
let trafficDirty = false;
const recentVisits = [];        // last few visits for the "live" table; memory only, no IP
const RECENT_VISITS_MAX = 60;

function loadTraffic() {
  try {
    const j = JSON.parse(fs.readFileSync(TRAFFIC_PATH, 'utf8'));
    if (j && typeof j.days === 'object') traffic.days = j.days;
    if (j && j.today && j.today.day === dayKey()) {
      traffic.today = j.today;
      trafficVisitorSet = new Set(j.today.hashes || []);
    }
  } catch (_) { /* first run */ }
}
loadTraffic();

function saveTraffic(sync = false) {
  if (!trafficDirty) return;
  trafficDirty = false;
  const cutoff = dayKey(Date.now() - TRAFFIC_KEEP_DAYS * 24 * 60 * 60 * 1000);
  for (const d of Object.keys(traffic.days)) if (d < cutoff) delete traffic.days[d];
  traffic.today.hashes = [...trafficVisitorSet];
  const body = JSON.stringify(traffic);
  const tmp = TRAFFIC_PATH + '.tmp';
  if (sync) {
    try { fs.writeFileSync(tmp, body); fs.renameSync(tmp, TRAFFIC_PATH); }
    catch (e) { console.error('[Traffic] save failed', e.message); }
    return;
  }
  fs.writeFile(tmp, body, (err) => {
    if (err) return console.error('[Traffic] save failed', err.message);
    fs.rename(tmp, TRAFFIC_PATH, (rerr) => { if (rerr) console.error('[Traffic] rename failed', rerr.message); });
  });
}
setInterval(() => saveTraffic(), 60 * 1000).unref();

function bucket(day = dayKey()) {
  if (!traffic.days[day]) {
    traffic.days[day] = {
      views: 0, visitors: 0, sessions: 0,
      sources: {}, sourceLabels: {}, referrers: {}, landing: {}, pages: {}, utm: {},
      countries: {}, devices: {}, browsers: {}, os: {}, langs: {}, hours: {},
      lookups: {}, lookupsOk: {}, downloads: {},
    };
  }
  return traffic.days[day];
}
const inc = (obj, key, n = 1) => { if (key) obj[key] = (obj[key] || 0) + n; };
// Keep the per-day maps from growing without bound (e.g. thousands of odd
// referrer hosts): once a map has MAP_MAX keys, new keys go to "(other)".
const MAP_MAX = 300;
const incCapped = (obj, key, n = 1) => {
  if (!key) return;
  inc(obj, Object.prototype.hasOwnProperty.call(obj, key) || Object.keys(obj).length < MAP_MAX ? key : '(other)', n);
};

function countVisitor(req) {
  const day = dayKey();
  if (traffic.today.day !== day) {
    traffic.today = { day, salt: crypto.randomBytes(16).toString('hex'), hashes: [] };
    trafficVisitorSet = new Set();
  }
  const h = crypto.createHash('sha256')
    .update(traffic.today.salt + '|' + req.ip + '|' + (req.get('user-agent') || ''))
    .digest('base64url').slice(0, 12);
  if (trafficVisitorSet.has(h) || trafficVisitorSet.size >= 200000) return false;
  trafficVisitorSet.add(h);
  return true;
}

const cleanPath = (p) => {
  const s = String(p || '/').split(/[?#]/)[0].slice(0, 120);
  return /^\/[\w\-./]*$/.test(s) ? s.replace(/\.html$/, '').replace(/\/index$/, '/') || '/' : '(other)';
};
const cleanTag = (v) => String(v || '').trim().toLowerCase().replace(/[^\w.\-+ ]/g, '').slice(0, 60);
const validSource = (s) => (SOURCES.includes(s) ? s : 'unknown');

const trackLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max     : 300,
  standardHeaders: false,
  legacyHeaders  : false,
  handler : (req, res) => res.status(204).end(),   // silently drop, never bother the page
});

app.post('/api/track', trackLimiter, (req, res) => {
  const ua = String(req.get('user-agent') || '');
  if (!ua || BOT_RE.test(ua)) return res.status(204).end();
  const b = req.body && typeof req.body === 'object' ? req.body : {};

  let refHost = '';
  try { if (b.r) refHost = new URL(String(b.r).slice(0, 500)).hostname.toLowerCase(); } catch (_) {}
  const utm = { source: cleanTag(b.us), medium: cleanTag(b.um), campaign: cleanTag(b.uc) };
  const src = classifySource(refHost, utm);
  const page = cleanPath(b.p);
  const country = /^[A-Z]{2}$/.test(req.get('cf-ipcountry') || '') ? req.get('cf-ipcountry') : '??';
  const device = deviceOf(ua);
  const browser = browserOf(ua);
  const os = osOf(ua);
  const lang = /^\/pt(\/|$)/.test(page) ? 'pt' : 'en';
  const now = Date.now();
  const d = bucket();

  d.views++;
  incCapped(d.pages, page);
  inc(d.hours, String(hourOf(now)));
  if (countVisitor(req)) {
    d.visitors++;
    incCapped(d.countries, country);
    inc(d.devices, device);
    inc(d.browsers, browser);
    inc(d.os, os);
  }
  // A session = the first page a browser tab lands on. That's where the
  // source is decided; later pages in the same session only add views.
  if (b.first === true && src.cat !== 'internal') {
    d.sessions++;
    inc(d.sources, src.cat);
    incCapped(d.sourceLabels, `${src.cat}|${src.label}`);
    incCapped(d.landing, page);
    inc(d.langs, lang);
    if (refHost && !SITE_HOSTS.has(refHost)) incCapped(d.referrers, refHost.replace(/^www\./, ''));
    if (utm.source) incCapped(d.utm, [utm.source, utm.medium || '-', utm.campaign || '-'].join(' / '));
  }
  trafficDirty = true;

  recentVisits.push({ ts: new Date(now).toISOString(), page, source: src.cat, label: src.label, first: b.first === true, country, device, browser, os });
  if (recentVisits.length > RECENT_VISITS_MAX) recentVisits.shift();

  // The first page of a session gets its source category back; app.js keeps
  // it in sessionStorage and sends it with lookups and downloads.
  if (b.first === true) return res.json({ src: src.cat });
  res.status(204).end();
});

// Called from /api/fetch and /api/download with the source the page sent.
function trafficConversion(kind, source, ok = true) {
  const d = bucket();
  const s = validSource(source);
  if (kind === 'lookup') { inc(d.lookups, s); if (ok) inc(d.lookupsOk, s); }
  else if (kind === 'download') inc(d.downloads, s);
  trafficDirty = true;
}

// ══════════════════════════════════════════════════════════════════
//  ADMIN AUTH — stateless signed session cookie, not an in-memory
//  session Map. Cluster mode runs 2 worker processes with no shared
//  memory; a Map-based session store would randomly log the admin out
//  whenever the load balancer routed them to the other worker. A token
//  signed with an HMAC derived from ADMIN_PASSWORD verifies the same way
//  on every worker without needing shared state.
// ══════════════════════════════════════════════════════════════════
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const ADMIN_SESSION_MS = 12 * 60 * 60 * 1000; // 12 hours

if (!ADMIN_PASSWORD) {
  console.warn('[ADMIN] ADMIN_PASSWORD is not set — the admin panel is disabled until it is.');
}

const ADMIN_KEY = ADMIN_PASSWORD
  ? crypto.createHash('sha256').update('klickpint-admin:' + ADMIN_PASSWORD).digest()
  : null;

function signAdminToken() {
  const payload = Buffer.from(JSON.stringify({ exp: Date.now() + ADMIN_SESSION_MS })).toString('base64url');
  const sig = crypto.createHmac('sha256', ADMIN_KEY).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyAdminToken(token) {
  if (!ADMIN_KEY || !token || typeof token !== 'string') return false;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return false;
  const expected = crypto.createHmac('sha256', ADMIN_KEY).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  try {
    const { exp } = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return typeof exp === 'number' && exp > Date.now();
  } catch (_) {
    return false;
  }
}

// No cookie-parser dependency — we only ever need to read one cookie.
function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}

function requireAdmin(req, res, next) {
  if (!ADMIN_KEY) return res.status(503).json({ error: 'Admin panel is not configured.' });
  if (!verifyAdminToken(readCookie(req, 'kp_admin'))) return res.status(401).json({ error: 'Not authenticated.' });
  next();
}

// ══════════════════════════════════════════════════════════════════
//  QUALITY MAP & HELPERS
// ══════════════════════════════════════════════════════════════════
const QUALITY_MAP = {
  V_1080P : { label: '1080p', tag: 'Full HD',  order: 1 },
  V_720P  : { label: '720p',  tag: 'HD',       order: 2 },
  V_480P  : { label: '480p',  tag: 'Standard', order: 3 },
  V_360P  : { label: '360p',  tag: 'Low',      order: 4 },
};

function detectQualityFromUrl(url) {
  if (/V_1080P|1080/i.test(url)) return '1080p';
  if (/V_720P|720/i.test(url))   return '720p';
  if (/V_480P|480/i.test(url))   return '480p';
  if (/V_360P|360/i.test(url))   return '360p';
  return 'Video';
}

// Pinterest reports video_list durations in MILLISECONDS. Older pins
// occasionally carry seconds instead, so normalise both into seconds —
// without this a 30 s clip renders as "500:00".
function normalizeDuration(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > 1000 ? Math.round(n / 1000) : Math.round(n);
}

function formatDuration(seconds) {
  if (!seconds) return '';
  const m = Math.floor(seconds / 60);
  const s = String(seconds % 60).padStart(2, '0');
  return `${m}:${s}`;
}

// Dedup by LABEL, not URL. The HTML fallback below walks the *entire* page
// JSON recursively, which includes related-pins / "more like this" carousel
// data — each of those pins has its own video_list with a different CDN URL
// at the same resolution. URL-based dedup let five different "720p" videos
// (from five different pins) through as if they were five real options for
// the one video the user asked for.
function deduplicateAndSort(videos) {
  const seen = new Set();
  const ORDER = { '1080p':1,'720p':2,'480p':3,'360p':4,'HD':5,'Video':6 };
  return videos
    .filter(v => { if (!v.url || !v.label || seen.has(v.label)) return false; seen.add(v.label); return true; })
    .sort((a, b) => (ORDER[a.label] || 99) - (ORDER[b.label] || 99));
}

// Only the FIRST video_list found in the page JSON belongs to the pin the
// user asked for — it appears earliest in Pinterest's initial-state blob,
// ahead of any related-pins data. Stop recursing the moment one is consumed
// so we never mix in another pin's qualities.
function extractVideosFromObj(obj, out, state = { done: false }) {
  if (state.done || !obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    for (const item of obj) { extractVideosFromObj(item, out, state); if (state.done) return; }
    return;
  }
  if (obj.video_list && typeof obj.video_list === 'object') {
    let added = false;
    for (const [key, meta] of Object.entries(QUALITY_MAP)) {
      const v = obj.video_list[key];
      if (v?.url && !out.find(x => x.label === meta.label)) {
        out.push({ label: meta.label, tag: meta.tag, url: v.url, type: 'video', order: meta.order });
        added = true;
      }
    }
    if (added) { state.done = true; return; }
  }
  for (const val of Object.values(obj)) { extractVideosFromObj(val, out, state); if (state.done) return; }
}

// Fixed, literal domain list — deliberately NOT a generic "ends with
// pinterest.<anything>" pattern. A pattern like /pinterest\.[a-z.]+$/ also
// matches "pinterest.evil.com" (the SLD there is "evil", "pinterest" is just
// a subdomain label), which would let an attacker point our server at an
// internal/private address. Each entry below is checked as an exact host or
// a "ends with '.' + entry" subdomain match, so "pinterest.com" can never
// match "notpinterest.com" or "pinterest.com.evil.net" either.
const PINTEREST_DOMAINS = [
  'pin.it', 'pinterest.com',
  'pinterest.co.uk', 'pinterest.de', 'pinterest.fr', 'pinterest.it',
  'pinterest.es', 'pinterest.ca', 'pinterest.com.au', 'pinterest.co.nz',
  'pinterest.co.kr', 'pinterest.jp', 'pinterest.ru', 'pinterest.se',
  'pinterest.dk', 'pinterest.at', 'pinterest.ch', 'pinterest.ie',
  'pinterest.pt', 'pinterest.nl', 'pinterest.com.mx', 'pinterest.ph',
  'pinterest.co.in', 'pinterest.com.br', 'pinterest.pl',
];

function isPinterestHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return PINTEREST_DOMAINS.some(d => h === d || h.endsWith('.' + d));
}

// ── Resolve short/shared URLs ──────────────────────────────────────────────
// Pinterest's own share/address-bar URLs often carry a title slug before the
// ID: /pin/easy-pasta-recipe--739716307579351127/. The old /pin/(\d+) match
// missed those, fetched the page, still found no "/pin/<digits>" in the URL
// and told the user the link "doesn't lead to a pin".
const PIN_PATH_RE = /\/pin\/(?:[^/?#]*--)?(\d+)/;

async function resolveUrl(rawUrl) {
  const direct = rawUrl.match(/pinterest\.[a-z.]+\/pin\/(?:[^/?#]*--)?(\d+)/);
  if (direct) return { pinId: direct[1], cleanUrl: `https://www.pinterest.com/pin/${direct[1]}/` };

  // SSRF guard: without this, ANY string merely containing the substring
  // "pinterest" or "pin.it" (checked by the route handler) reaches this
  // point and gets fetched verbatim — e.g. "https://evil.example/?pinterest"
  // or an internal address disguised the same way. Only actually resolve
  // URLs whose host is a real Pinterest domain.
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_) {
    throw new PinError('INVALID_URL', 'Please enter a valid Pinterest URL.');
  }
  if (!isPinterestHost(parsed.hostname)) {
    throw new PinError('INVALID_URL', 'Please enter a valid Pinterest URL.');
  }

  const cachedId = shortLinkGet(rawUrl);
  const pinId    = cachedId || await followToPin(rawUrl);
  if (pinId) {
    if (!cachedId) shortLinkSet(rawUrl, pinId);
    return { pinId, cleanUrl: `https://www.pinterest.com/pin/${pinId}/` };
  }
  throw new PinError('PIN_NOT_FOUND', "That link doesn't lead to a pin. It may have been deleted, or it points to a board or profile.", 404);
}

// Follow a short link's redirects one hop at a time and stop at the first
// URL that names a pin. This used to let axios follow every redirect and
// then download the final pin PAGE (~1MB of HTML) just to read its URL —
// a pin.it link already says "/pin/<id>/" in the 2nd–3rd Location header.
// Bodies are never read (stream destroyed), and the hop limit matches the
// old maxRedirects: 10. The host allowlist check above runs before this.
async function followToPin(startUrl) {
  let url = startUrl;
  for (let hop = 0; hop <= 10; hop++) {
    const m = url.match(PIN_PATH_RE);
    if (m) return m[1];
    if (hop === 10) break;
    const resp = await withRetry(() =>
      axios.get(url, {
        maxRedirects  : 0,
        timeout       : 8000,
        headers       : buildHeaders(),
        responseType  : 'stream',
        validateStatus: () => true,
      })
    );
    resp.data?.destroy?.();
    const loc = resp.headers?.location;
    if (resp.status < 300 || resp.status >= 400 || !loc) break;
    let next;
    try { next = new URL(loc, url); } catch (_) { break; }
    // SSRF guard for every hop, not just the first URL: never follow a
    // redirect off Pinterest's own domains (or to a non-http(s) scheme).
    if (!/^https?:$/.test(next.protocol) || !isPinterestHost(next.hostname)) break;
    url = next.href;
  }
  return null;
}

// pin.it links are permanent, so remember where they point. Saves the
// whole redirect walk when the same short link is pasted again (common:
// one shared link, many visitors).
const shortLinkCache = new Map();          // rawUrl → { pinId, expiresAt }
const SHORTLINK_TTL  = 24 * 60 * 60 * 1000;
const SHORTLINK_MAX  = 2000;

function shortLinkGet(key) {
  const e = shortLinkCache.get(key);
  if (!e) return null;
  if (Date.now() > e.expiresAt) { shortLinkCache.delete(key); return null; }
  return e.pinId;
}

function shortLinkSet(key, pinId) {
  if (shortLinkCache.size >= SHORTLINK_MAX) shortLinkCache.delete(shortLinkCache.keys().next().value);
  shortLinkCache.set(key, { pinId, expiresAt: Date.now() + SHORTLINK_TTL });
}

// ── Pinterest API (primary method) ────────────────────────────────────────
// No artificial "human-like" delay before the call any more: it added
// 150–600ms to every lookup, and one server-side request per user lookup
// doesn't look like a burst to Pinterest anyway. Rate limits + the 429/403
// cool-down are what actually protect us.
//
// When the API answers 403 (as of Nov 2026 it does for every logged-out
// request — measured locally on 5/5 real pins), skip it for API_SKIP_MS and
// go straight to the HTML scrape, which works. One probe per window keeps
// noticing if Pinterest opens it again. Saves ~400ms and one wasted
// Pinterest request per lookup.
const API_SKIP_MS = 10 * 60 * 1000;
let apiSkipUntil  = 0;

async function fetchViaAPI(pinId) {
  if (Date.now() < apiSkipUntil) throw Object.assign(new Error('API skipped (403 recently)'), { code: 'API_SKIPPED' });
  try {
    return await fetchViaAPIOnce(pinId);
  } catch (err) {
    if (err.response?.status === 403) apiSkipUntil = Date.now() + API_SKIP_MS;
    throw err;
  }
}

async function fetchViaAPIOnce(pinId) {
  const url = `https://www.pinterest.com/resource/PinResource/get/?source_url=%2Fpin%2F${pinId}%2F&data=%7B%22options%22%3A%7B%22id%22%3A%22${pinId}%22%2C%22field_set_key%22%3A%22detailed%22%7D%7D`;

  const resp = await withRetry(() =>
    axios.get(url, {
      timeout: 8000,
      headers: {
        ...buildHeaders(),
        'Accept'           : 'application/json, text/javascript, */*; q=0.01',
        'Referer'          : `https://www.pinterest.com/pin/${pinId}/`,
        'X-Requested-With' : 'XMLHttpRequest',
        'X-APP-VERSION'    : 'a18b04b',
        'X-Pinterest-AppState': 'active',
      },
    })
  );

  const data = resp.data?.resource_response?.data;
  if (!data) throw new Error('Pinterest API returned empty data');
  recordPinterestSuccess();
  return data;
}

// ── HTML Scrape (fallback) ─────────────────────────────────────────────────
async function fetchViaHTML(cleanUrl) {
  const resp = await withRetry(() =>
    axios.get(cleanUrl, {
      timeout: 10000,
      headers: buildHeaders(true),  // mobile UA for fallback
    })
  );

  const $      = cheerio.load(resp.data);
  const result = { videos: [], title: '', thumbnail: '' };

  result.title     = $('meta[property="og:title"]').attr('content')  || $('title').text() || 'Pinterest Video';
  result.thumbnail = $('meta[property="og:image"]').attr('content')  || '';

  const ogVid = $('meta[property="og:video"]').attr('content') || $('meta[property="og:video:url"]').attr('content');
  if (ogVid) result.videos.push({ label: 'HD', tag: 'High', url: ogVid, type: 'video' });

  // Shared across every <script> tag, not reset per-tag — otherwise the
  // "only regex-scan if nothing found yet" check below only ever looked at
  // the current tag's contribution and re-triggered on every later tag too.
  const state = { done: result.videos.length > 0 };

  $('script').each((_, el) => {
    if (state.done) return;
    const txt = $(el).html() || '';
    if (txt.includes('video_list') || txt.includes('V_720P') || txt.includes('V_1080P')) {
      try {
        extractVideosFromObj(JSON.parse(txt.replace(/^[^{[]*/, '').replace(/[^}\]]*$/, '')), result.videos, state);
      } catch (_) {}
    }
  });

  if (result.videos.length === 0) {
    $('script').each((_, el) => {
      if (result.videos.length > 0) return;
      const txt = $(el).html() || '';
      (txt.match(/https?:\\?\/\\?\/[^"' \\]*?\.mp4[^"' \\]*/g) || []).forEach(raw => {
        const u = raw.replace(/\\u002F/g, '/').replace(/\\\//g, '/');
        if (!u.includes('thumbnail') && !result.videos.find(v => v.url === u)) {
          const lbl = detectQualityFromUrl(u);
          result.videos.push({ label: lbl, tag: lbl, url: u, type: 'video' });
        }
      });
    });
  }

  result.videos = deduplicateAndSort(result.videos);
  return result;
}

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : m;
    }
    return NAMED_ENTITIES[e.toLowerCase()] ?? m;
  });
}

// ── Widget API (last fallback) ─────────────────────────────────────────────
// As of Dec 2026 Pinterest answers logged-out server requests with 403 on
// the resource API, and the pin page HTML no longer carries og:image or any
// pin data (it is loaded client-side), so both methods above come back empty
// for every pin. The public embed endpoint behind Pinterest's own pin widget
// still returns the pin's title and resized images (236x/564x) with no
// cookies or tokens; findOriginalImage() turns those into the /originals/
// file. Video pins: it is not yet confirmed whether this endpoint includes
// video URLs, so any video_list found is used, and a pin flagged as video
// without one returns nothing rather than offering its cover image as the
// "download".
async function fetchViaWidget(pinId) {
  const resp = await withRetry(() =>
    axios.get('https://widgets.pinterest.com/v3/pidgets/pins/info/', {
      params : { pin_ids: pinId },
      timeout: 8000,
      headers: { 'User-Agent': randomUA(), 'Accept': 'application/json' },
    })
  );

  const pin = resp.data?.data?.[0];
  const result = { videos: [], title: '', thumbnail: '', isVideo: false, duration: 0 };
  if (!pin || String(pin.id) !== String(pinId)) return result;

  extractVideosFromObj(pin, result.videos);
  result.videos  = deduplicateAndSort(result.videos);
  // is_video is false even for real video pins here; a video URL is the proof.
  result.isVideo = !!pin.is_video || result.videos.length > 0;
  // This endpoint HTML-escapes text ("&#128058;" for an emoji). The client
  // shows the title with textContent, so decoding it here is safe.
  result.title   = decodeEntities(pin.title || pin.description || '').trim();
  result.duration = Object.values(pin.videos?.video_list || {})
    .map(v => Number(v?.duration) || 0).find(d => d > 0) || 0;

  const imgs = pin.images || {};
  const best = Object.values(imgs)
    .filter(i => i?.url)
    .sort((a, b) => (b.width || 0) - (a.width || 0))[0];
  result.thumbnail = best?.url || '';
  return result;
}

// ── oEmbed (image-only last resort) ────────────────────────────────────────
// Pinterest's public oEmbed endpoint answers logged-out requests with the
// pin's title and a 236x thumbnail (no video, nothing that tells a video pin
// from an image pin). A bad or deleted pin gets HTTP 400.
async function fetchViaOEmbed(pinId) {
  const resp = await withRetry(() =>
    axios.get('https://www.pinterest.com/oembed.json', {
      params : { url: `https://www.pinterest.com/pin/${pinId}/` },
      timeout: 8000,
      headers: { 'User-Agent': randomUA(), 'Accept': 'application/json' },
    })
  );
  const d = resp.data || {};
  const thumb = typeof d.thumbnail_url === 'string' && PINIMG_RE.test(d.thumbnail_url) ? d.thumbnail_url : '';
  return { title: decodeEntities(d.title || '').trim(), thumbnail: thumb };
}

// ── Image / GIF pins ───────────────────────────────────────────────────────
function extFromUrl(url, fallback) {
  const m = String(url).split('?')[0].match(/\.([a-z0-9]{2,4})$/i);
  return m ? m[1].toLowerCase() : fallback;
}

function buildImageQualities(images) {
  const out  = [];
  const orig = images?.orig;
  if (!orig?.url) return out;
  const ext  = extFromUrl(orig.url, 'jpg');
  const gif  = ext === 'gif';
  const dims = orig.width && orig.height ? `${orig.width}x${orig.height}` : '';
  out.push({ label: gif ? 'GIF' : 'Original', tag: dims, url: orig.url, type: gif ? 'gif' : 'image', ext });
  const mid = images['736x'];
  if (!gif && mid?.url && mid.url !== orig.url)
    out.push({ label: 'Medium', tag: '736px', url: mid.url, type: 'image', ext: extFromUrl(mid.url, 'jpg') });
  return out;
}

// ── Image pins without API data ────────────────────────────────────────────
// Pinterest's CDN keeps each image at several widths in sibling folders:
//   https://i.pinimg.com/236x/ab/cd/ef/<hash>.jpg   (grid)
//   https://i.pinimg.com/736x/ab/cd/ef/<hash>.jpg   (opened pin)
//   https://i.pinimg.com/originals/ab/cd/ef/<hash>.<ext>   (the upload)
// The page's og:image is one of the resized copies, and the original's
// extension can differ (png, webp, gif), so probe the likely ones in
// parallel with HEAD requests and use the first that exists, in order.
const PINIMG_RE = /^https:\/\/i\.pinimg\.com\/[^/]+\/((?:[0-9a-f]{2}\/){3}[0-9a-f]+)\.(jpe?g|png|webp|gif)(?:\?.*)?$/i;

// Resolve with the index of the first promise (in array order) that yields
// true, as soon as every earlier one has settled false; -1 if none. The usual
// case (original has the same extension as og:image) returns after one HEAD,
// without waiting for the slower misses on the other extensions.
function firstTrueInOrder(promises) {
  return new Promise((resolve) => {
    const res = new Array(promises.length);
    const check = () => {
      for (let i = 0; i < res.length; i++) {
        if (res[i] === undefined) return;
        if (res[i]) return resolve(i);
      }
      resolve(-1);
    };
    promises.forEach((p, i) => p.then((v) => { res[i] = !!v; check(); }, () => { res[i] = false; check(); }));
  });
}

async function findOriginalImage(url) {
  const fallback = { mediaType: 'image', qualities: [{ label: 'Image', tag: '', url, type: 'image', ext: extFromUrl(url, 'jpg') }] };
  const m = url.match(PINIMG_RE);
  if (!m) return fallback;
  const [, key, ext0] = m;
  const exts = [...new Set([ext0.toLowerCase(), 'jpg', 'png', 'webp', 'gif'])];
  const headers = { 'User-Agent': randomUA(), 'Referer': 'https://www.pinterest.com/' };
  const exists = (u) => axios.head(u, { timeout: 4000, headers, validateStatus: () => true })
    .then(r => r.status === 200).catch(() => false);

  const mediumUrl = `https://i.pinimg.com/736x/${key}.jpg`;
  const [i, hasMedium] = await Promise.all([
    firstTrueInOrder(exts.map(e => exists(`https://i.pinimg.com/originals/${key}.${e}`))),
    exists(mediumUrl),
  ]);
  if (i < 0) return fallback;

  const ext = exts[i];
  const origUrl = `https://i.pinimg.com/originals/${key}.${ext}`;
  if (ext === 'gif') {
    return { mediaType: 'gif', qualities: [{ label: 'GIF', tag: 'Animated', url: origUrl, type: 'gif', ext: 'gif' }] };
  }
  const qualities = [{ label: 'Original', tag: 'Full size', url: origUrl, type: 'image', ext: ext === 'jpeg' ? 'jpg' : ext }];
  if (hasMedium && mediumUrl !== origUrl) qualities.push({ label: 'Medium', tag: '736px', url: mediumUrl, type: 'image', ext: 'jpg' });
  return { mediaType: 'image', qualities };
}

// Ask the CDN how big each file is so the buttons can show it. Best effort:
// a slow or failing HEAD just leaves that button without a size.
//
// Time-boxed: the response waits at most SIZE_WAIT_MS for the HEADs. Any
// that answer later still write their size onto the same quality objects,
// which are the ones held in videoCache, so the next visitor for that pin
// sees every size. Before this, a slow CDN edge could hold the whole
// response for up to 3s just to print "4.2 MB" on a button.
const SIZE_WAIT_MS = 1200;

async function addFileSizes(qualities) {
  const headers = { 'User-Agent': randomUA(), 'Referer': 'https://www.pinterest.com/' };
  const all = Promise.all(qualities.map(async (q) => {
    const { target } = parseDownloadTarget(q.url);
    if (!target) { q.size = 0; return; }
    try {
      const r = await axios.head(target.href, { timeout: 3000, maxRedirects: 2, headers });
      q.size = Number(r.headers['content-length']) || 0;
    } catch (_) { q.size = 0; }
  }));
  let timer;
  await Promise.race([all, new Promise(r => { timer = setTimeout(r, SIZE_WAIT_MS); })]);
  clearTimeout(timer);
}

// ── Main orchestrator ──────────────────────────────────────────────────────
async function getPinInfo(rawUrl) {
  // Check Pinterest cool-down
  if (!pinterestOk()) {
    throw new PinError('COOLDOWN', 'Pinterest is limiting our requests right now. Please try again in a few minutes.', 503);
  }

  const t0 = Date.now(), tm = {};
  const { pinId, cleanUrl } = await resolveUrl(rawUrl);
  tm.resolve = Date.now() - t0;

  // ── Cache hit? Return instantly, no Pinterest API call ────────────────
  const cached = cacheGet(pinId);
  if (cached) {
    console.log(`[Cache HIT] pin/${pinId}`);
    return cached;
  }
  let title = 'Pinterest Video', thumbnail = '', qualities = [], duration = 0, mediaType = 'video';
  let maybeVideo = false;   // only oEmbed answered: can't tell video from image

  try {
    const ta = Date.now();
    const pinData = await fetchViaAPI(pinId);
    tm.api = Date.now() - ta;
    for (const [key, meta] of Object.entries(QUALITY_MAP)) {
      const v = pinData?.videos?.video_list?.[key];
      if (v?.url) qualities.push({ label: meta.label, tag: meta.tag, url: v.url, type: 'video', order: meta.order });
    }
    title     = pinData.title || pinData.description || title;
    thumbnail = pinData.images?.orig?.url || pinData.images?.['736x']?.url || '';
    const vl  = pinData.videos?.video_list || {};
    duration  = vl.V_720P?.duration || vl.V_480P?.duration || vl.V_1080P?.duration || 0;
    if (!qualities.length) {
      qualities = buildImageQualities(pinData.images);
      if (qualities.length) mediaType = qualities[0].type;
    }
  } catch (e) {
    const status = e.response?.status;
    if (status === 404 || status === 410)
      throw new PinError('PIN_NOT_FOUND', 'This pin was deleted or does not exist.', 404);

    // NOT recordPinterestFailure() here — withRetry() already records it,
    // exactly once, but only for real 429/403 responses. This catch also
    // fires for things that have nothing to do with Pinterest blocking us
    // (a deleted/private pin, a malformed API response, a timeout on our
    // side) — those used to count toward the SAME cooldown counter, so a
    // batch of users pasting normal dead links could falsely trip a
    // site-wide "Pinterest rate-limited us" error for everyone.
    if (e.code !== 'API_SKIPPED') console.warn('[API fail]', e.message);
    tm.apiFail = Date.now() - t0 - tm.resolve;
    const th = Date.now();
    // Fill in the result from a pin page (www or a regional mirror).
    const usePage = async (pageUrl) => {
      const scraped = await fetchViaHTML(pageUrl);
      qualities = scraped.videos;
      title     = scraped.title     || title;
      thumbnail = scraped.thumbnail || thumbnail;
      if (scraped.videos.length > 0) recordPinterestSuccess();
      else if (thumbnail) {
        // og:image is one of Pinterest's resized copies (236x/736x), not the
        // upload. Find the real file under /originals/ before calling it that.
        const img = await findOriginalImage(thumbnail);
        qualities = img.qualities;
        mediaType = img.mediaType;
        // An image pin is just as much proof Pinterest is answering us as a
        // video pin is; without this a run of image lookups never reset the
        // 429/403 failure counter.
        recordPinterestSuccess();
      }
    };
    // Errored, as opposed to answering without media: only then is another
    // copy of the same page worth asking (below).
    let pageErrored = false;
    try {
      await usePage(cleanUrl);
    } catch (e2) {
      pageErrored = true;
      console.error('[HTML fail]', e2.message);
    }
    tm.html = Date.now() - th;

    // HTML came back empty: try the public widget endpoint. Only now, not in
    // parallel with the scrape: since mid-Dec 2026 the scrape finds the media
    // for most pins, and asking the widget on every lookup anyway used up its
    // rate limit (HTTP 429) for the lookups that really needed it.
    let widgetAnswered = false;
    if (!qualities.length) {
      const tw = Date.now();
      try {
        const w = await fetchViaWidget(pinId);
        widgetAnswered = true;
        title = w.title || title;
        if (w.videos.length) {
          qualities = w.videos;
          mediaType = 'video';
          thumbnail = w.thumbnail || thumbnail;
          duration  = w.duration || duration;
          recordPinterestSuccess();
        } else if (w.thumbnail && !w.isVideo) {
          thumbnail = w.thumbnail;
          const img = await findOriginalImage(w.thumbnail);
          qualities = img.qualities;
          mediaType = img.mediaType;
          if (!w.title) title = mediaType === 'gif' ? 'Pinterest GIF' : 'Pinterest Image';
          recordPinterestSuccess();
        } else if (w.isVideo) {
          console.warn(`[Widget] pin/${pinId} is a video but no video URL was returned`);
        }
      } catch (e3) {
        console.error('[Widget fail]', e3.message);
      }
      tm.widget = Date.now() - tw;
    }

    // The www page errored (429, timeout) and the widget had nothing: ask a
    // regional copy of the same page. in.pinterest.com serves the full pin
    // page, video URLs included, on its own hostname (no redirect to www).
    if (!qualities.length && pageErrored) {
      const tr = Date.now();
      try {
        await usePage(`https://in.pinterest.com/pin/${pinId}/`);
        if (qualities.length) console.log(`[Mirror] pin/${pinId} served from in.pinterest.com`);
      } catch (e5) {
        console.error('[Mirror fail]', e5.message);
      }
      tm.mirror = Date.now() - tr;
    }

    // Last resort, only when the widget could not answer at all (429,
    // timeout): oEmbed is a separate endpoint with its own limit. It gives
    // a 236x thumbnail of the pin, which findOriginalImage() turns into the
    // original. It says nothing about video, so the result is marked
    // maybeVideo: the page tells the visitor a video pin needs a retry, and
    // it is not cached, so that retry asks Pinterest again. If the widget
    // did answer, it already decided whether this pin is a video.
    if (!qualities.length && !widgetAnswered) {
      const to = Date.now();
      try {
        const o = await fetchViaOEmbed(pinId);
        if (o.thumbnail) {
          thumbnail = o.thumbnail;
          title     = o.title || title;
          const img = await findOriginalImage(o.thumbnail);
          qualities = img.qualities;
          mediaType = img.mediaType;
          maybeVideo = mediaType === 'image';
          if (!o.title) title = mediaType === 'gif' ? 'Pinterest GIF' : 'Pinterest Image';
          console.log(`[oEmbed] pin/${pinId} served from oEmbed`);
          recordPinterestSuccess();
        }
      } catch (e4) {
        console.error('[oEmbed fail]', e4.message);
      }
      tm.oembed = Date.now() - to;
    }
  }

  if (mediaType === 'video') qualities = deduplicateAndSort(qualities);
  qualities = qualities.map(q => ({ ...q, ext: q.ext || 'mp4' }));

  const result = {
    pinId,
    mediaType,
    title    : (title || 'Pinterest Video').substring(0, 100),
    thumbnail,
    duration : formatDuration(normalizeDuration(duration)),
    qualities,
    ...(maybeVideo && { maybeVideo: true }),
  };

  // ── Cache result for 30 min ───────────────────────────────────────────
  if (qualities.length > 0) {
    const tsz = Date.now();
    await addFileSizes(qualities);
    tm.sizes = Date.now() - tsz;
    // An upload no wider than 736 px has no separate medium copy: the 736x
    // URL serves the same bytes as /originals/. Don't offer two buttons for
    // one file. Only when both sizes are known (the size lookup is time-boxed).
    const orig = result.qualities.find(q => q.label === 'Original');
    const mid  = result.qualities.find(q => q.label === 'Medium');
    if (orig && mid && orig.size > 0 && orig.size === mid.size) {
      result.qualities = result.qualities.filter(q => q !== mid);
    }
    // A maybe-video answer isn't cached: the visitor's retry must reach
    // Pinterest again to get the video, not this still image for 30 min.
    if (!result.maybeVideo) {
      cacheSet(pinId, result);
      console.log(`[Cache SET] pin/${pinId} — ${qualities.length} qualities`);
    }
  }

  tm.total = Date.now() - t0;
  console.log(`[Timing] pin/${pinId} ${Object.entries(tm).map(([k, v]) => `${k}=${v}ms`).join(' ')}`);
  return result;
}

// ══════════════════════════════════════════════════════════════════
//  ROUTES
// ══════════════════════════════════════════════════════════════════

// ── Fetch video info ───────────────────────────────────────────────────────
app.post('/api/fetch', fetchLimiter, async (req, res) => {
  const { url } = req.body;
  if (!url || typeof url !== 'string' || url.length > 500)
    return res.status(400).json({ code: 'INVALID_URL', error: 'Please enter a valid Pinterest URL' });
  // Case-insensitive substring check — the old version used a plain
  // case-sensitive .includes(), which rejected otherwise-valid links pasted
  // or typed in mixed case (e.g. "Pinterest.com/..."), even though the
  // client-side check (PIN_RE, /i flag) already let them through. This is a
  // cheap pre-filter only; resolveUrl() does the real host-allowlist check
  // before any outbound request is made.
  if (!/pinterest|pin\.it/i.test(url))
    return res.status(400).json({ code: 'INVALID_URL', error: 'Please enter a valid Pinterest URL' });

  // Track stats
  const ip     = req.ip;
  const ipData = stats.ipDownloads.get(ip) || { count: 0, date: new Date().toDateString() };
  if (ipData.date !== new Date().toDateString()) { ipData.count = 0; ipData.date = new Date().toDateString(); }
  ipData.count++;
  stats.ipDownloads.set(ip, ipData);
  stats.totalDownloads++;
  stats.todayDownloads++;

  // Traffic source of the visitor's session (sent by home.js), and timing.
  const source = validSource(req.body.src);
  const t0     = Date.now();

  try {
    const data = await getPinInfo(url);
    if (!data.qualities.length) {
      logActivity({ event: 'fetch', ip, source, ms: Date.now() - t0, pinId: data.pinId || null, success: false, code: 'NO_MEDIA', error: 'no video found', qualities: 0 });
      trafficConversion('lookup', source, false);
      return res.status(404).json({ code: 'NO_MEDIA', error: 'This pin has no downloadable video or image. It may be private, or a text-only pin.' });
    }
    logActivity({ event: 'fetch', ip, source, ms: Date.now() - t0, pinId: data.pinId, title: data.title, mediaType: data.mediaType, success: true, qualities: data.qualities.length });
    trafficConversion('lookup', source, true);
    res.json({ success: true, data });
  } catch (err) {
    console.error('[Fetch error]', err.message);
    const code = err instanceof PinError ? err.code
      : (err.response?.status === 429 || err.response?.status === 403) ? 'PINTEREST_BLOCKED'
      : (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT') ? 'TIMEOUT' : 'FETCH_FAILED';
    logActivity({ event: 'fetch', ip, source, ms: Date.now() - t0, pinId: null, success: false, code, error: err.message });
    trafficConversion('lookup', source, false);
    if (err instanceof PinError)
      return res.status(err.status).json({ code: err.code, error: err.message });
    const upstream = err.response?.status;
    if (upstream === 429 || upstream === 403)
      return res.status(502).json({ code: 'PINTEREST_BLOCKED', error: 'Pinterest refused the request. The pin may be private, or Pinterest is limiting us. Try again in a few minutes.' });
    if (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT')
      return res.status(504).json({ code: 'TIMEOUT', error: 'Pinterest took too long to respond. Please try again.' });
    res.status(500).json({ code: 'FETCH_FAILED', error: 'Could not fetch this pin. Please try again.' });
  }
});

// ── Download ──────────────────────────────────────────────────────────────
// Default: 302 straight to the Pinterest CDN, so the video bytes never touch
// this VPS. The browser follows the redirect (or the front-end reads it with
// fetch() to draw a real progress bar and name the file itself).
//
// ?proxy=1: stream the file through this server instead. Only used as a
// fallback when the CDN refuses the cross-origin read, because a plain
// redirect drops Content-Disposition — the header cannot survive a hop to a
// different origin, so the browser would open the video instead of saving it.
const ALLOWED_DOWNLOAD_HOSTS = /(^|\.)(pinimg\.com|pinterest\.com)$/i;

function parseDownloadTarget(raw) {
  let target;
  try {
    target = new URL(raw);
  } catch (_) {
    return { error: 'Malformed download URL' };
  }
  // Host must be checked on the parsed hostname. A substring test would let
  // https://evil.example/?x=pinimg.com through and turn this into an open
  // redirect / SSRF hop.
  if (target.protocol !== 'https:' && target.protocol !== 'http:')
    return { error: 'Invalid download source' };
  if (!ALLOWED_DOWNLOAD_HOSTS.test(target.hostname))
    return { error: 'Invalid download source' };
  return { target };
}

function safeFilename(filename) {
  const fn = String(filename || 'klickpint.mp4')
    .replace(/[^a-z0-9_.\-]/gi, '_')
    .replace(/^\.+/, '')
    .slice(0, 120);
  return fn || 'klickpint.mp4';
}

// Streaming through this server costs real bandwidth, so ?proxy=1 gets its own
// per-IP cap. Plain redirects (no proxy) hand off to the CDN and stay uncapped.
const proxyLimiter = rateLimit({
  windowMs : 60 * 60 * 1000,
  max      : 40,
  standardHeaders: true,
  legacyHeaders  : false,
  handler  : (req, res) => res.status(429).json({
    code : 'RATE_LIMIT',
    error: 'Download limit reached. Please try again later.',
  }),
});

app.get('/api/download', (req, res, next) => req.query.proxy === '1' ? proxyLimiter(req, res, next) : next(), async (req, res) => {
  const { url, filename, proxy, pinId, label } = req.query;
  if (!url || typeof url !== 'string')
    return res.status(400).json({ error: 'URL required' });

  const { target, error } = parseDownloadTarget(url);
  if (error) return res.status(403).json({ error });

  const fn = safeFilename(filename);
  res.setHeader('Content-Disposition', `attachment; filename="${fn}"`);

  // One click can reach this route up to three times (direct, then proxy,
  // then the browser's own download): home.js numbers them with ?a=1/2/3.
  // Only the first counts as a download; the rest are logged as retries.
  const attempt = ['1', '2', '3'].includes(req.query.a) ? Number(req.query.a) : null;
  const source  = validSource(req.query.src);
  logActivity({
    event : 'download',
    ip    : req.ip,
    source,
    attempt,
    pinId : typeof pinId === 'string' ? pinId.slice(0, 40) : null,
    label : typeof label === 'string' ? label.slice(0, 20) : null,
    proxy : proxy === '1',
    success: true,
  });
  if (attempt === null || attempt === 1) trafficConversion('download', source);

  if (proxy !== '1') {
    return res.redirect(302, target.href);  // zero VPS bandwidth
  }

  try {
    const upstream = await axios.get(target.href, {
      responseType : 'stream',
      timeout      : 20000,
      maxRedirects : 3,
      headers      : { 'User-Agent': randomUA(), 'Referer': 'https://www.pinterest.com/' },
    });

    res.setHeader('Content-Type', upstream.headers['content-type'] || 'application/octet-stream');
    if (upstream.headers['content-length'])
      res.setHeader('Content-Length', upstream.headers['content-length']);

    upstream.data.on('error', () => res.destroy());
    req.on('close', () => upstream.data.destroy());
    upstream.data.pipe(res);
  } catch (err) {
    console.error('[Proxy download failed]', err.message);
    if (!res.headersSent) res.status(502).json({ error: 'Could not fetch the video file.' });
    else res.destroy();
  }
});

// ── Health + Stats ─────────────────────────────────────────────────────────
// Public, so it reveals only what an uptime monitor needs. Memory, pid and
// cache size live in the admin summary behind the login.
app.get('/api/health', (_, res) => res.json({
  status     : 'OK',
  pinterestOk: pinterestOk(),
  // false once the scheduled check finds neither the pin page nor the widget
  // API delivering pin data (see DOWNLOAD HEALTH CHECK below); widgetOk is the
  // widget alone. An uptime monitor can alert on downloadsOk.
  downloadsOk: downloadHealth.ok,
  widgetOk   : downloadHealth.widgetOk,
}));

app.get('/api/stats', (req, res) => {
  // Only allow local/internal access
  const ip = req.ip;
  if (ip !== '127.0.0.1' && ip !== '::1' && ip !== '::ffff:127.0.0.1')
    return res.status(403).json({ error: 'Forbidden' });
  res.json({
    totalDownloads : stats.totalDownloads,
    todayDownloads : stats.todayDownloads,
    activeIPs      : stats.ipDownloads.size,
    bannedIPs      : [...abuseTracker.values()].filter(d => d.bannedUntil > Date.now()).length,
    pinterestHealth: {
      ok          : pinterestOk(),
      failures    : pinterestHealth.failures,
      cooldownLeft: Math.max(0, Math.round((pinterestHealth.cooldownUntil - Date.now()) / 1000)),
    },
  });
});

// ── Admin ─────────────────────────────────────────────────────────────────
const adminLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max     : 10,                 // 10 attempts / 15 min / IP — brute-force guard
  standardHeaders: true,
  legacyHeaders  : false,
  message : { error: 'Too many login attempts. Try again later.' },
});

app.post('/api/admin/login', adminLoginLimiter, (req, res) => {
  if (!ADMIN_KEY) return res.status(503).json({ error: 'Admin panel is not configured.' });
  const { password } = req.body || {};
  const supplied = Buffer.from(String(password || ''));
  const expected = Buffer.from(ADMIN_PASSWORD);
  // Pad to equal length before comparing so timingSafeEqual never throws on
  // a length mismatch — and so the comparison time doesn't leak the real
  // password's length to an attacker via response timing.
  const len = Math.max(supplied.length, expected.length, 1);
  const a = Buffer.alloc(len); supplied.copy(a);
  const b = Buffer.alloc(len); expected.copy(b);
  const ok = crypto.timingSafeEqual(a, b) && supplied.length === expected.length;

  if (!ok) {
    console.warn(`[ADMIN] failed login from ${req.ip}`);
    return res.status(401).json({ error: 'Wrong password.' });
  }

  res.cookie('kp_admin', signAdminToken(), {
    httpOnly: true,
    secure  : req.secure || req.headers['x-forwarded-proto'] === 'https',
    sameSite: 'strict',
    maxAge  : ADMIN_SESSION_MS,
    path    : '/api/admin',
  });
  res.json({ success: true });
});

app.post('/api/admin/logout', (req, res) => {
  res.clearCookie('kp_admin', { path: '/api/admin' });
  res.json({ success: true });
});

app.get('/api/admin/session', (req, res) => {
  res.json({ authenticated: !!ADMIN_KEY && verifyAdminToken(readCookie(req, 'kp_admin')) });
});

app.get('/api/admin/summary', requireAdmin, (req, res) => {
  const all = readActivityLog();
  // "Today" in STATS_TZ, the same day boundary the Traffic section uses.
  const todayStr = dayKey();
  const isToday = (e) => dayKey(new Date(e.ts).getTime()) === todayStr;
  // A retry (proxy or browser fallback after a failed direct try) is the
  // same click, so it doesn't count as another download.
  const downloads = all.filter(e => e.event === 'download' && (e.attempt == null || e.attempt === 1));
  const fetches   = all.filter(e => e.event === 'fetch');
  const todayIPs  = new Set(all.filter(isToday).map(e => e.ip).filter(Boolean));

  res.json({
    totalDownloads : downloads.length,
    todayDownloads : downloads.filter(isToday).length,
    totalFetches   : fetches.length,
    todayFetches   : fetches.filter(isToday).length,
    activeIPs      : todayIPs.size,
    // Rate-limit/abuse state (like the fetch limiter) lives in per-worker
    // memory, same known cluster-mode limitation as pinterestHealth below —
    // this count reflects whichever worker answers the request, not a
    // combined total across both.
    bannedIPs      : [...abuseTracker.values()].filter(d => d.bannedUntil > Date.now()).length,
    cache          : { size: videoCache.size, maxSize: CACHE_MAX },
    memory         : `${Math.round(process.memoryUsage().rss / 1024 / 1024)}MB`,
    uptime         : Math.round(process.uptime()),
    pinterestHealth: {
      ok          : pinterestOk(),
      failures    : pinterestHealth.failures,
      cooldownLeft: Math.max(0, Math.round((pinterestHealth.cooldownUntil - Date.now()) / 1000)),
    },
    downloadHealth : downloadHealthView(),
  });
});

app.get('/api/admin/activity', requireAdmin, (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
  const { ip, event, success, q } = req.query;

  let rows = readActivityLog();
  if (ip)      rows = rows.filter(r => r.ip === ip);
  if (event)   rows = rows.filter(r => r.event === event);
  if (success === 'true')  rows = rows.filter(r => r.success === true);
  if (success === 'false') rows = rows.filter(r => r.success === false);
  if (q) {
    const needle = String(q).toLowerCase();
    rows = rows.filter(r =>
      (r.pinId && r.pinId.toLowerCase().includes(needle)) ||
      (r.title && r.title.toLowerCase().includes(needle)) ||
      (r.ip && r.ip.includes(needle))
    );
  }

  const slice = rows.slice(-limit).reverse(); // newest first
  res.json({ total: rows.length, entries: slice });
});

// ── Admin analytics: traffic sources + download insights for a date range ──
// Traffic numbers come from the daily buckets (kept TRAFFIC_KEEP_DAYS);
// lookup/download detail comes from the activity log (kept 30 days).
const OLD_ERROR_CODES = [
  [/no video found/i, 'NO_MEDIA'], [/deleted|does not exist/i, 'PIN_NOT_FOUND'],
  [/valid Pinterest URL|doesn't lead to a pin/i, 'INVALID_URL'], [/limiting our requests/i, 'COOLDOWN'],
  [/status code (403|429)/i, 'PINTEREST_BLOCKED'], [/timeout|ETIMEDOUT|ECONNABORTED/i, 'TIMEOUT'],
];
function errorCodeOf(e) {
  if (e.code) return e.code;
  for (const [re, code] of OLD_ERROR_CODES) if (re.test(e.error || '')) return code;
  return 'OTHER';
}

app.get('/api/admin/analytics', requireAdmin, (req, res) => {
  const days = [1, 7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 7;
  const now = Date.now();
  const keys = [];
  for (let i = days - 1; i >= 0; i--) keys.push(dayKey(now - i * 24 * 60 * 60 * 1000));
  const keySet = new Set(keys);

  // Merge the day buckets in range.
  const sum = { views: 0, visitors: 0, sessions: 0 };
  const maps = {};
  const MAP_FIELDS = ['sources', 'sourceLabels', 'referrers', 'landing', 'pages', 'utm', 'countries', 'devices',
    'browsers', 'os', 'langs', 'hours', 'lookups', 'lookupsOk', 'downloads'];
  for (const f of MAP_FIELDS) maps[f] = {};
  const series = [];
  for (const k of keys) {
    const d = traffic.days[k];
    const total = (o) => Object.values(o || {}).reduce((a, b) => a + b, 0);
    series.push({
      day: k,
      views: d ? d.views : 0, visitors: d ? d.visitors : 0, sessions: d ? d.sessions : 0,
      lookups: d ? total(d.lookups) : 0, downloads: d ? total(d.downloads) : 0,
    });
    if (!d) continue;
    sum.views += d.views; sum.visitors += d.visitors; sum.sessions += d.sessions;
    for (const f of MAP_FIELDS) for (const [key, n] of Object.entries(d[f] || {})) inc(maps[f], key, n);
  }
  const top = (o, n = 10) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n);

  const sources = SOURCES.map((cat) => ({
    cat,
    sessions : maps.sources[cat] || 0,
    lookups  : maps.lookups[cat] || 0,
    lookupsOk: maps.lookupsOk[cat] || 0,
    downloads: maps.downloads[cat] || 0,
  })).filter(s => s.sessions || s.lookups || s.downloads)
    .sort((a, b) => b.sessions - a.sessions || b.lookups - a.lookups);

  const sourceLabels = top(maps.sourceLabels, 20).map(([k, n]) => {
    const i = k.indexOf('|');
    return i < 0 ? { cat: 'other', label: k, sessions: n } : { cat: k.slice(0, i), label: k.slice(i + 1), sessions: n };
  });

  // Download insights from the activity log.
  const rows = readActivityLog().filter(e => keySet.has(dayKey(new Date(e.ts).getTime())));
  const fetches   = rows.filter(e => e.event === 'fetch');
  const fetchOk   = fetches.filter(e => e.success);
  const dls       = rows.filter(e => e.event === 'download' && (e.attempt == null || e.attempt === 1));
  const timed     = fetches.filter(e => typeof e.ms === 'number');
  const mediaTypes = {}, errors = {}, qualities = {}, pins = {}, lookupHours = {};
  for (const e of fetchOk) inc(mediaTypes, e.mediaType || 'video');
  for (const e of fetches.filter(e => !e.success)) inc(errors, errorCodeOf(e));
  for (const e of fetches) inc(lookupHours, String(hourOf(new Date(e.ts).getTime())));
  for (const e of dls) inc(qualities, e.label || 'Unknown');
  for (const e of fetchOk) {
    const p = pins[e.pinId] || (pins[e.pinId] = { pinId: e.pinId, title: e.title || '', mediaType: e.mediaType || 'video', lookups: 0, downloads: 0 });
    p.lookups++;
  }
  for (const e of dls) if (e.pinId && pins[e.pinId]) pins[e.pinId].downloads++;
  const retries = rows.filter(e => e.event === 'download' && e.attempt > 1).length;

  res.json({
    days, tz: STATS_TZ, from: keys[0], to: keys[keys.length - 1], keepDays: TRAFFIC_KEEP_DAYS,
    traffic: {
      ...sum,
      pagesPerSession: sum.sessions ? +(sum.views / sum.sessions).toFixed(2) : 0,
      sources, sourceLabels,
      referrers: top(maps.referrers, 15), landing: top(maps.landing, 10), pages: top(maps.pages, 10),
      utm: top(maps.utm, 15), countries: top(maps.countries, 15), devices: top(maps.devices),
      browsers: top(maps.browsers), os: top(maps.os), langs: top(maps.langs), hours: maps.hours,
      series,
    },
    downloads: {
      lookups      : fetches.length,
      lookupsOk    : fetchOk.length,
      successRate  : fetches.length ? +(100 * fetchOk.length / fetches.length).toFixed(1) : null,
      avgLookupMs  : timed.length ? Math.round(timed.reduce((a, e) => a + e.ms, 0) / timed.length) : null,
      downloads    : dls.length,
      proxyRetries : retries,
      uniqueIPs    : new Set(fetches.map(e => e.ip).filter(Boolean)).size,
      mediaTypes   : top(mediaTypes), errors: top(errors), qualities: top(qualities),
      lookupHours,
      topPins      : Object.values(pins).sort((a, b) => b.downloads - a.downloads || b.lookups - a.lookups).slice(0, 10),
      coverageDays : Math.min(days, 30),
    },
    recentVisits: recentVisits.slice().reverse().slice(0, 30),
  });
});

// ══════════════════════════════════════════════════════════════════
//  CONTACT FORM
//  Every message is appended to data/contact.jsonl (so nothing is lost if
//  email is not set up or fails) and, when SMTP_USER/SMTP_PASS are set,
//  emailed to CONTACT_TO with Reply-To set to the visitor.
//
//  Cloudflare Email Routing only RECEIVES mail for support@klickpint.online,
//  it cannot send. Sending goes through an SMTP account, normally the Gmail
//  that the routing forwards to, using a Gmail app password.
// ══════════════════════════════════════════════════════════════════
const CONTACT_LOG_PATH = path.join(DATA_DIR, 'contact.jsonl');
const CONTACT_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;   // privacy policy: 12 months
const CONTACT_TOPICS = {
  help     : 'Help with a download',
  copyright: 'Copyright / DMCA notice',
  privacy  : 'Privacy request',
  business : 'Business, ads or partnership',
  other    : 'Something else',
};
const SMTP_USER  = process.env.SMTP_USER || '';
// Default to the SMTP mailbox itself: Gmail hides mail that it sent to an
// address which forwards straight back to the same Gmail account.
const CONTACT_TO = process.env.CONTACT_TO || SMTP_USER;

let mailer = null;
if (SMTP_USER && process.env.SMTP_PASS) {
  try {
    const port = Number(process.env.SMTP_PORT) || 465;
    mailer = require('nodemailer').createTransport({
      host  : process.env.SMTP_HOST || 'smtp.gmail.com',
      port,
      secure: port === 465,
      auth  : { user: SMTP_USER, pass: process.env.SMTP_PASS },
    });
  } catch (e) {
    console.error('[Contact] nodemailer unavailable:', e.message);
  }
} else {
  console.warn('[Contact] SMTP_USER/SMTP_PASS not set: contact messages are saved and shown in the admin panel, but not emailed.');
}

const contactLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max     : 5,
  standardHeaders: true,
  legacyHeaders  : false,
  handler : (req, res) => res.status(429).json({
    code : 'RATE_LIMIT',
    error: 'Too many messages from this connection. Please try again in an hour, or email support@klickpint.online.',
  }),
});

// Single-line fields: no newlines (header injection) and no control characters.
const oneLine = (v, max) => String(v == null ? '' : v)
  .replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[a-z]{2,}$/i;

function readContactLog() {
  let raw = '';
  try { raw = fs.readFileSync(CONTACT_LOG_PATH, 'utf8'); } catch (_) { return []; }
  const cutoff = Date.now() - CONTACT_RETENTION_MS;
  const rows = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try { const r = JSON.parse(line); if (Date.parse(r.ts) >= cutoff) rows.push(r); } catch (_) {}
  }
  return rows;
}
function writeContactLog(rows) {
  const tmp = CONTACT_LOG_PATH + '.tmp';
  fs.writeFileSync(tmp, rows.map(r => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
  fs.renameSync(tmp, CONTACT_LOG_PATH);
}
// Actually delete messages past the retention window (the privacy policy
// promises 12 months), at startup and then once a day.
function purgeOldContacts() {
  try {
    if (!fs.existsSync(CONTACT_LOG_PATH)) return;
    const lines = fs.readFileSync(CONTACT_LOG_PATH, 'utf8').split('\n').filter(Boolean).length;
    const keep = readContactLog();
    if (keep.length < lines) writeContactLog(keep);
  } catch (e) { console.error('[Contact] purge failed:', e.message); }
}
purgeOldContacts();
setInterval(purgeOldContacts, 24 * 60 * 60 * 1000).unref();

app.post('/api/contact', contactLimiter, async (req, res) => {
  const b = req.body || {};

  // Bots fill the hidden "website" field and submit instantly. Answer as if
  // it worked so they don't learn to adapt, but store and send nothing.
  const elapsed = Date.now() - Number(b.t || 0);
  if (b.website || !(elapsed > 3000 && elapsed < 24 * 60 * 60 * 1000)) {
    return res.json({ success: true });
  }

  const name    = oneLine(b.name, 80);
  const email   = oneLine(b.email, 160);
  const topic   = Object.prototype.hasOwnProperty.call(CONTACT_TOPICS, b.topic) ? b.topic : 'other';
  const pin     = oneLine(b.pin, 300);
  const message = String(b.message == null ? '' : b.message)
    .replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, 3000);

  if (!EMAIL_RE.test(email))
    return res.status(400).json({ code: 'BAD_EMAIL', error: 'Please enter a valid email address so we can reply.' });
  if (message.length < 10)
    return res.status(400).json({ code: 'SHORT_MESSAGE', error: 'Please write a little more so we can help (at least 10 characters).' });

  const entry = {
    id: crypto.randomUUID(), ts: new Date().toISOString(),
    name, email, topic, pin, message, ip: req.ip, emailed: false,
  };

  if (mailer && CONTACT_TO) {
    try {
      await mailer.sendMail({
        from   : `"KlickPint contact form" <${SMTP_USER}>`,
        to     : CONTACT_TO,
        replyTo: name ? { name, address: email } : email,
        subject: `[KlickPint] ${CONTACT_TOPICS[topic]}${name ? ' from ' + name : ''}`,
        text   : [
          `Topic: ${CONTACT_TOPICS[topic]}`,
          `Name:  ${name || '(not given)'}`,
          `Email: ${email}`,
          pin ? `Pin:   ${pin}` : null,
          `Sent:  ${entry.ts}  (IP ${entry.ip})`,
          '',
          message,
          '',
          '-- ',
          'Reply to this email to answer the visitor directly.',
        ].filter(l => l !== null).join('\n'),
      });
      entry.emailed = true;
    } catch (e) {
      console.error('[Contact] email failed:', e.message);
    }
  }

  try {
    await fs.promises.appendFile(CONTACT_LOG_PATH, JSON.stringify(entry) + '\n');
  } catch (e) {
    console.error('[Contact] save failed:', e.message);
    if (!entry.emailed)
      return res.status(500).json({ code: 'SAVE_FAILED', error: 'Your message could not be sent. Please email support@klickpint.online instead.' });
  }
  res.json({ success: true });
});

app.get('/api/admin/messages', requireAdmin, (req, res) => {
  const rows = readContactLog();
  res.json({ total: rows.length, emailConfigured: !!(mailer && CONTACT_TO), messages: rows.slice(-200).reverse() });
});

app.delete('/api/admin/messages/:id', requireAdmin, (req, res) => {
  const rows = readContactLog();
  const keep = rows.filter(r => r.id !== req.params.id);
  if (keep.length === rows.length) return res.status(404).json({ error: 'Message not found.' });
  try { writeContactLog(keep); } catch (e) { return res.status(500).json({ error: 'Could not delete: ' + e.message }); }
  res.json({ success: true });
});

// Browsers ask for /favicon.ico unprompted; point them at the SVG instead of
// letting the request fall through and download a full 404 HTML page.
app.get('/favicon.ico', (_, res) => res.redirect(301, '/favicon.svg'));

// ── 404 ───────────────────────────────────────────────────────────────────
// This is a static site, not an SPA. Serving index.html with a 200 for every
// unknown path creates soft 404s: Google indexes /whatever-random-path as a
// duplicate of the homepage. Answer with a real 404 instead.
app.use((req, res) => {
  if (req.path.startsWith('/api/'))
    return res.status(404).json({ error: 'Not found' });
  res.status(404).sendFile(path.join(__dirname, 'public', '404.html'));
});

// ── Error handler ─────────────────────────────────────────────────────────
// Catches body-parser failures (malformed JSON, >10kb body) as well as any
// synchronous throw in a route. Body-parser errors carry a real 4xx status
// (400/413) — reporting all of them as a blanket 500 mislabels a client
// mistake as a server failure.
app.use((err, _req, res, _next) => {
  console.error('[Unhandled]', err.message);
  if (res.headersSent) return;
  const status = (err.status || err.statusCode) >= 400 && (err.status || err.statusCode) < 500
    ? (err.status || err.statusCode)
    : 500;
  res.status(status).json({
    error: status < 500 ? (err.message || 'Bad request') : 'Something went wrong. Please try again.',
  });
});

// ══════════════════════════════════════════════════════════════════
//  DOWNLOAD HEALTH CHECK
//  Since Dec 2026 the internal API answers 403 to logged-out requests, so
//  every lookup depends on the pin page HTML and, when that comes back
//  empty, the widget endpoint (see getPinInfo). If Pinterest closes both,
//  every lookup fails and nothing else would tell us. So probe both on a
//  timer with a few known public pins:
//    - the admin panel shows downloads as OK while either source works,
//      with each source's state on hover,
//    - /api/health carries downloadsOk (and widgetOk, the widget alone)
//      for an external uptime monitor,
//    - an email goes to CONTACT_TO when downloads break and again when they
//      recover (only if SMTP is configured).
//  A source passes a kind (image/video) if ANY of its pins passes, so one
//  pin being deleted doesn't raise a false alarm. Alerts need
//  HEALTH_FAILS_TO_ALERT failed checks in a row, so one blip doesn't either.
// ══════════════════════════════════════════════════════════════════
const pinList = (v, d) => (v || d).split(',').map(s => s.trim()).filter(s => /^\d{6,25}$/.test(s));
const HEALTH_PROBES = {
  image: pinList(process.env.HEALTH_IMAGE_PINS, '877146464949469731,802696333628620257,704039354295868213'),
  video: pinList(process.env.HEALTH_VIDEO_PINS, '603271312643562096'),
};
const HEALTH_CHECK_MS       = Math.max(1, Number(process.env.HEALTH_CHECK_MIN) || 20) * 60 * 1000;
const HEALTH_FAILS_TO_ALERT = 2;

const downloadHealth = {
  ok          : true,    // assume fine until a check says otherwise
  widgetOk    : true,    // the widget source on its own
  checkedAt   : 0,
  lastOkAt    : 0,
  downSince   : 0,
  fails       : 0,       // consecutive failed checks
  alerted     : false,   // a "down" email/alert is outstanding
  detail      : {},      // per kind: { ok, html, widget, error, rateLimited }
};

const HEALTH_SOURCES = {
  html  : (pinId) => fetchViaHTML(`https://www.pinterest.com/pin/${pinId}/`),
  widget: fetchViaWidget,
};

// One source, one kind. rateLimited: every pin failed with HTTP 429, so
// Pinterest is throttling us rather than refusing or changing the source.
async function probeSource(source, kind) {
  let lastErr = 'no pin configured';
  let all429  = HEALTH_PROBES[kind].length > 0;
  for (const pinId of HEALTH_PROBES[kind]) {
    try {
      const r = await HEALTH_SOURCES[source](pinId);
      if (kind === 'video' ? r.videos.length > 0 : !!r.thumbnail) return { ok: true, pin: pinId };
      lastErr = `pin ${pinId}: no ${kind} in response`;
      all429  = false;
    } catch (e) {
      lastErr = `pin ${pinId}: ${e.response?.status ? 'HTTP ' + e.response.status : e.message}`;
      if (e.response?.status !== 429) all429 = false;
    }
  }
  return { ok: false, error: lastErr, rateLimited: all429 };
}

// A kind works if either source delivers it.
async function probeKind(kind) {
  const [html, widget] = await Promise.all([probeSource('html', kind), probeSource('widget', kind)]);
  const ok = html.ok || widget.ok;
  return {
    ok, html, widget,
    error      : ok ? undefined : `page: ${html.error}; widget: ${widget.error}`,
    rateLimited: !ok && html.rateLimited && widget.rateLimited,
  };
}

async function sendOpsMail(subject, lines) {
  if (!mailer || !CONTACT_TO) {
    console.warn(`[Health] email not configured, alert not sent: ${subject}`);
    return false;
  }
  try {
    await mailer.sendMail({
      from   : `"KlickPint monitor" <${SMTP_USER}>`,
      to     : CONTACT_TO,
      subject: `[KlickPint] ${subject}`,
      text   : lines.join('\n'),
    });
    return true;
  } catch (e) {
    console.error('[Health] alert email failed:', e.message);
    return false;
  }
}

const srcState = (r) => r.ok ? 'OK' : r.error;

async function checkDownloadHealth() {
  const [image, video] = await Promise.all([probeKind('image'), probeKind('video')]);
  const now = Date.now();
  const ok  = image.ok && video.ok;
  const wasOk = downloadHealth.ok;
  const widgetOk = image.widget.ok && video.widget.ok;
  if (widgetOk !== downloadHealth.widgetOk)
    console.log(`[Health] widget source ${widgetOk ? 'working again' : 'failing'}`);
  Object.assign(downloadHealth, { ok, widgetOk, checkedAt: now, detail: { image, video } });

  if (ok) {
    downloadHealth.lastOkAt = now;
    downloadHealth.fails    = 0;
    if (!wasOk) console.log('[Health] downloads are working again');
    if (downloadHealth.alerted) {
      downloadHealth.alerted = false;
      const mins = Math.round((now - downloadHealth.downSince) / 60000);
      await sendOpsMail('Pinterest downloads working again', [
        `Pin data is coming through again (broken for about ${mins} min).`,
        `Checked at ${new Date(now).toISOString()}.`,
      ]);
    }
    downloadHealth.downSince = 0;
    return;
  }

  downloadHealth.fails++;
  if (!downloadHealth.downSince) downloadHealth.downSince = now;
  const why = [image, video].filter(r => !r.ok).map(r => r.error).join(' | ');
  console.warn(`[Health] download check failed (${downloadHealth.fails} in a row): ${why}`);

  if (downloadHealth.fails >= HEALTH_FAILS_TO_ALERT && !downloadHealth.alerted) {
    downloadHealth.alerted = true;
    await sendOpsMail('Pinterest downloads may be broken', [
      'The health check could not get pin data from either the pin page or',
      `the widget API, ${downloadHealth.fails} times in a row. Downloads on`,
      'klickpint.online are probably failing.',
      '',
      `Image: page ${srcState(image.html)}; widget ${srcState(image.widget)}`,
      `Video: page ${srcState(video.html)}; widget ${srcState(video.widget)}`,
      `Failing since: ${new Date(downloadHealth.downSince).toISOString()}`,
      `Last success: ${downloadHealth.lastOkAt ? new Date(downloadHealth.lastOkAt).toISOString() : 'none since restart'}`,
      '',
      'You will get another email when it recovers.',
    ]);
  }
}

function runHealthCheck() {
  checkDownloadHealth().catch(e => console.error('[Health] check crashed:', e.message));
}
setTimeout(runHealthCheck, 60 * 1000).unref();          // first check 1 min after start
setInterval(runHealthCheck, HEALTH_CHECK_MS).unref();

function downloadHealthView() {
  const failed = Object.values(downloadHealth.detail).filter(d => d && !d.ok);
  return {
    ok       : downloadHealth.ok,
    widgetOk : downloadHealth.widgetOk,
    // The panel shows a warning, not DOWN, until this many checks in a row
    // have failed: the same bar the alert email uses.
    failsToAlert: HEALTH_FAILS_TO_ALERT,
    rateLimited : failed.length > 0 && failed.every(d => d.rateLimited),
    checked  : downloadHealth.checkedAt > 0,
    checkedAt: downloadHealth.checkedAt || null,
    lastOkAt : downloadHealth.lastOkAt || null,
    downSince: downloadHealth.downSince || null,
    fails    : downloadHealth.fails,
    detail   : downloadHealth.detail,
    emailConfigured: !!(mailer && CONTACT_TO),
  };
}

// ── Start ──────────────────────────────────────────────────────────────────
// Bind to loopback only: nginx is the sole public entry point, so port 3020
// must not answer on the server's public address even if the firewall slips.
// Set HOST=0.0.0.0 to override (e.g. inside a container).
const HOST   = process.env.HOST || '127.0.0.1';
const server = app.listen(PORT, HOST, () => {
  console.log(`
╔════════════════════════════════════════╗
║   🚀 KlickPint running on ${HOST}:${PORT}   ║
║   Anti-ban: UA rotation ON             ║
║   Abuse protection: ON                 ║
║   Retry logic: ON (2 attempts)         ║
╚════════════════════════════════════════╝
`);
  // ecosystem.config.js sets wait_ready:true. Without this signal PM2 waits
  // out listen_timeout on every worker and can flag the app as errored.
  if (process.send) process.send('ready');
});

// Graceful shutdown so in-flight downloads finish on reload/restart.
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(`[${sig}] shutting down…`);
    saveTraffic(true);   // keep today's visit counts across restarts
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 4500).unref();
  });
}
