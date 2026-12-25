// Stress estimate. Full description, formulas and sources: docs/STRESS.md
//
// The Fitbit Air only gives Google HRV while you sleep, so daytime stress cannot be read from HRV
// the way Garmin/Firstbeat do it. Instead we use the "additional" (non-metabolic) heart-rate idea:
// when your heart beats faster than usual while you are NOT moving, the extra beats are not explained
// by physical work, and in daily-life studies they track emotional/mental strain (Myrtek 2004;
// Verkuil et al. 2016; Brown et al. 2020). The threshold is personal: it is learned from your own
// still minutes over the previous 14 days, not from a population table.
//
//   per minute:  e = HR − resting HR                    (only still, awake minutes)
//                z = (e5 − ref.median) / ref.spread      (e5 = 5-minute rolling mean of e)
//                stress = clamp(25 + 25·z, 0, 100)
//   levels:      0–25 rest · 26–50 low · 51–75 medium · 76–100 high   (same bands Garmin uses)
//
//   daily score (0–100, higher = more stressed) = weighted mean of the parts that exist:
//                daytime 40 % · night body signals (HRV, resting HR vs your baseline) 30 % ·
//                sleep 15 % · your check-in answers 15 %
import { getDb, getDailyRange, kvGet, kvSet } from './db.js';
import { addDays, dayStart, localMinuteOfDay, today } from './time.js';
import { userTz } from './sync.js';
import { baseline, mergedMinutes, sleepNight, checkinsBetween, userSettings } from './metrics.js';

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const round = (x, d = 0) => (x == null || Number.isNaN(x) ? null : Math.round(x * 10 ** d) / 10 ** d);
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
const median = (a) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y), i = s.length >> 1;
  return s.length % 2 ? s[i] : (s[i - 1] + s[i]) / 2;
};

export const LEVELS = [
  { key: 'rest', label: 'Rest', max: 25 },
  { key: 'low', label: 'Low', max: 50 },
  { key: 'medium', label: 'Medium', max: 75 },
  { key: 'high', label: 'High', max: 100 },
];
export const levelOf = (v) => (v == null ? null : LEVELS.find((l) => v <= l.max) || LEVELS[3]);

// Until we have 3 days of your own data: sitting still is typically ~5–10 bpm above the
// (lying, overnight) resting HR Google reports, with a few bpm of natural spread.
const DEFAULT_REF = { median: 8, spread: 6, days: 0 };
const MIN_SPREAD = 3; // bpm: keeps one noisy day from making every small change look like stress

export const STRESS_SOURCES = {
  myrtek2004: { short: 'Myrtek 2004, Heart and Emotion (Hogrefe)', text: 'Ambulatory studies: heart-rate increases not explained by physical activity ("additional heart rate") reflect emotional strain in everyday life.' },
  verkuil2016: { short: 'Verkuil et al. 2016, Ann Behav Med 50:704–714', text: 'Non-metabolic HRV/heart-rate changes, after removing the effect of movement, mark psychological stress in daily life.' },
  brown2020: { short: 'Brown et al. 2020, Front Neurosci', text: 'Detecting stress from each person\'s own whole-day data matched self-reported worry/stress better than using a lab calibration.' },
  kim2018: { short: 'Kim et al. 2018, Psychiatry Investig 15(3)', text: 'Review of 37 studies: stress lowers HRV; HRV is a usable objective marker of psychological stress.' },
  firstbeat: { short: 'Firstbeat/Garmin stress scale', text: '0–25 rest, 26–50 low, 51–75 medium, 76–100 high: the same bands are used here so the numbers feel familiar.' },
  lehrer2014: { short: 'Lehrer & Gevirtz 2014, Front Psychol; Zaccaro et al. 2018, Front Hum Neurosci', text: 'Slow breathing at about 6 breaths per minute raises HRV and reduces subjective stress and anxiety.' },
};

/** Minute masks for a date: which minutes are moving, exercising or asleep (those get no stress value). */
function masks(date, tz) {
  const db = getDb();
  const start = dayStart(date, tz), end = dayStart(addDays(date, 1), tz);
  const moving = new Set();
  // HR lags movement: after a minute with steps, skip the next few minutes too
  // (longer after brisk walking, which lifts HR for several minutes).
  for (const s of db.prepare('SELECT ts, steps FROM steps_minute WHERE ts >= ? AND ts < ? ORDER BY ts').all(start - 15 * 60000, end)) {
    // a few shuffling steps barely move HR; a real walk lifts it for several minutes
    const tail = s.steps >= 60 ? 10 : s.steps >= 20 ? 4 : 1;
    for (let k = 0; k <= tail; k++) moving.add(s.ts + k * 60000);
  }
  const ranges = [];
  for (const x of db.prepare('SELECT start_ts, end_ts FROM exercise WHERE end_ts > ? AND start_ts < ?').all(start, end)) ranges.push([x.start_ts, x.end_ts + 15 * 60000, 'active']);
  for (const w of db.prepare('SELECT start_ts, end_ts FROM workouts WHERE (end_ts IS NULL OR end_ts > ?) AND start_ts < ?').all(start, end)) ranges.push([w.start_ts, (w.end_ts || Date.now()) + 15 * 60000, 'active']);
  for (const s of db.prepare('SELECT start_ts, end_ts FROM sleep WHERE end_ts > ? AND start_ts < ?').all(start - 86400e3, end)) ranges.push([s.start_ts, s.end_ts, 'sleep']);
  const stepsKnown = db.prepare('SELECT COUNT(*) AS n FROM steps_minute WHERE date = ?').get(date).n > 0;
  return { moving, ranges, stepsKnown };
}

function restingFor(date, daily) {
  return daily[date]?.rhr ?? baseline(daily, 'rhr', date)?.mean ?? null;
}

/**
 * Classify every heart-rate minute of a date and return the still, awake minutes with their
 * elevation over resting HR (raw and 5-minute smoothed).
 */
function minutesFor(date, tz, daily) {
  const rhr = restingFor(date, daily);
  const hr = mergedMinutes(date);
  if (!hr.length || rhr == null) return { rhr, rows: [], stepsKnown: false };
  const { moving, ranges, stepsKnown } = masks(date, tz);
  // Effort without steps (cycling, lifting, stairs carrying something) still shows as high HR.
  // Above ~40 % of heart-rate reserve we call it physical, not mental.
  const s = userSettings();
  const maxHr = s.maxHr || 208 - 0.7 * s.age;
  const physical = 0.4 * (maxHr - rhr);
  const rows = hr.map((m) => {
    const r = ranges.find(([a, b]) => m.ts >= a && m.ts < b);
    const effort = r?.[2] === 'active' || m.avg - rhr > physical;
    const state = r ? r[2] : effort || moving.has(m.ts) ? 'active' : 'still';
    return { ts: m.ts, hr: m.avg, state, effort, e: m.avg - rhr };
  });
  // HR stays up for a few minutes after hard effort: don't call that recovery "stress".
  // (Walking already has its own tail in masks().)
  let lastActive = -Infinity;
  for (const r of rows) {
    if (r.effort) lastActive = r.ts;
    else if (r.state === 'still' && r.ts - lastActive <= 5 * 60000) r.state = 'active';
  }
  // 5-minute rolling mean over consecutive still minutes (one-minute blips are mostly noise)
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].state !== 'still') continue;
    const win = [];
    for (let j = i; j >= 0 && rows[i].ts - rows[j].ts < 5 * 60000; j--) if (rows[j].state === 'still') win.push(rows[j].e);
    rows[i].e5 = mean(win);
  }
  return { rhr, rows, stepsKnown };
}

/** Per-day summary of still-minute elevation, cached for finished days (used as your personal reference). */
function dayElevation(date, tz, daily) {
  const settled = date < addDays(today(tz), -2); // Google can still change the last 2 days
  const key = `stress_ref:${date}`;
  if (settled) { const c = kvGet(key); if (c) return c; }
  const { rows } = minutesFor(date, tz, daily);
  const e = rows.filter((r) => r.state === 'still' && r.e5 != null).map((r) => r.e5);
  let out = null;
  if (e.length >= 60) {
    const med = median(e);
    out = { med, mad: median(e.map((x) => Math.abs(x - med))), n: e.length };
  }
  if (settled) kvSet(key, out || { n: 0 });
  return out;
}

/** Your personal "normal" still-minute elevation: from the 14 days before `date`. */
export function reference(date, tz = userTz(), daily = getDailyRange(addDays(date, -50), date)) {
  const days = [];
  for (let i = 1; i <= 14; i++) {
    const d = dayElevation(addDays(date, -i), tz, daily);
    if (d?.n >= 60) days.push(d);
  }
  if (days.length < 3) return { ...DEFAULT_REF, personal: false };
  return {
    median: median(days.map((d) => d.med)),
    spread: Math.max(MIN_SPREAD, 1.4826 * median(days.map((d) => d.mad))), // MAD → SD-equivalent
    days: days.length, personal: true,
  };
}

export const stressFromElevation = (e, ref) => (e == null ? null : round(clamp(25 + 25 * ((e - ref.median) / ref.spread), 0, 100)));

/** Stress for one heart-rate value right now (Live tab). Only meaningful while you are still. */
export function stressNow(bpm, date = today(userTz())) {
  const tz = userTz();
  const daily = getDailyRange(addDays(date, -50), date);
  const rhr = restingFor(date, daily);
  if (bpm == null || rhr == null) return null;
  const ref = reference(date, tz, daily);
  const v = stressFromElevation(bpm - rhr, ref);
  return { value: v, level: levelOf(v)?.key, personal: ref.personal };
}

function nightPart(date, daily) {
  const day = daily[date] || {};
  const zs = [], notes = [];
  const bH = baseline(daily, 'hrv', date), bR = baseline(daily, 'rhr', date);
  if (day.hrv != null && bH) {
    const z = clamp(-(day.hrv - bH.mean) / bH.sd, -3, 3);
    zs.push(z);
    notes.push({ key: 'hrv', z, text: `Night HRV ${round(day.hrv, 1)} ms vs your normal ${round(bH.mean, 1)} ms` });
  }
  if (day.rhr != null && bR) {
    const z = clamp((day.rhr - bR.mean) / bR.sd, -3, 3);
    zs.push(z);
    notes.push({ key: 'rhr', z, text: `Resting HR ${round(day.rhr)} bpm vs your normal ${round(bR.mean, 1)} bpm` });
  }
  if (!zs.length) return null;
  return { value: round(clamp(50 + (50 / 3) * mean(zs), 0, 100)), notes };
}

/** Full stress picture for one day. */
export function stressDay(date, { detail = true } = {}) {
  const tz = userTz();
  date ||= today(tz);
  const daily = getDailyRange(addDays(date, -50), date);
  const ref = reference(date, tz, daily);
  const { rhr, rows, stepsKnown } = minutesFor(date, tz, daily);

  const counts = { rest: 0, low: 0, medium: 0, high: 0, active: 0, sleep: 0 };
  const still = [];
  const points = [];
  let longestHigh = 0, run = 0, peak = null;
  for (const r of rows) {
    let s = null;
    if (r.state === 'still' && r.e5 != null) {
      s = stressFromElevation(r.e5, ref);
      still.push(s);
      counts[levelOf(s).key]++;
      if (!peak || s > peak.value) peak = { value: s, ts: r.ts };
    } else counts[r.state]++;
    run = s != null && s > 75 ? run + 1 : 0;
    longestHigh = Math.max(longestHigh, run);
    if (detail) points.push([localMinuteOfDay(r.ts, tz), s, r.state]);
  }

  const parts = [];
  const why = [];
  const dayAvg = still.length >= 30 ? round(mean(still)) : null;
  if (dayAvg != null) {
    parts.push({ key: 'day', label: 'Daytime heart rate', weight: 0.4, value: dayAvg });
    why.push(`Daytime: average ${dayAvg} over ${still.length} still minutes${counts.high ? `, ${counts.high} min high` : ''}`);
  }
  const night = nightPart(date, daily);
  if (night) { parts.push({ key: 'night', label: 'Night HRV & resting HR', weight: 0.3, value: night.value }); why.push(...night.notes.map((n) => n.text)); }
  const sleep = sleepNight(getDb().prepare('SELECT * FROM sleep WHERE date = ?').all(date).map((r) => ({ ...r, data: JSON.parse(r.data) })), userSettings());
  if (sleep?.score != null) { parts.push({ key: 'sleep', label: 'Sleep', weight: 0.15, value: 100 - sleep.score }); why.push(`Sleep score ${sleep.score}`); }
  const self = checkinsBetween(date).map((c) => c.stress).filter((x) => x != null);
  if (self.length) {
    const v = round((mean(self) - 1) * 25);
    parts.push({ key: 'self', label: 'Your check-ins', weight: 0.15, value: v });
    why.push(`You rated stress ${round(mean(self), 1)}/5`);
  }
  const w = parts.reduce((s, p) => s + p.weight, 0);
  const score = w ? round(parts.reduce((s, p) => s + p.weight * p.value, 0) / w) : null;

  return {
    date, score, level: levelOf(score)?.key ?? null,
    parts: parts.map((p) => ({ ...p, weight: round(p.weight / w, 2) })),
    why,
    day: { avg: dayAvg, stillMinutes: still.length, counts, longestHighMin: longestHigh, peak: peak && { ...peak, minute: localMinuteOfDay(peak.ts, tz) } },
    reference: { ...ref, median: round(ref.median, 1), spread: round(ref.spread, 1), restingHr: round(rhr, 1) },
    stepsKnown,
    points: detail ? points : undefined,
    sources: STRESS_SOURCES,
  };
}

/** Daily scores for a range (Trends). */
export function stressRange(from, to) {
  const out = {};
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const s = stressDay(d, { detail: false });
    out[d] = { score: s.score, day: s.day.avg };
  }
  return out;
}

/** RMSSD of the last minute of Bluetooth RR intervals (ms), with basic artefact filtering. */
export function liveRmssd(nowMs = Date.now()) {
  const rows = getDb().prepare('SELECT rr FROM hr_live WHERE ts >= ? AND rr IS NOT NULL ORDER BY ts').all(nowMs - 60000);
  const rr = rows.flatMap((r) => JSON.parse(r.rr)).filter((x) => x >= 300 && x <= 2000);
  const clean = rr.filter((x, i) => i === 0 || Math.abs(x - rr[i - 1]) / rr[i - 1] < 0.2); // drop ectopic/missed beats
  if (clean.length < 20) return null;
  let s = 0;
  for (let i = 1; i < clean.length; i++) s += (clean[i] - clean[i - 1]) ** 2;
  return round(Math.sqrt(s / (clean.length - 1)), 1);
}
