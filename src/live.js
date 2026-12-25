// Live body load during a workout.
import { getDb } from './db.js';
import { mergedMinutes, hrModel, hrDayStats, userSettings, baseline } from './metrics.js';
import { getDailyRange } from './db.js';
import { userTz } from './sync.js';
import { addDays, localDate, today } from './time.js';
import { plan } from './coach.js';

const r1 = (x) => (x == null || Number.isNaN(x) ? null : Math.round(x * 10) / 10);
/** TRIMP needed to reach a given strain on the 0–21 scale (inverse of strainFromTrimp). */
export const trimpFor = (strain) => (strain >= 21 ? Infinity : -110 * Math.log(1 - strain / 21));

export function storeLiveSamples(samples) {
  const tz = userTz();
  const ins = getDb().prepare('INSERT OR REPLACE INTO hr_live (ts, date, bpm, rr) VALUES (?, ?, ?, ?)');
  let n = 0;
  const now = Date.now();
  for (const s of samples.slice(0, 2000)) {
    const [ts, bpm, rr] = s;
    if (!Number.isFinite(ts) || !Number.isFinite(bpm) || bpm < 30 || bpm > 230) continue;
    if (ts > now + 60e3 || ts < now - 6 * 3600e3) continue; // only recent samples
    ins.run(Math.round(ts), localDate(ts, tz), Math.round(bpm), Array.isArray(rr) && rr.length ? JSON.stringify(rr.slice(0, 10)) : null);
    n++;
  }
  return n;
}

export function activeWorkout() {
  return getDb().prepare('SELECT * FROM workouts WHERE end_ts IS NULL ORDER BY start_ts DESC LIMIT 1').get() || null;
}

const TYPES = ['strength', 'cardio', 'hiit', 'sport', 'other'];
export function startWorkout(type) {
  const t = TYPES.includes(type) ? type : 'other';
  const cur = activeWorkout();
  if (cur) return cur;
  const now = Date.now();
  const r = getDb().prepare('INSERT INTO workouts (date, start_ts, type) VALUES (?, ?, ?)').run(today(userTz()), now, t);
  return getDb().prepare('SELECT * FROM workouts WHERE id = ?').get(r.lastInsertRowid);
}

export function stopWorkout(sensors = null) {
  const w = activeWorkout();
  if (!w) return null;
  const now = Date.now();
  const s = sessionStats(w, now);
  if (sensors) s.sensors = sensors;
  getDb().prepare('UPDATE workouts SET end_ts = ?, summary = ? WHERE id = ?').run(now, JSON.stringify(s), w.id);
  return { ...w, end_ts: now, summary: s };
}

function modelFor(date) {
  const settings = userSettings();
  const daily = getDailyRange(addDays(date, -35), date);
  return { settings, model: hrModel(settings, daily[date]?.rhr ?? baseline(daily, 'rhr', date)?.mean) };
}

function sessionStats(w, now) {
  const { settings, model } = modelFor(w.date);
  const all = mergedMinutes(w.date);
  const before = hrDayStats(all.filter((m) => m.ts < w.start_ts), model, settings.sex);
  const upto = hrDayStats(all.filter((m) => m.ts < now), model, settings.sex);
  const during = all.filter((m) => m.ts + 60000 > w.start_ts && m.ts < now); // include the minute the session started in
  const st = hrDayStats(during, model, settings.sex);
  return {
    minutes: Math.round((now - w.start_ts) / 60000), recordedMinutes: during.length,
    loadGained: r1((upto?.strain ?? 0) - (before?.strain ?? 0)),
    avgHr: st?.avg ?? null, maxHr: st?.max ?? null, zoneMinutes: st?.zoneMinutes ?? [0, 0, 0, 0, 0],
  };
}

export function liveState(nowMs = Date.now()) {
  const tz = userTz();
  const date = today(tz);
  const { settings, model } = modelFor(date);
  const db = getDb();

  // newest heart-rate reading from either source
  const ble = db.prepare('SELECT ts, bpm, rr FROM hr_live ORDER BY ts DESC LIMIT 1').get();
  const g = db.prepare('SELECT ts, avg FROM hr_minute ORDER BY ts DESC LIMIT 1').get();
  let hr = null;
  // a per-second Bluetooth reading beats Google's per-minute average whenever it is at least as recent
  if (ble && (!g || ble.ts >= g.ts)) hr = { bpm: ble.bpm, ts: ble.ts, source: 'bluetooth' };
  else if (g) hr = { bpm: Math.round(g.avg), ts: g.ts + 60000, source: 'google' };
  if (hr) {
    hr.ageSec = Math.max(0, Math.round((nowMs - hr.ts) / 1000));
    const rr = (hr.bpm - model.rest) / (model.maxHr - model.rest);
    hr.reservePct = Math.round(Math.max(0, rr) * 100);
    let zi = -1;
    for (let i = 4; i >= 0; i--) if (hr.bpm >= model.zones[i].from) { zi = i; break; }
    hr.zone = zi >= 0 ? { index: zi, ...model.zones[zi] } : { index: -1, name: 'Below zones', label: 'Resting / easy' };
  }

  const minutes = mergedMinutes(date);
  const day = hrDayStats(minutes, model, settings.sex);
  const load = day?.strain ?? 0;
  const trimp = day?.trimp ?? 0;
  const p = plan(date, nowMs);
  const target = p.strainTarget;

  // intensity over the last 5 recorded minutes → ETA to target / max
  const recent = minutes.filter((m) => m.ts >= nowMs - 6 * 60000);
  const rate = recent.length ? (hrDayStats(recent, model, settings.sex)?.trimp ?? 0) / Math.max(1, recent.length) : 0;
  const eta = (s) => (load >= s ? 0 : rate > 0.05 ? Math.round((trimpFor(s) - trimp) / rate) : null);

  const pctOfMax = target.max ? load / target.max : 0;
  const coaching =
    load > target.max ? { level: 'critical', text: 'Over today\'s max: stop hard efforts now and cool down.' }
      : pctOfMax >= 0.9 ? { level: 'serious', text: 'Close to today\'s max: ease off and start wrapping up.' }
        : load >= target.low && !target.rest ? { level: 'good', text: 'In your target zone: a good place to finish.' }
          : { level: 'info', text: target.rest ? 'Rest day: keep it easy.' : 'Building: keep going.' };

  const w = activeWorkout();
  return {
    now: nowMs, date, hr, model,
    load: { value: load, trimp, ...target, headroom: r1(Math.max(0, target.max - load)), etaTargetMin: eta(target.low), etaMaxMin: eta(target.max) },
    coaching,
    session: w ? { id: w.id, type: w.type, start: w.start_ts, ...sessionStats(w, nowMs) } : null,
    recentWorkouts: (updateRecoveries(nowMs), db.prepare('SELECT * FROM workouts WHERE end_ts IS NOT NULL ORDER BY start_ts DESC LIMIT 5').all()
      .map((x) => ({ ...x, summary: x.summary ? JSON.parse(x.summary) : null }))),
    curve: minutes.filter((m) => m.ts >= nowMs - 90 * 60000).map((m) => [m.ts, Math.round(m.avg)]),
    bleRecent: !!ble && nowMs - ble.ts < 30000,
  };
}

// ---------- heart-rate recovery (HRR) after a workout ----------
// Beats your HR drops in the first minute after you stop. Fitter hearts recover faster; ≤ 12 bpm after
// exercise was linked with higher mortality risk (Cole CR et al. 1999, N Engl J Med 341:1351). We compare
// the peak of the last 30 s before "Stop" with the average 55–65 s after it (Bluetooth), or the minute
// before vs one minute later from Google (coarser, marked approximate).
export function hrRecovery(w) {
  if (!w?.end_ts) return null;
  const db = getDb();
  const end = w.end_ts;
  const pre = db.prepare('SELECT MAX(bpm) AS v, COUNT(*) AS n FROM hr_live WHERE ts BETWEEN ? AND ?').get(end - 30000, end);
  const post = db.prepare('SELECT AVG(bpm) AS v, COUNT(*) AS n FROM hr_live WHERE ts BETWEEN ? AND ?').get(end + 55000, end + 65000);
  if (pre.n >= 3 && post.n >= 3) {
    const drop = Math.round(pre.v - post.v);
    return { drop, peak: pre.v, after: Math.round(post.v), source: 'bluetooth', ...hrrLabel(drop) };
  }
  const m0 = Math.floor(end / 60000) * 60000;
  const a = db.prepare('SELECT avg FROM hr_minute WHERE ts = ?').get(m0 - 60000) || db.prepare('SELECT avg FROM hr_minute WHERE ts = ?').get(m0);
  const b = db.prepare('SELECT avg FROM hr_minute WHERE ts = ?').get(m0 + 60000);
  if (a && b) { const drop = Math.round(a.avg - b.avg); return { drop, peak: Math.round(a.avg), after: Math.round(b.avg), source: 'google', approx: true, ...hrrLabel(drop) }; }
  return null;
}
export const hrrLabel = (d) => (d < 0 ? { level: 'low', text: 'HR still rising (did you keep moving?)' } : d <= 12 ? { level: 'low', text: 'slow recovery' } : d < 20 ? { level: 'ok', text: 'normal' } : d < 30 ? { level: 'good', text: 'good' } : { level: 'great', text: 'excellent' });

/** Fill in HRR for recently stopped workouts once the minute after "Stop" is in. */
export function updateRecoveries(nowMs = Date.now()) {
  const db = getDb();
  for (const w of db.prepare('SELECT * FROM workouts WHERE end_ts IS NOT NULL AND end_ts > ? AND end_ts < ?').all(nowMs - 6 * 3600e3, nowMs - 70000)) {
    const sum = w.summary ? JSON.parse(w.summary) : {};
    if (sum.hrr?.source === 'bluetooth') continue;
    const r = hrRecovery(w);
    if (r && (!sum.hrr || r.source === 'bluetooth')) { sum.hrr = r; db.prepare('UPDATE workouts SET summary = ? WHERE id = ?').run(JSON.stringify(sum), w.id); }
  }
}

export function cleanupLive() {
  getDb().prepare('DELETE FROM hr_live WHERE ts < ?').run(Date.now() - 3 * 86400e3);
}
