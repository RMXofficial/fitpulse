import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { config, checkConfig, googleConfigured, ROOT } from './config.js';
import { openDb, kvGet, kvSet, getDb } from './db.js';
import { checkSession, makeSession, randomToken, safeEqual } from './crypto.js';
import * as google from './google.js';
import { syncNow, syncStatus, isSyncing, resetSyncCursor, userTz, SYNC_TYPES } from './sync.js';
import { dashboard, trends, heartDay, sleepDetail, userSettings, DEFAULT_SETTINGS } from './metrics.js';
import { seedDemo } from './demo.js';
import { plan, CHECKIN_SLOTS } from './coach.js';
import { bodyAge } from './bodyage.js';
import { liveState, storeLiveSamples, startWorkout, stopWorkout, activeWorkout, cleanupLive } from './live.js';
import * as push from './push.js';
import { stressDay, stressNow, liveRmssd } from './stress.js';
import { logSet, deleteSet, exerciseSummary, strengthOverview } from './strength.js';
import { syncTodayHeartRate } from './sync.js';
import { recordSeen, bandStatus, cleanupSeen } from './findband.js';
import { today as todayIn } from './time.js';
import { isValidTz, localDate } from './time.js';

const missing = checkConfig();
if (missing.length) {
  console.error(`Missing configuration: ${missing.join(', ')}. Copy .env.example to .env and fill it in (or run "npm run demo").`);
  process.exit(1);
}

openDb(config.dbPath);
if (config.demo && seedDemo()) console.log('Demo data generated.');
push.initPush();

const PUBLIC = join(ROOT, 'public');
const secure = config.publicUrl.startsWith('https://');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
};

// ---------- helpers ----------

function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function setCookie(res, name, value, maxAgeSec) {
  const c = `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure ? '; Secure' : ''}`;
  const prev = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', prev ? [].concat(prev, c) : c);
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function redirect(res, to) {
  res.writeHead(302, { Location: to, 'Cache-Control': 'no-store' });
  res.end();
}

async function body(req, limit = 1e6) {
  const chunks = [];
  let n = 0;
  for await (const c of req) { n += c.length; if (n > limit) throw Object.assign(new Error('too large'), { status: 413 }); chunks.push(c); }
  const s = Buffer.concat(chunks).toString('utf8');
  if (!s) return {};
  try { return JSON.parse(s); } catch { throw Object.assign(new Error('bad json'), { status: 400 }); }
}

const authed = (req) => checkSession(cookies(req).fp_session);

const loginFails = new Map();
function rateLimited(ip) {
  const e = loginFails.get(ip);
  return e && e.n >= 8 && Date.now() - e.t < 15 * 60e3;
}

function clientIp(req) {
  // nginx sets X-Real-IP to the real client address (X-Forwarded-For can be spoofed by the client)
  return req.headers['x-real-ip'] || req.socket.remoteAddress;
}

function connectionInfo() {
  const t = config.demo ? null : google.loadTokens();
  return {
    demo: config.demo,
    connected: config.demo || !!t,
    scopes: t?.scope?.split(' ') || [],
    refreshExpiresAt: t?.refresh_expires_at || null,
    disconnectedReason: kvGet('google_disconnected_reason'),
    identity: kvGet('identity'),
    lastSync: kvGet('last_sync'),
    syncing: isSyncing(),
    devices: kvGet('devices') || [],
    tz: userTz(),
    syncEveryMin: config.syncEveryMin,
    redirectUri: google.redirectUri(),
    googleConfigured: config.demo || googleConfigured(),
  };
}

// ---------- routes ----------

async function handleApi(req, res, url) {
  const p = url.pathname;
  const m = req.method;

  if (p === '/api/health') return json(res, 200, { ok: true });

  if (p === '/api/login' && m === 'POST') {
    const ip = clientIp(req);
    if (rateLimited(ip)) return json(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
    const { password } = await body(req);
    if (!password || !safeEqual(password, config.appPassword)) {
      const e = loginFails.get(ip) || { n: 0, t: Date.now() };
      loginFails.set(ip, { n: e.n + 1, t: Date.now() });
      return json(res, 401, { error: 'Wrong password' });
    }
    loginFails.delete(ip);
    setCookie(res, 'fp_session', makeSession(), 90 * 86400);
    return json(res, 200, { ok: true });
  }

  if (p === '/api/status') {
    return json(res, 200, { authed: authed(req), demo: config.demo, ...(authed(req) ? connectionInfo() : {}) });
  }

  if (!authed(req)) return json(res, 401, { error: 'Not logged in' });

  if (p === '/api/logout' && m === 'POST') { setCookie(res, 'fp_session', '', 0); return json(res, 200, { ok: true }); }
  if (p === '/api/dashboard') {
    const d = dashboard(url.searchParams.get('date'));
    const c = plan(d.date);
    const st = stressDay(d.date, { detail: false });
    const next = c.timeline.filter((i) => i.kind !== 'checkin' && (i.to || i.from) >= Date.now()).slice(0, 2);
    return json(res, 200, { ...d, connection: connectionInfo(), coach: {
      headline: c.headline, sub: c.sub, dayType: c.dayType, strainTarget: c.strainTarget, checkinDue: c.checkinDue,
      next: next.length ? next : c.items.slice(0, 2),
    }, stress: { score: st.score, level: st.level, dayAvg: st.day.avg, counts: st.day.counts }, illness: c.illness,
    band: (() => { const b = bandStatus(kvGet('devices') || [], { alertHours: userSettings().findBand.alertHours }); return { missing: b.missing, lostLink: b.lostLink, silentMin: b.silentMin }; })() });
  }
  if (p === '/api/stress') {
    const date = url.searchParams.get('date');
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return json(res, 400, { error: 'bad date' });
    return json(res, 200, stressDay(date));
  }
  if (p === '/api/spo2' && m === 'POST') {
    // readings from a pulse oximeter (Bluetooth) or typed in by hand: [[ts, pct, pulse?], ...]
    const b = await body(req, 2e5);
    const source = b.source === 'oximeter' ? 'oximeter' : 'manual';
    const list = Array.isArray(b.samples) ? b.samples.slice(0, 2000) : [];
    const tz = userTz();
    const now = Date.now();
    const ins = getDb().prepare(`INSERT INTO spo2_sample (ts, date, pct, source, pr) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(ts) DO UPDATE SET pct=excluded.pct, source=excluded.source, pr=excluded.pr`);
    let n = 0;
    for (const [ts, pct, pr] of list) {
      if (!Number.isFinite(ts) || ts > now + 60e3 || ts < now - 7 * 86400e3) continue;
      if (!Number.isFinite(pct) || pct < 70 || pct > 100) continue;
      const t = Math.floor(ts / 60000) * 60000 + (source === 'manual' ? 1 : 2) * 1000; // never overwrite a band minute
      ins.run(t, localDate(t, tz), Math.round(pct * 10) / 10, source, Number.isFinite(pr) && pr > 25 && pr < 250 ? Math.round(pr) : null);
      n++;
    }
    return json(res, n ? 201 : 400, n ? { stored: n } : { error: 'SpO₂ must be between 70 and 100 %' });
  }
  if (p === '/api/band' && m === 'GET') {
    const set = userSettings();
    return json(res, 200, bandStatus(kvGet('devices') || [], { alertHours: set.findBand.alertHours }));
  }
  if (p === '/api/band/seen' && m === 'POST') {
    // [{ ts, lat, lon, acc, source, rssi }] from the phone: Bluetooth contact, link lost, finder hit, or a phone fix
    const b = await body(req, 5e4);
    const list = (Array.isArray(b.events) ? b.events : [b]).slice(0, 50);
    const n = list.filter((e) => recordSeen(e && { ts: +e.ts, lat: +e.lat, lon: +e.lon, acc: +e.acc, source: e.source, rssi: e.rssi == null ? undefined : +e.rssi })).length;
    return json(res, n ? 201 : 400, n ? { stored: n } : { error: 'bad sighting' });
  }
  if (p === '/api/strength') {
    const ex = url.searchParams.get('exercise');
    return json(res, 200, ex ? exerciseSummary(ex.slice(0, 60)) : strengthOverview());
  }
  if (p === '/api/lifts' && m === 'POST') {
    const b = await body(req);
    const exercise = typeof b.exercise === 'string' ? b.exercise.trim().slice(0, 60) : '';
    const weightKg = Number(b.weightKg), reps = Number(b.reps);
    const rir = b.rir === null || b.rir === undefined || b.rir === '' ? null : Number(b.rir);
    if (!exercise) return json(res, 400, { error: 'Pick an exercise' });
    if (!(weightKg >= 0 && weightKg <= 500)) return json(res, 400, { error: 'Weight must be 0–500 kg' });
    if (!Number.isInteger(reps) || reps < 1 || reps > 50) return json(res, 400, { error: 'Reps must be 1–50' });
    if (rir != null && (!Number.isInteger(rir) || rir < 0 || rir > 10)) return json(res, 400, { error: 'Reps in reserve must be 0–10' });
    return json(res, 201, logSet({ exercise, weightKg, reps, rir }));
  }
  const liftDel = /^\/api\/lifts\/(\d+)$/.exec(p);
  if (liftDel && m === 'DELETE') return json(res, deleteSet(Number(liftDel[1])) ? 200 : 404, { ok: true });
  if (p === '/api/plan') return json(res, 200, plan(url.searchParams.get('date')));
  if (p === '/api/bodyage') return json(res, 200, bodyAge());

  if (p === '/api/checkins') {
    if (m === 'POST') {
      const b = await body(req);
      const scale = (v) => (v === null || v === undefined || v === '' ? null : Number.isInteger(+v) && +v >= 1 && +v <= 5 ? +v : undefined);
      const vals = {};
      for (const k of ['energy', 'mood', 'stress', 'soreness', 'sleepQuality']) {
        const v = scale(b[k]);
        if (v === undefined) return json(res, 400, { error: `${k} must be 1–5` });
        vals[k] = v;
      }
      if (vals.energy == null && vals.mood == null && !b.ill) return json(res, 400, { error: 'Rate at least energy or mood' });
      const tz = userTz();
      const now = Date.now();
      const date = todayIn(tz);
      const slot = CHECKIN_SLOTS.includes(b.slot) ? b.slot : 'adhoc';
      // one entry per slot per day: a second submit replaces the first
      if (slot !== 'adhoc') getDb().prepare('DELETE FROM checkins WHERE date = ? AND slot = ?').run(date, slot);
      getDb().prepare(`INSERT INTO checkins (ts, date, slot, energy, mood, stress, soreness, sleep_quality, ill, note)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(now, date, slot, vals.energy, vals.mood, vals.stress, vals.soreness, vals.sleepQuality,
        b.ill ? 1 : 0, typeof b.note === 'string' ? b.note.slice(0, 500) : null);
      return json(res, 201, { ok: true, slot, ts: now });
    }
    const date = url.searchParams.get('date') || todayIn(userTz());
    return json(res, 200, { date, checkins: getDb().prepare('SELECT * FROM checkins WHERE date = ? ORDER BY ts').all(date) });
  }

  if (p === '/api/live') {
    const l = liveState();
    const fresh = l.hr && l.hr.ageSec < 180;
    return json(res, 200, { ...l, demo: config.demo, stress: fresh ? { ...stressNow(l.hr.bpm), rmssd: l.bleRecent ? liveRmssd() : null } : null });
  }
  if (p === '/api/live/hr' && m === 'POST') {
    const b = await body(req, 2e5);
    return json(res, 200, { stored: storeLiveSamples(Array.isArray(b.samples) ? b.samples : []) });
  }
  if (p === '/api/workout/start' && m === 'POST') { const b = await body(req); return json(res, 200, { workout: startWorkout(b.type) }); }
  if (p === '/api/workout/stop' && m === 'POST') {
    // optional phone-sensor summary from the Live view (GPS distance/climb, steps, last HRV values)
    const b = await body(req).catch(() => ({}));
    const x = b?.sensors || {};
    const n = (v, lo, hi) => (Number.isFinite(v) && v >= lo && v <= hi ? Math.round(v * 100) / 100 : null);
    const sensors = { distanceKm: n(x.distanceKm, 0, 500), climbM: n(x.climbM, 0, 10000), steps: n(x.steps, 0, 200000),
      lastAlpha1: n(x.lastAlpha1, 0, 3), lastRmssd: n(x.lastRmssd, 0, 500) };
    return json(res, 200, { workout: stopWorkout(Object.values(sensors).some((v) => v != null) ? sensors : null) });
  }

  if (p === '/api/push/key') return json(res, 200, { publicKey: push.publicKey(), subscriptions: push.subscriptionCount() });
  if (p === '/api/push/subscribe' && m === 'POST') { push.subscribe(await body(req)); return json(res, 200, { ok: true }); }
  if (p === '/api/push/unsubscribe' && m === 'POST') { const b = await body(req); push.unsubscribe(b.endpoint); return json(res, 200, { ok: true }); }
  if (p === '/api/push/test' && m === 'POST') {
    const sent = await push.sendAll({ title: 'FitPulse', body: 'Notifications work. You\'ll get check-in and bedtime reminders here.', url: '/#/plan', tag: 'test' });
    return json(res, 200, { sent });
  }
  if (p === '/api/trends') return json(res, 200, trends(Math.min(365, Math.max(7, Number(url.searchParams.get('days')) || 30))));
  if (p === '/api/heart') return json(res, 200, heartDay(url.searchParams.get('date')));
  if (p === '/api/sleep') return json(res, 200, sleepDetail(url.searchParams.get('date')));

  if (p === '/api/sync' && m === 'POST') {
    if (url.searchParams.get('full') === '1') resetSyncCursor();
    syncNow().catch((e) => console.error('sync failed', e));
    return json(res, 202, { started: true });
  }

  if (p === '/api/diagnostics') {
    return json(res, 200, {
      connection: connectionInfo(),
      types: SYNC_TYPES.map(([t]) => t),
      status: syncStatus().map((s) => ({ ...s, sample: s.sample ? JSON.parse(s.sample) : null })),
    });
  }

  if (p === '/api/settings') {
    if (m === 'PUT') {
      const b = await body(req);
      const s = { ...(kvGet('user_settings') || {}) };
      const n = (v, lo, hi) => (v === null || v === '' ? null : Number.isFinite(+v) && +v >= lo && +v <= hi ? +v : undefined);
      for (const [k, lo, hi] of [['age', 10, 100], ['weightKg', 25, 300], ['maxHr', 120, 230], ['sleepGoalH', 4, 12]]) {
        if (k in b) { const v = n(b[k], lo, hi); if (v !== undefined) s[k] = v; }
      }
      if (b.sex === 'male' || b.sex === 'female') s.sex = b.sex;
      const HM = /^([01]?\d|2[0-3]):[0-5]\d$/;
      if ('wakeTime' in b) s.wakeTime = HM.test(b.wakeTime || '') ? b.wakeTime : null;
      if (['muscle', 'endurance', 'general'].includes(b.goal)) s.goal = b.goal;
      if (Array.isArray(b.checkinTimes) && b.checkinTimes.length === 3 && b.checkinTimes.every((t) => HM.test(t))) s.checkinTimes = b.checkinTimes;
      if (typeof b.coldShowers === 'boolean') s.coldShowers = b.coldShowers;
      if (typeof b.pushEnabled === 'boolean') s.pushEnabled = b.pushEnabled;
      if (b.notify && typeof b.notify === 'object') {
        s.notify = { ...(s.notify || {}) };
        for (const k of ['checkin', 'recovery', 'training', 'caffeine', 'shower', 'winddown', 'illness', 'band']) if (typeof b.notify[k] === 'boolean') s.notify[k] = b.notify[k];
      }
      if (b.findBand && typeof b.findBand === 'object') {
        s.findBand = { ...(s.findBand || {}) };
        if (typeof b.findBand.track === 'boolean') s.findBand.track = b.findBand.track;
        const h = n(b.findBand.alertHours, 1, 24); if (h != null) s.findBand.alertHours = h;
      }
      kvSet('user_settings', s);
      if (b.tz && isValidTz(b.tz)) kvSet('tz', b.tz);
    }
    return json(res, 200, { settings: userSettings(), saved: kvGet('user_settings') || {}, defaults: DEFAULT_SETTINGS, tz: userTz() });
  }

  if (p === '/api/disconnect' && m === 'POST') {
    await google.disconnect();
    return json(res, 200, { ok: true });
  }

  return json(res, 404, { error: 'Not found' });
}

async function handleGoogleAuth(req, res, url) {
  if (config.demo) return redirect(res, '/#/settings');
  if (!googleConfigured()) return redirect(res, '/#/settings?error=google_not_configured');
  if (!authed(req)) return redirect(res, '/');
  if (url.pathname === '/auth/google') {
    const state = randomToken();
    setCookie(res, 'fp_oauth_state', state, 600);
    return redirect(res, google.authUrl(state));
  }
  // callback
  const state = cookies(req).fp_oauth_state;
  setCookie(res, 'fp_oauth_state', '', 0);
  const err = url.searchParams.get('error');
  if (err) return redirect(res, `/#/settings?error=${encodeURIComponent(err)}`);
  if (!state || !safeEqual(state, url.searchParams.get('state') || '')) return redirect(res, '/#/settings?error=state_mismatch');
  try {
    await google.exchangeCode(url.searchParams.get('code'));
    kvSet('google_disconnected_reason', null);
    try {
      kvSet('identity', await google.api('/users/me/identity'));
    } catch (e) {
      if (e.reason === 'ACCOUNT_NOT_LINKED') {
        await google.disconnect();
        return redirect(res, '/#/settings?error=account_not_linked');
      }
      console.warn('identity check failed:', e.message);
    }
    syncNow().catch((e) => console.error('initial sync failed', e));
    return redirect(res, '/#/settings?connected=1');
  } catch (e) {
    console.error('OAuth callback failed:', e.message);
    return redirect(res, `/#/settings?error=${encodeURIComponent(e.message.slice(0, 200))}`);
  }
}

// Google Health webhooks: a notification means new data → sync soon (debounced).
let webhookTimer = null;
async function handleWebhook(req, res) {
  if (!config.webhookSecret) return json(res, 404, { error: 'Not found' });
  const ok = safeEqual(req.headers.authorization || '', config.webhookSecret);
  const b = await body(req, 5e6).catch(() => ({}));
  if (!ok) return json(res, 401, { error: 'unauthorized' });
  if (b?.type === 'verification') return json(res, 200, { ok: true });
  res.writeHead(204).end();
  clearTimeout(webhookTimer);
  webhookTimer = setTimeout(() => syncNow().catch(() => {}), 30_000);
}

async function serveStatic(req, res, url) {
  let path = decodeURIComponent(url.pathname);
  if (path === '/') path = '/index.html';
  const file = normalize(join(PUBLIC, path));
  if (!file.startsWith(PUBLIC)) return json(res, 403, { error: 'forbidden' });
  try {
    const s = await stat(file);
    if (!s.isFile()) throw new Error();
    const ext = extname(file);
    // Code and markup revalidate every time (ETag → 304), so a deploy shows up on the next load.
    const noCache = ['.html', '.webmanifest', '.js', '.css'].includes(ext);
    const etag = `"${s.size.toString(36)}-${Math.floor(s.mtimeMs).toString(36)}"`;
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': noCache ? 'no-cache' : 'public, max-age=86400',
      ETag: etag,
    };
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
    res.writeHead(200, headers);
    res.end(await readFile(file));
  } catch {
    // SPA fallback
    res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
    res.end(await readFile(join(PUBLIC, 'index.html')));
  }
}

const server = createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (url.pathname.startsWith('/auth/google')) return await handleGoogleAuth(req, res, url);
    if (url.pathname === '/webhook/google' && req.method === 'POST') return await handleWebhook(req, res);
    return await serveStatic(req, res, url);
  } catch (e) {
    console.error(req.method, url.pathname, e);
    if (!res.headersSent) json(res, e.status || 500, { error: e.status ? e.message : 'Server error' });
  }
});

server.listen(config.port, config.host, () => {
  console.log(`FitPulse on http://${config.host}:${config.port}${config.demo ? '  (DEMO mode, password: ' + config.appPassword + ')' : ''}`);
  if (!config.demo) console.log(`OAuth redirect URI: ${google.redirectUri()}`);
  if (!config.demo && !googleConfigured()) console.warn('GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET not set yet: the app runs, but can\'t connect to Google.');
});

// Reminders every minute; near-live heart rate every 3 min during a workout; cleanup hourly
setInterval(() => push.tick().catch((e) => console.error('push tick', e.message)), 60_000);
setInterval(() => { if (activeWorkout()) syncTodayHeartRate(); }, 3 * 60_000);
setInterval(() => { cleanupLive(); cleanupSeen(); }, 3600_000);

// Background sync loop
if (!config.demo) {
  setTimeout(() => syncNow().catch((e) => console.error('sync', e.message)), 5_000);
  setInterval(() => syncNow().catch((e) => console.error('sync', e.message)), config.syncEveryMin * 60_000);
}

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.close(); process.exit(0); });
