// Everything we calculate on top of the raw Fitbit data.
// Values Fitbit measures are passed through unchanged; anything computed here is an ESTIMATE
// (strain, sleep score, recovery, zones from formulas) and is labelled as such in the UI.
import { getDb, getDailyRange, kvGet } from './db.js';
import { addDays, localMinuteOfDay, today } from './time.js';
import { userTz } from './sync.js';
import { stressRange } from './stress.js';

export const DEFAULT_SETTINGS = {
  age: null, sex: 'male', weightKg: 75, maxHr: null, sleepGoalH: 8,
  // v2 coach
  wakeTime: null, goal: 'general', checkinTimes: ['09:00', '14:00', '20:00'], coldShowers: true,
  notify: { checkin: true, recovery: true, training: true, caffeine: false, shower: true, winddown: true, illness: true, band: true },
  findBand: { track: true, alertHours: 3 },
};

export function userSettings() {
  const saved = kvGet('user_settings') || {};
  const s = { ...DEFAULT_SETTINGS, ...saved, notify: { ...DEFAULT_SETTINGS.notify, ...(saved.notify || {}) }, findBand: { ...DEFAULT_SETTINGS.findBand, ...(saved.findBand || {}) } };
  s.age = s.age || kvGet('profile_age') || 30;
  return s;
}

const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const sd = (a) => {
  if (a.length < 2) return null;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
};
const median = (a) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y), i = s.length >> 1;
  return s.length % 2 ? s[i] : (s[i - 1] + s[i]) / 2;
};
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const round = (x, d = 0) => (x == null || Number.isNaN(x) ? null : Math.round(x * 10 ** d) / 10 ** d);

/** Personal baseline of a daily metric over the `days` days before `date` (date itself excluded). */
export function baseline(daily, key, date, days = 30) {
  const vals = [];
  for (let i = 1; i <= days; i++) {
    const v = daily[addDays(date, -i)]?.[key];
    if (v != null) vals.push(v);
  }
  if (vals.length < 4) return null;
  return { mean: mean(vals), sd: Math.max(sd(vals) || 0, 1e-6), n: vals.length };
}

// ---------- heart rate ----------

export function hrModel(settings, restingHr) {
  const maxHr = settings.maxHr || Math.round(208 - 0.7 * settings.age); // Tanaka et al. 2001
  const rest = restingHr || 60;
  // Karvonen (heart-rate-reserve) zones
  const at = (p) => Math.round(rest + p * (maxHr - rest));
  return {
    maxHr, rest,
    zones: [
      { name: 'Zone 1', label: 'Very light', from: at(0.5), to: at(0.6) },
      { name: 'Zone 2', label: 'Light', from: at(0.6), to: at(0.7) },
      { name: 'Zone 3', label: 'Moderate', from: at(0.7), to: at(0.8) },
      { name: 'Zone 4', label: 'Hard', from: at(0.8), to: at(0.9) },
      { name: 'Zone 5', label: 'Maximum', from: at(0.9), to: maxHr },
    ],
  };
}

/** Banister TRIMP for one minute at heart-rate-reserve fraction r. */
function trimpMinute(r, sex) {
  return sex === 'female' ? r * 0.86 * Math.exp(1.67 * r) : r * 0.64 * Math.exp(1.92 * r);
}

/** Strain on a 0–21 scale from TRIMP (saturating, so going from 18 to 19 is much harder than 8 to 9). */
export const strainFromTrimp = (t) => round(21 * (1 - Math.exp(-t / 110)), 1);

export function hrDayStats(minutes, model, sex) {
  // minutes: [{ ts, avg, min, max }]
  if (!minutes.length) return null;
  const zoneMin = [0, 0, 0, 0, 0];
  let trimp = 0, sum = 0, lo = Infinity, hi = -Infinity;
  for (const m of minutes) {
    sum += m.avg;
    lo = Math.min(lo, m.min ?? m.avg);
    hi = Math.max(hi, m.max ?? m.avg);
    const r = (m.avg - model.rest) / (model.maxHr - model.rest);
    if (r >= 0.3) trimp += trimpMinute(Math.min(r, 1), sex); // ignore resting / pottering minutes
    for (let z = 4; z >= 0; z--) if (m.avg >= model.zones[z].from) { zoneMin[z]++; break; }
  }
  return {
    avg: round(sum / minutes.length), min: round(lo), max: round(hi),
    minutesRecorded: minutes.length,
    zoneMinutes: zoneMin, trimp: round(trimp, 1), strain: strainFromTrimp(trimp),
  };
}

/**
 * Heart-rate minutes for a civil date range: Google's per-minute rollup, plus minutes that only
 * exist in the live Bluetooth stream (hr_live). Google wins where both exist.
 */
export function mergedMinutes(from, to = from) {
  const db = getDb();
  const rows = db.prepare('SELECT ts, date, avg, min, max FROM hr_minute WHERE date >= ? AND date <= ? ORDER BY ts').all(from, to);
  const have = new Set(rows.map((r) => r.ts));
  const live = db.prepare(`SELECT (ts / 60000) * 60000 AS m, date, AVG(bpm) AS avg, MIN(bpm) AS min, MAX(bpm) AS max
    FROM hr_live WHERE date >= ? AND date <= ? GROUP BY m ORDER BY m`).all(from, to);
  let added = false;
  for (const l of live) if (!have.has(l.m)) { rows.push({ ts: l.m, date: l.date, avg: l.avg, min: l.min, max: l.max, live: true }); added = true; }
  if (added) rows.sort((a, b) => a.ts - b.ts);
  return rows;
}

function hrMinutes(date) {
  return mergedMinutes(date);
}

function strainByDate(from, to, settings, daily) {
  const rows = mergedMinutes(from, to);
  const byDate = {};
  for (const r of rows) (byDate[r.date] ||= []).push(r);
  const out = {};
  for (const [date, mins] of Object.entries(byDate)) {
    const rhr = daily[date]?.rhr || baseline(daily, 'rhr', date)?.mean;
    out[date] = hrDayStats(mins, hrModel(settings, rhr), settings.sex);
  }
  return out;
}

// ---------- sleep ----------

function sleepsFor(date) {
  return getDb().prepare('SELECT * FROM sleep WHERE date = ? ORDER BY start_ts').all(date)
    .map((r) => ({ ...r, data: JSON.parse(r.data) }));
}

export function sleepNight(sessions, settings) {
  if (!sessions.length) return null;
  const main = sessions.filter((s) => s.main).sort((a, b) => (b.end_ts - b.start_ts) - (a.end_ts - a.start_ts))[0]
    || [...sessions].sort((a, b) => (b.end_ts - b.start_ts) - (a.end_ts - a.start_ts))[0];
  const d = main.data;
  const st = d.stageMinutes || {};
  const staged = (st.deep || 0) + (st.light || 0) + (st.rem || 0);
  const asleep = d.minutesAsleep ?? (staged || (st.asleep || 0) + (st.restless || 0));
  const inBed = d.minutesInSleepPeriod ?? (main.end_ts - main.start_ts) / 60000;
  const efficiency = inBed ? asleep / inBed : null;
  const goal = settings.sleepGoalH * 60;

  // Sleep score (estimate, 0–100): duration 50 + deep/REM share 25 + efficiency 25
  const durationPts = 50 * clamp(asleep / goal, 0, 1);
  const restorative = staged ? ((st.deep || 0) + (st.rem || 0)) / staged : null;
  const qualityPts = restorative == null ? 18 : 25 * clamp(restorative / 0.4, 0, 1);
  const effPts = efficiency == null ? 18 : 25 * clamp((efficiency - 0.75) / 0.2, 0, 1);
  const naps = sessions.filter((s) => s !== main).reduce((m, s) => m + (s.data.minutesAsleep ?? (s.end_ts - s.start_ts) / 60000), 0);

  return {
    start: main.start_ts, end: main.end_ts, type: d.type,
    asleepMin: round(asleep), inBedMin: round(inBed), awakeMin: round(d.minutesAwake ?? inBed - asleep),
    efficiency: round(efficiency * 100), stageMinutes: Object.fromEntries(Object.entries(st).map(([k, v]) => [k, round(v)])),
    restorativePct: restorative == null ? null : round(restorative * 100),
    awakenings: d.awakenings, napMin: round(naps),
    score: round(durationPts + qualityPts + effPts),
    stages: d.stages,
  };
}

// ---------- recovery ----------

/**
 * Subjective wellness from the morning check-in (Hooper-index idea): mean of energy, mood,
 * inverted stress/soreness and sleep quality on 1–5, mapped to [-1, 1].
 */
export function wellnessFrom(checkin) {
  if (!checkin) return null;
  const v = [checkin.energy, checkin.mood, checkin.stress != null ? 6 - checkin.stress : null,
    checkin.soreness != null ? 6 - checkin.soreness : null, checkin.sleep_quality].filter((x) => x != null);
  return { score: v.length ? (mean(v) - 3) / 2 : null, ill: !!checkin.ill };
}

export function recoveryFor(date, daily, sleepScore, wellness = null) {
  const day = daily[date] || {};
  const parts = [];
  const notes = [];
  const flags = [];
  const bH = baseline(daily, 'hrv', date), bR = baseline(daily, 'rhr', date);
  if (day.hrv != null && bH) {
    const z = (day.hrv - bH.mean) / bH.sd;
    parts.push([0.45, clamp(z, -3, 3)]);
    notes.push({ key: 'hrv', text: `HRV ${pct(day.hrv, bH.mean)} vs your 30-day baseline`, z });
  }
  if (day.rhr != null && bR) {
    const z = -(day.rhr - bR.mean) / bR.sd;
    parts.push([0.25, clamp(z, -3, 3)]);
    notes.push({ key: 'rhr', text: `Resting HR ${signed(day.rhr - bR.mean, 1)} bpm vs baseline`, z });
  }
  if (sleepScore != null) parts.push([0.3, (sleepScore - 70) / 15]);
  if (wellness?.score != null) {
    parts.push([0.15, wellness.score * 1.5]);
    notes.push({ key: 'wellness', text: `Your morning check-in: ${wellness.score >= 0.25 ? 'feeling good' : wellness.score <= -0.25 ? 'not feeling great' : 'feeling OK'}`, z: wellness.score * 2 });
  }
  if (!parts.length) return null;

  const w = parts.reduce((s, p) => s + p[0], 0);
  let composite = parts.reduce((s, p) => s + p[0] * p[1], 0) / w;
  const bResp = baseline(daily, 'resp', date);
  if (day.resp != null && bResp && day.resp > bResp.mean + 2 * Math.max(bResp.sd, 0.5)) {
    composite -= 0.5;
    flags.push('resp');
    notes.push({ key: 'resp', text: `Breathing rate elevated (${round(day.resp, 1)} vs ${round(bResp.mean, 1)} br/min)`, z: -2 });
  }
  if (day.temp_dev != null && day.temp_dev > 0.5) {
    composite -= 0.5;
    flags.push('temp');
    notes.push({ key: 'temp', text: `Skin temperature +${round(day.temp_dev, 1)} °C above baseline`, z: -2 });
  }
  if (wellness?.ill) {
    composite -= 1;
    flags.push('ill');
    notes.push({ key: 'ill', text: 'You said you feel ill', z: -3 });
  }
  const score = round(100 / (1 + Math.exp(-(composite * 1.3 + 0.4))));
  return { score, level: score >= 67 ? 'good' : score >= 34 ? 'moderate' : 'low', notes, flags, inputs: parts.length };
}

const pct = (v, b) => `${signed(((v - b) / b) * 100, 0)}%`;
const signed = (x, d) => (x >= 0 ? '+' : '−') + Math.abs(round(x, d));

// ---------- check-ins ----------

export function checkinsBetween(from, to = from) {
  return getDb().prepare('SELECT * FROM checkins WHERE date >= ? AND date <= ? ORDER BY ts').all(from, to);
}

/** The morning check-in of a day: slot 'morning', else the first one logged before noon. */
export function morningCheckin(list) {
  return list.find((c) => c.slot === 'morning') || null;
}

// ---------- public API ----------

export function dashboard(date) {
  const tz = userTz();
  date ||= today(tz);
  const settings = userSettings();
  const from = addDays(date, -45);
  const daily = getDailyRange(from, date);
  const day = daily[date] || {};

  const rhr = day.rhr ?? baseline(daily, 'rhr', date)?.mean;
  const model = hrModel(settings, rhr);
  const hr = hrDayStats(hrMinutes(date), model, settings.sex);

  const sleep = sleepNight(sleepsFor(date), settings);
  const todaysCheckins = checkinsBetween(date);
  const recovery = recoveryFor(date, daily, sleep?.score, wellnessFrom(morningCheckin(todaysCheckins)));

  // Sleep debt: last 7 nights vs goal (surplus can pay back debt)
  let debt = 0, nights = 0;
  const bedtimes = [];
  for (let i = 0; i < 7; i++) {
    const n = sleepNight(sleepsFor(addDays(date, -i)), settings);
    if (!n) continue;
    nights++;
    debt += settings.sleepGoalH * 60 - n.asleepMin;
    let bt = localMinuteOfDay(n.start, tz); if (bt < 12 * 60) bt += 24 * 60;
    bedtimes.push(bt);
  }

  // Training load: acute (7 d) vs chronic (28 d) strain
  const strains = strainByDate(addDays(date, -27), date, settings, daily);
  const s7 = [], s28 = [];
  for (let i = 0; i < 28; i++) {
    const v = strains[addDays(date, -i)]?.strain;
    if (v == null) continue;
    if (i < 7) s7.push(v);
    s28.push(v);
  }
  const acwr = s7.length >= 3 && s28.length >= 10 ? round(mean(s7) / mean(s28), 2) : null;

  const spo2Samples = getDb().prepare('SELECT ts, pct FROM spo2_sample WHERE date = ? AND source IS NULL ORDER BY ts').all(date);
  // readings from a pulse oximeter or typed in (any day in the last week, newest first)
  const spo2Readings = getDb().prepare(`SELECT ts, pct, pr, source FROM spo2_sample WHERE source IS NOT NULL AND ts >= ? ORDER BY ts DESC LIMIT 20`)
    .all(Date.now() - 7 * 86400e3);
  const anySpo2 = getDb().prepare("SELECT (SELECT COUNT(*) FROM spo2_sample WHERE source IS NULL) + (SELECT COUNT(*) FROM daily WHERE key = 'spo2_avg') AS n").get().n;

  const vital = (key, d = 0) => {
    const b = baseline(daily, key, date);
    const has = day[key] != null && b;
    return {
      value: round(day[key], d), baseline: round(b?.mean, d + 1),
      delta: has ? round(day[key] - b.mean, d + 1) : null,
      z: has ? round((day[key] - b.mean) / b.sd, 2) : null, // how unusual today is vs your normal spread
    };
  };

  return {
    date, tz, settings, model,
    activity: {
      steps: day.steps ?? null, distanceKm: day.distance_m != null ? round(day.distance_m / 1000, 2) : null,
      floors: day.floors ?? null, calories: round(day.calories), azm: day.azm ?? null,
      azmZones: { fat: day.azm_fat ?? null, cardio: day.azm_cardio ?? null, peak: day.azm_peak ?? null },
      activeMinutes: { light: day.active_light ?? null, moderate: day.active_moderate ?? null, vigorous: day.active_vigorous ?? null },
    },
    hr, sleep: sleep && { ...sleep, stages: undefined },
    sleepDebtMin: nights ? round(Math.max(0, debt)) : null,
    bedtimeVariabilityMin: bedtimes.length >= 3 ? round(sd(bedtimes)) : null,
    recovery,
    load: { strain7: round(mean(s7), 1), strain28: round(mean(s28), 1), acwr },
    vitals: {
      rhr: vital('rhr'), hrv: vital('hrv', 1), resp: vital('resp', 1),
      tempDev: { value: round(day.temp_dev, 2) },
      vo2max: { ...vital('vo2max', 1), level: kvGet('cardio_fitness_level') },
    },
    spo2: {
      everReceived: anySpo2 > 0,
      avg: round(day.spo2_avg, 1), low: round(day.spo2_low, 1), high: round(day.spo2_high, 1),
      samples: spo2Samples.length,
      sampleMin: spo2Samples.length ? round(Math.min(...spo2Samples.map((s) => s.pct)), 1) : null,
      minutesBelow90: spo2Samples.filter((s) => s.pct < 90).length,
      readings: spo2Readings,
    },
    exercises: getDb().prepare('SELECT start_ts, end_ts, data FROM exercise WHERE date = ? ORDER BY start_ts').all(date)
      .map((r) => ({ start: r.start_ts, end: r.end_ts, ...JSON.parse(r.data) })),
  };
}

export function trends(days = 30, end) {
  const tz = userTz();
  end ||= today(tz);
  const from = addDays(end, -days + 1);
  const settings = userSettings();
  const daily = getDailyRange(addDays(from, -35), end);
  const strains = strainByDate(from, end, settings, daily);
  const stress = stressRange(from, end);
  const sleepRows = getDb().prepare('SELECT * FROM sleep WHERE date >= ? AND date <= ?').all(from, end);
  const ciByDate = {};
  for (const c of checkinsBetween(from, end)) (ciByDate[c.date] ||= []).push(c);
  const sleepByDate = {};
  for (const r of sleepRows) (sleepByDate[r.date] ||= []).push({ ...r, data: JSON.parse(r.data) });

  const out = [];
  for (let d = from; d <= end; d = addDays(d, 1)) {
    const x = daily[d] || {};
    const sl = sleepNight(sleepByDate[d] || [], settings);
    const cis = ciByDate[d] || [];
    const rec = recoveryFor(d, daily, sl?.score, wellnessFrom(morningCheckin(cis)));
    const avgOf = (k) => { const v = cis.map((c) => c[k]).filter((x) => x != null); return v.length ? round(mean(v), 1) : null; };
    out.push({
      date: d,
      steps: x.steps ?? null, calories: round(x.calories), azm: x.azm ?? null, distanceKm: x.distance_m != null ? round(x.distance_m / 1000, 2) : null,
      rhr: x.rhr ?? null, hrv: round(x.hrv, 1), resp: round(x.resp, 1), tempDev: round(x.temp_dev, 2), vo2max: round(x.vo2max, 1),
      spo2: round(x.spo2_avg, 1), spo2Low: round(x.spo2_low, 1),
      sleepMin: sl?.asleepMin ?? null, sleepScore: sl?.score ?? null,
      deep: sl?.stageMinutes?.deep ?? null, rem: sl?.stageMinutes?.rem ?? null, light: sl?.stageMinutes?.light ?? null, awake: sl?.stageMinutes?.awake ?? null,
      strain: strains[d]?.strain ?? null, recovery: rec?.score ?? null,
      energy: avgOf('energy'), mood: avgOf('mood'), stress: avgOf('stress'), soreness: avgOf('soreness'),
      stressScore: stress[d]?.score ?? null, stressDay: stress[d]?.day ?? null,
    });
  }
  return { from, to: end, days: out };
}

export function heartDay(date) {
  const tz = userTz();
  date ||= today(tz);
  const settings = userSettings();
  const daily = getDailyRange(addDays(date, -35), date);
  const model = hrModel(settings, daily[date]?.rhr ?? baseline(daily, 'rhr', date)?.mean);
  const mins = hrMinutes(date);
  return {
    date, model,
    points: mins.map((m) => [localMinuteOfDay(m.ts, tz), m.avg]),
    spo2: getDb().prepare('SELECT ts, pct FROM spo2_sample WHERE date = ? ORDER BY ts').all(date)
      .map((s) => [s.ts, s.pct]),
  };
}

export function sleepDetail(date) {
  const tz = userTz();
  date ||= today(tz);
  const n = sleepNight(sleepsFor(date), userSettings());
  if (!n) return { date, sleep: null };
  const hr = getDb().prepare('SELECT ts, avg FROM hr_minute WHERE ts >= ? AND ts < ? ORDER BY ts').all(n.start, n.end).map((r) => [r.ts, r.avg]);
  const spo2 = getDb().prepare('SELECT ts, pct FROM spo2_sample WHERE ts >= ? AND ts < ? ORDER BY ts').all(n.start, n.end).map((r) => [r.ts, r.pct]);
  return { date, sleep: n, hr, spo2 };
}

export { median };
