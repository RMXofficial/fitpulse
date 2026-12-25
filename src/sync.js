// Pulls data from the Google Health API into SQLite.
// Each data type is synced independently, so one failing type (e.g. no SpO2 in your region)
// never blocks the others. Results are visible on the Diagnostics page.
import { config } from './config.js';
import { getDb, kvGet, kvSet, setDaily, tx } from './db.js';
import { api, listAll, rollUpAll, dailyRollUp, loadTokens } from './google.js';
import { recordGoogleSync } from './findband.js';
import { addDays, dayStart, gDate, localDate, today, daysBetween, isValidTz } from './time.js';

const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
const ms = (iso) => (iso ? Date.parse(iso) : null);

export function userTz() {
  return kvGet('tz') || 'UTC';
}

function sinceFor(type) {
  const t = today(userTz());
  const last = kvGet(`since:${type}`);
  // Re-read the last 2 days on every run: the band uploads late and Google recomputes daily values.
  return last ? addDays(last < t ? last : t, -2) : addDays(t, -config.backfillDays);
}

function status(type, patch) {
  const db = getDb();
  const prev = db.prepare('SELECT * FROM sync_status WHERE type = ?').get(type) || {};
  const row = { ...prev, type, last_run: Date.now() };
  for (const [k, v] of Object.entries(patch)) if (v !== undefined) row[k] = v;
  db.prepare(`INSERT INTO sync_status (type, last_run, last_ok, last_error, last_count, total_count, since, sample)
              VALUES (:type, :last_run, :last_ok, :last_error, :last_count, :total_count, :since, :sample)
              ON CONFLICT(type) DO UPDATE SET last_run=excluded.last_run, last_ok=excluded.last_ok,
              last_error=excluded.last_error, last_count=excluded.last_count, total_count=excluded.total_count,
              since=excluded.since, sample=excluded.sample`).run({
    type: row.type, last_run: row.last_run, last_ok: row.last_ok ?? null, last_error: row.last_error ?? null,
    last_count: row.last_count ?? null, total_count: row.total_count ?? 0, since: row.since ?? null, sample: row.sample ?? null,
  });
}

async function step(type, fn) {
  const since = sinceFor(type);
  try {
    const { count, sample } = await fn(since);
    status(type, {
      last_ok: Date.now(), last_error: null, last_count: count, since,
      total_count: (getDb().prepare('SELECT total_count FROM sync_status WHERE type=?').get(type)?.total_count || 0) + count,
      sample: sample ? JSON.stringify(sample).slice(0, 4000) : undefined,
    });
    kvSet(`since:${type}`, today(userTz()));
    return { type, ok: true, count };
  } catch (e) {
    status(type, { last_error: e.message, since });
    return { type, ok: false, error: e.message };
  }
}

/** Split [from, today] into chunks of `days` civil days → [[from, toExclusive], ...] */
function chunks(from, days) {
  const end = addDays(today(userTz()), 1);
  const out = [];
  for (let d = from; d < end; d = addDays(d, days)) {
    const e = addDays(d, days);
    out.push([d, e < end ? e : end]);
  }
  return out;
}

// ---------- individual data types ----------

async function syncAccountInfo() {
  const info = {};
  try {
    const s = await api('/users/me/settings');
    if (s.timeZone && isValidTz(s.timeZone)) kvSet('tz', s.timeZone);
    info.settings = s;
  } catch (e) { info.settingsError = e.message; }
  try {
    const p = await api('/users/me/profile');
    if (p.age) kvSet('profile_age', p.age);
    info.profile = { age: p.age, membershipStartDate: p.membershipStartDate };
  } catch (e) { info.profileError = e.message; }
  try {
    const d = await api('/users/me/pairedDevices');
    kvSet('devices', (d.pairedDevices || []).map((x) => ({
      name: x.name, type: x.deviceType, version: x.deviceVersion, battery: x.batteryLevel,
      batteryStatus: x.batteryStatus, lastSyncTime: x.lastSyncTime, features: x.features,
    })));
    recordGoogleSync(kvGet('devices'));
    info.devices = d.pairedDevices;
  } catch (e) { info.devicesError = e.message; }
  return { count: 1, sample: info };
}

async function syncHeartRate(since) {
  // Per-minute avg/min/max via rollUp (max 14 days per request).
  const tz = userTz();
  let count = 0, sample;
  const ins = getDb().prepare(`INSERT INTO hr_minute (ts, date, avg, min, max) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(ts) DO UPDATE SET avg=excluded.avg, min=excluded.min, max=excluded.max, date=excluded.date`);
  for (const [a, b] of chunks(since, 14)) {
    const end = Math.min(dayStart(b, tz), Math.floor(Date.now() / 60000) * 60000);
    const pts = await rollUpAll('heart-rate', {
      startTime: new Date(dayStart(a, tz)).toISOString(),
      endTime: new Date(end).toISOString(),
      windowSize: '60s',
    });
    sample ||= pts.find((p) => p.heartRate);
    tx(() => {
      for (const p of pts) {
        const h = p.heartRate;
        if (!h || h.beatsPerMinuteAvg == null) continue;
        const t = ms(p.startTime);
        ins.run(t, localDate(t, tz), num(h.beatsPerMinuteAvg), num(h.beatsPerMinuteMin), num(h.beatsPerMinuteMax));
        count++;
      }
    });
  }
  return { count, sample };
}

async function syncStepsMinute(since) {
  // Per-minute steps (same 14-day chunks as heart rate). Minutes without steps are simply absent.
  const tz = userTz();
  let count = 0, sample;
  const db = getDb();
  const ins = db.prepare(`INSERT INTO steps_minute (ts, date, steps) VALUES (?, ?, ?)
    ON CONFLICT(ts) DO UPDATE SET steps=excluded.steps, date=excluded.date`);
  for (const [a, b] of chunks(since, 14)) {
    const start = dayStart(a, tz);
    const end = Math.min(dayStart(b, tz), Math.floor(Date.now() / 60000) * 60000);
    const pts = await rollUpAll('steps', { startTime: new Date(start).toISOString(), endTime: new Date(end).toISOString(), windowSize: '60s' });
    sample ||= pts.find((p) => p.steps);
    tx(() => {
      db.prepare('DELETE FROM steps_minute WHERE ts >= ? AND ts < ?').run(start, end);
      for (const p of pts) {
        const n = num(p.steps?.countSum);
        if (!n) continue;
        const t = ms(p.startTime);
        ins.run(t, localDate(t, tz), n);
        count++;
      }
    });
  }
  return { count, sample };
}

const DAILY_ROLLUPS = {
  steps: (v) => ({ steps: num(v.countSum) }),
  distance: (v) => ({ distance_m: num(v.millimetersSum) / 1000 }),
  floors: (v) => ({ floors: num(v.countSum) }),
  'total-calories': (v) => ({ calories: num(v.kcalSum) }),
  'active-zone-minutes': (v) => {
    const fat = num(v.sumInFatBurnHeartZone) || 0, cardio = num(v.sumInCardioHeartZone) || 0, peak = num(v.sumInPeakHeartZone) || 0;
    // Fitbit AZM: fat-burn minutes count 1x, cardio/peak count 2x
    return { azm_fat: fat, azm_cardio: cardio, azm_peak: peak, azm: fat + 2 * (cardio + peak) };
  },
  'active-minutes': (v) => {
    const o = {};
    for (const x of v.activeMinutesRollupByActivityLevel || []) o['active_' + String(x.activityLevel).toLowerCase()] = num(x.activeMinutesSum);
    return o;
  },
};

const camel = (s) => s.replace(/-(\w)/g, (_, c) => c.toUpperCase());

function rollupSyncer(dataType) {
  return async (since) => {
    let count = 0, sample;
    for (const [a, b] of chunks(since, 14)) {
      const pts = await dailyRollUp(dataType, a, b);
      sample ||= pts[0];
      tx(() => {
        for (const p of pts) {
          const date = gDate(p.civilStartTime);
          const v = p[camel(dataType)];
          if (!date || !v) continue;
          for (const [k, val] of Object.entries(DAILY_ROLLUPS[dataType](v))) setDaily(date, k, val);
          count++;
        }
      });
    }
    return { count, sample };
  };
}

const DAILY_LISTS = {
  'daily-resting-heart-rate': (v) => ({ rhr: num(v.beatsPerMinute) }),
  'daily-heart-rate-variability': (v) => ({
    hrv: num(v.averageHeartRateVariabilityMilliseconds),
    hrv_deep: num(v.deepSleepRootMeanSquareOfSuccessiveDifferencesMilliseconds),
    hr_nonrem: num(v.nonRemHeartRateBeatsPerMinute),
  }),
  'daily-oxygen-saturation': (v) => ({
    spo2_avg: num(v.averagePercentage), spo2_low: num(v.lowerBoundPercentage), spo2_high: num(v.upperBoundPercentage),
  }),
  'daily-respiratory-rate': (v) => ({ resp: num(v.breathsPerMinute) }),
  'daily-sleep-temperature-derivations': (v) => ({
    temp_nightly: num(v.nightlyTemperatureCelsius), temp_baseline: num(v.baselineTemperatureCelsius),
    temp_dev: v.nightlyTemperatureCelsius != null && v.baselineTemperatureCelsius != null
      ? Number(v.nightlyTemperatureCelsius) - Number(v.baselineTemperatureCelsius) : null,
  }),
  'daily-vo2-max': (v) => ({ vo2max: num(v.vo2Max) }),
};

function dailyListSyncer(dataType) {
  const snake = dataType.replace(/-/g, '_');
  return async (since) => {
    const pts = await listAll(dataType, { filter: `${snake}.date >= "${since}"`, pageSize: 1000 });
    let count = 0;
    tx(() => {
      for (const p of pts) {
        const v = p[camel(dataType)];
        const date = gDate(v?.date);
        if (!date) continue;
        for (const [k, val] of Object.entries(DAILY_LISTS[dataType](v))) setDaily(date, k, val);
        if (dataType === 'daily-vo2-max' && v.cardioFitnessLevel) kvSet('cardio_fitness_level', v.cardioFitnessLevel);
        count++;
      }
    });
    return { count, sample: pts[0] };
  };
}

async function syncSpo2Samples(since) {
  const tz = userTz();
  const from = new Date(dayStart(since, tz)).toISOString();
  const pts = await listAll('oxygen-saturation', {
    filter: `oxygen_saturation.sample_time.physical_time >= "${from}"`, pageSize: 10000,
  });
  const ins = getDb().prepare(`INSERT INTO spo2_sample (ts, date, pct) VALUES (?, ?, ?)
    ON CONFLICT(ts) DO UPDATE SET pct=excluded.pct`);
  let count = 0;
  tx(() => {
    for (const p of pts) {
      const o = p.oxygenSaturation;
      const t = ms(o?.sampleTime?.physicalTime);
      if (!t || o.percentage == null) continue;
      ins.run(t, localDate(t, tz), Number(o.percentage));
      count++;
    }
  });
  return { count, sample: pts[0] };
}

const STAGE_KEYS = { DEEP: 'deep', LIGHT: 'light', REM: 'rem', AWAKE: 'awake', ASLEEP: 'asleep', RESTLESS: 'restless' };

export function normalizeSleep(s, id, tz) {
  const start = ms(s.interval?.startTime), end = ms(s.interval?.endTime);
  const date = gDate(s.interval?.civilEndTime) || localDate(end, tz);
  const stages = (s.stages || []).map((x) => ({ s: ms(x.startTime), e: ms(x.endTime), t: STAGE_KEYS[x.type] || 'unknown' }))
    .filter((x) => x.s && x.e).sort((a, b) => a.s - b.s);
  const minutes = { deep: 0, light: 0, rem: 0, awake: 0, asleep: 0, restless: 0 };
  for (const x of stages) if (x.t in minutes) minutes[x.t] += (x.e - x.s) / 60000;
  const sum = s.summary || {};
  return {
    id, date, start, end,
    main: s.metadata?.mainSleep ?? !s.metadata?.nap,
    data: {
      type: s.type, nap: !!s.metadata?.nap,
      minutesAsleep: num(sum.minutesAsleep), minutesAwake: num(sum.minutesAwake),
      minutesInSleepPeriod: num(sum.minutesInSleepPeriod), minutesToFallAsleep: num(sum.minutesToFallAsleep),
      stageMinutes: minutes, stages,
      awakenings: (s.shortAwakenings || []).length,
    },
  };
}

async function syncSleep(since) {
  const tz = userTz();
  const pts = await listAll('sleep', { filter: `sleep.interval.civil_end_time >= "${since}"`, reconcile: true, pageSize: 25 });
  const ins = getDb().prepare(`INSERT INTO sleep (id, date, start_ts, end_ts, main, data) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET date=excluded.date, start_ts=excluded.start_ts, end_ts=excluded.end_ts, main=excluded.main, data=excluded.data`);
  let count = 0;
  tx(() => {
    // Reconciled ids can change between calls; drop what we're about to re-insert.
    getDb().prepare('DELETE FROM sleep WHERE date >= ?').run(since);
    for (const p of pts) {
      if (!p.sleep) continue;
      const n = normalizeSleep(p.sleep, p.dataPointName || p.name, tz);
      ins.run(n.id, n.date, n.start, n.end, n.main ? 1 : 0, JSON.stringify(n.data));
      count++;
    }
  });
  return { count, sample: pts[0] && { ...pts[0], sleep: { ...pts[0].sleep, stages: `[${pts[0].sleep?.stages?.length} stages]` } } };
}

async function syncExercise(since) {
  const tz = userTz();
  const pts = await listAll('exercise', { filter: `exercise.interval.civil_start_time >= "${since}"`, pageSize: 25 });
  const ins = getDb().prepare(`INSERT INTO exercise (id, date, start_ts, end_ts, data) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET date=excluded.date, start_ts=excluded.start_ts, end_ts=excluded.end_ts, data=excluded.data`);
  let count = 0;
  tx(() => {
    for (const p of pts) {
      const x = p.exercise;
      if (!x) continue;
      const start = ms(x.interval?.startTime), end = ms(x.interval?.endTime);
      const m = x.metricsSummary || {};
      ins.run(p.name, gDate(x.interval?.civilStartTime) || localDate(start, tz), start, end, JSON.stringify({
        type: x.exerciseType, name: x.displayName,
        activeMin: x.activeDuration ? parseFloat(x.activeDuration) / 60 : (end - start) / 60000,
        calories: num(m.caloriesKcal), avgHr: num(m.averageHeartRateBeatsPerMinute),
        distanceKm: m.distanceMillimeters ? m.distanceMillimeters / 1e6 : null,
        steps: num(m.steps), azm: num(m.activeZoneMinutes),
      }));
      count++;
    }
  });
  return { count, sample: pts[0] };
}

// ---------- orchestration ----------

export const SYNC_TYPES = [
  ['account', syncAccountInfo],
  ['heart-rate', syncHeartRate],
  ['steps', rollupSyncer('steps')],
  ['steps-minute', syncStepsMinute],
  ['distance', rollupSyncer('distance')],
  ['floors', rollupSyncer('floors')],
  ['total-calories', rollupSyncer('total-calories')],
  ['active-zone-minutes', rollupSyncer('active-zone-minutes')],
  ['active-minutes', rollupSyncer('active-minutes')],
  ...Object.keys(DAILY_LISTS).map((t) => [t, dailyListSyncer(t)]),
  ['oxygen-saturation', syncSpo2Samples],
  ['sleep', syncSleep],
  ['exercise', syncExercise],
];

/** Near-live: re-read today's heart rate only (used every few minutes while a workout is running). */
let hrRunning = null;
export function syncTodayHeartRate() {
  if (config.demo || !loadTokens() || running || hrRunning) return Promise.resolve(null);
  hrRunning = syncHeartRate(today(userTz())).catch((e) => ({ error: e.message })).finally(() => { hrRunning = null; });
  return hrRunning;
}

let running = null;
export function isSyncing() { return !!running; }

export function syncNow() {
  if (config.demo) return Promise.resolve({ demo: true });
  if (!loadTokens()) return Promise.resolve({ skipped: 'not connected' });
  running ||= (async () => {
    const started = Date.now();
    const results = [];
    // account first: it sets the time zone that the rest uses
    for (const [type, fn] of SYNC_TYPES) {
      results.push(await step(type, fn));
      if (!loadTokens()) break; // refresh token was rejected mid-run
    }
    kvSet('last_sync', { at: Date.now(), ms: Date.now() - started, ok: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).map((r) => r.type) });
    return results;
  })().finally(() => { running = null; });
  return running;
}

export function syncStatus() {
  return getDb().prepare('SELECT * FROM sync_status ORDER BY type').all();
}

export function resetSyncCursor() {
  for (const [type] of SYNC_TYPES) kvSet(`since:${type}`, null);
}

export { daysBetween };
