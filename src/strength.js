// Strength: estimated one-rep max (e1RM) from logged sets, plus what the band adds (HR per set, readiness).
//
// The band cannot see the bar, so every set is logged by hand: weight, reps and RIR (reps in reserve =
// how many more clean reps you could have done). "Effective reps" = reps + RIR, so a set of 5 with 2 in
// reserve counts like a 7-rep max (Zourdos et al. 2016, RIR-based RPE scale; Helms et al. 2016).
//
//   Epley (1985):    1RM = w · (1 + r/30)
//   Brzycki (1993):  1RM = w · 36 / (37 − r)
//   e1RM = mean of both for r ≤ 10; Epley only for 11–12; sets with more than 12 effective reps are
//   not used (the formulas get unreliable past ~10–12 reps; LeSuer et al. 1997).
import { getDb } from './db.js';
import { addDays, localDate, today } from './time.js';
import { userTz } from './sync.js';
import { dashboard } from './metrics.js';

const r1 = (x) => (x == null || Number.isNaN(x) ? null : Math.round(x * 10) / 10);
const round25 = (x) => Math.round(x / 2.5) * 2.5; // nearest plate jump

export const EXERCISES = ['Bench press', 'Squat', 'Deadlift', 'Overhead press', 'Barbell row', 'Incline bench press', 'Pull-up (added weight)', 'Dip (added weight)', 'Leg press', 'Romanian deadlift'];

export function e1rm(weight, reps, rir = 0) {
  if (!(weight > 0) || !(reps >= 1)) return null;
  const r = reps + Math.max(0, rir ?? 0);
  if (r === 1) return weight;
  if (r > 12) return null;
  const epley = weight * (1 + r / 30);
  if (r > 10) return r1(epley);
  const brzycki = (weight * 36) / (37 - r);
  return r1((epley + brzycki) / 2);
}

/** Weight for `reps` reps leaving `rir` in reserve, from a 1RM (inverse of the same formulas). */
export function weightFor(oneRm, reps, rir = 2) {
  const r = reps + rir;
  if (r <= 1) return round25(oneRm);
  const epley = oneRm / (1 + r / 30);
  const brzycki = (oneRm * (37 - r)) / 36;
  return round25(r > 10 ? epley : (epley + brzycki) / 2);
}

/**
 * Readiness: how your recovery score today may shift what you can lift. A rule of thumb, not a study
 * result — strength varies a few percent day to day, and poor sleep/recovery tends to pull it down.
 */
export function readinessFactor(recovery) {
  if (recovery == null) return { factor: 1, label: 'no recovery score yet' };
  if (recovery >= 67) return { factor: 1.0, label: 'green day: go for it' };
  if (recovery >= 34) return { factor: 0.97, label: 'yellow day: about 3 % below your best' };
  return { factor: 0.93, label: 'red day: about 7 % below your best, keep it technical' };
}

/** Heart rate around a set (the 90 s before logging covers the set itself). */
function hrAround(ts) {
  const db = getDb();
  const ble = db.prepare('SELECT bpm FROM hr_live WHERE ts BETWEEN ? AND ?').all(ts - 90000, ts + 5000).map((r) => r.bpm);
  if (ble.length >= 5) return { avg: Math.round(ble.reduce((a, b) => a + b, 0) / ble.length), max: Math.max(...ble), source: 'bluetooth' };
  const g = db.prepare('SELECT avg, max FROM hr_minute WHERE ts BETWEEN ? AND ?').all(ts - 120000, ts + 60000);
  if (g.length) return { avg: Math.round(g.reduce((a, b) => a + b.avg, 0) / g.length), max: Math.round(Math.max(...g.map((x) => x.max ?? x.avg))), source: 'google' };
  return null;
}

export function logSet({ exercise, weightKg, reps, rir, ts = Date.now() }) {
  const tz = userTz();
  const w = getDb().prepare('SELECT id FROM workouts WHERE end_ts IS NULL ORDER BY start_ts DESC LIMIT 1').get();
  const hr = hrAround(ts);
  const est = e1rm(weightKg, reps, rir);
  const r = getDb().prepare(`INSERT INTO lifts (ts, date, workout_id, exercise, weight_kg, reps, rir, e1rm, hr_avg, hr_max)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(ts, localDate(ts, tz), w?.id ?? null, exercise, weightKg, reps, rir ?? null, est, hr?.avg ?? null, hr?.max ?? null);
  return { id: Number(r.lastInsertRowid), e1rm: est, hr, ...exerciseSummary(exercise) };
}

export function deleteSet(id) {
  return getDb().prepare('DELETE FROM lifts WHERE id = ?').run(id).changes > 0;
}

/** Best e1RM per day, all-time best, recent best, today's expected max and suggested working weights. */
export function exerciseSummary(exercise, nowDate = today(userTz())) {
  const rows = getDb().prepare('SELECT * FROM lifts WHERE exercise = ? ORDER BY ts').all(exercise);
  const byDay = {};
  for (const x of rows) if (x.e1rm != null && (!byDay[x.date] || x.e1rm > byDay[x.date].e1rm)) byDay[x.date] = x;
  const history = Object.values(byDay).map((x) => ({ date: x.date, e1rm: x.e1rm, weightKg: x.weight_kg, reps: x.reps, rir: x.rir }));
  const best = history.reduce((m, x) => (!m || x.e1rm > m.e1rm ? x : m), null);
  // "current" max: best of the last 6 weeks (strength fades slowly; older PRs may no longer be true)
  const recent = history.filter((x) => x.date >= addDays(nowDate, -42));
  const current = recent.reduce((m, x) => (!m || x.e1rm > m.e1rm ? x : m), null) || best;
  let rec = null;
  try { rec = dashboard(nowDate).recovery?.score ?? null; } catch { /* no data */ }
  const ready = readinessFactor(rec);
  // round DOWN to a plate jump: never suggest more than the estimate
  const todayMax = current ? Math.floor((current.e1rm * ready.factor) / 2.5) * 2.5 : null;
  let acwr = null;
  try { acwr = dashboard(nowDate).load?.acwr ?? null; } catch { /* no data */ }
  return {
    exercise, history, best, current,
    next: nextSession(exercise, { recovery: rec, acwr, nowDate }),
    today: current ? {
      expectedMax: todayMax, recovery: rec, ...ready,
      suggest: [[5, 2], [8, 2], [3, 1]].map(([reps, rir]) => ({ reps, rir, weightKg: weightFor(todayMax, reps, rir) })),
    } : null,
    lastSet: rows.length ? { weightKg: rows.at(-1).weight_kg, reps: rows.at(-1).reps, rir: rows.at(-1).rir } : null,
    sets: rows.filter((x) => x.date === nowDate).map((x) => ({ id: x.id, ts: x.ts, weightKg: x.weight_kg, reps: x.reps, rir: x.rir, e1rm: x.e1rm, hrAvg: x.hr_avg, hrMax: x.hr_max })),
  };
}

export function strengthOverview() {
  const nowDate = today(userTz());
  const volume = weeklyVolume(nowDate);
  const used = getDb().prepare('SELECT exercise, MAX(ts) AS last FROM lifts GROUP BY exercise ORDER BY last DESC').all().map((r) => r.exercise);
  return { exercises: [...new Set([...used, ...EXERCISES])], used, volume, summaries: used.slice(0, 6).map((e) => exerciseSummary(e, nowDate)) };
}

export const STRENGTH_SOURCES = {
  epley: 'Epley B. Poundage chart. Boyd Epley Workout, 1985',
  brzycki: 'Brzycki M. Strength testing — predicting a one-rep max from reps-to-fatigue. JOPERD 1993;64(1):88–90',
  lesuer: 'LeSuer DA et al. The accuracy of prediction equations for estimating 1-RM performance in the bench press, squat and deadlift. J Strength Cond Res 1997;11(4):211–213',
  zourdos: 'Zourdos MC et al. Novel resistance training-specific RPE scale measuring repetitions in reserve. J Strength Cond Res 2016;30(1):267–275',
};

// ---------- 1) automatic progression ("double progression") ----------
// Work in a rep range (default 5–8) with 1–2 reps in reserve. When every working set of the last session
// reached the top of the range, add weight (2.5 kg upper body, 5 kg big lower-body lifts) and go back to
// the bottom of the range; otherwise keep the weight and add a rep. Recovery adjusts the day; a stall or
// poor recovery suggests a deload (lighter week: ~10 % less weight, fewer sets).
//   Helms ER et al. 2016 (RPE/RIR autoregulation); Plotkin D et al. 2022, PeerJ (adding load vs reps both work);
//   Bell L et al. 2023, Sports Med Open (deloading practices).
const LOWER = /squat|deadlift|leg press|lunge|hip thrust/i;
export const REP_RANGE = [5, 8];

function sessions(exercise) {
  const rows = getDb().prepare('SELECT * FROM lifts WHERE exercise = ? ORDER BY ts').all(exercise);
  const byDay = new Map();
  for (const r of rows) { if (!byDay.has(r.date)) byDay.set(r.date, []); byDay.get(r.date).push(r); }
  return [...byDay.entries()].map(([date, sets]) => {
    const best = Math.max(...sets.map((s) => s.e1rm ?? 0));
    // working sets: within 10 % of the day's best estimate (skips warm-ups)
    const work = sets.filter((s) => s.e1rm != null && s.e1rm >= best * 0.9);
    return { date, sets, work, best: best || null, topWeight: work.length ? Math.max(...work.map((s) => s.weight_kg)) : null };
  });
}

export function nextSession(exercise, { recovery = null, acwr = null, nowDate = today(userTz()) } = {}) {
  const ss = sessions(exercise).filter((s) => s.date < nowDate || s.sets.length);
  const past = ss.filter((s) => s.date < nowDate);
  const last = past.at(-1);
  if (!last || last.topWeight == null) return null;
  const [lo, hi] = REP_RANGE;
  const step = LOWER.test(exercise) ? 5 : 2.5;
  const atTop = last.work.filter((s) => s.weight_kg === last.topWeight);
  const allHit = atTop.length > 0 && atTop.every((s) => s.reps >= hi && (s.rir == null || s.rir <= 3));
  const minReps = Math.min(...atTop.map((s) => s.reps));
  let weightKg = last.topWeight, reps = Math.max(lo, Math.min(hi, minReps + 1)), reason;
  if (allHit) { weightKg = last.topWeight + step; reps = lo; reason = `You hit ${hi} reps on every set last time, so add ${step} kg and start again at ${lo}.`; }
  else if (minReps < lo) { reps = lo; reason = `Last time you got ${minReps} reps; stay at ${fmtKg(weightKg)} until you reach ${lo}.`; }
  else reason = `Same weight, aim for ${reps} reps per set (last time ${minReps}). At ${hi} reps on every set the weight goes up.`;

  // deload: three sessions without a new best, or several poor-recovery days, or a load spike
  const lastBests = past.slice(-4).map((s) => s.best);
  const stalled = lastBests.length >= 4 && Math.max(...lastBests.slice(1)) <= lastBests[0];
  const deload = stalled || (recovery != null && recovery < 34) || (acwr != null && acwr > 1.5);
  let sets = 3;
  if (deload) {
    weightKg = Math.floor((last.topWeight * 0.9) / 2.5) * 2.5; reps = lo; sets = 2;
    reason = stalled ? 'No new best in your last 3 sessions: take a lighter session (about −10 %, 2 sets) and come back fresh.'
      : recovery != null && recovery < 34 ? `Recovery is low (${recovery}): a lighter session today (about −10 %, 2 sets).`
        : 'Your training load jumped well above normal: a lighter session today (about −10 %, 2 sets).';
  } else if (recovery != null && recovery < 67) {
    sets = 3; reason += ' Yellow day: stop at 2 reps in reserve.';
  }
  return { exercise, weightKg, reps, repRange: REP_RANGE, sets, rir: deload ? 3 : 2, deload, reason, last: { date: last.date, topWeight: last.topWeight, reps: atTop.map((s) => s.reps) } };
}
const fmtKg = (x) => `${Math.round(x * 10) / 10} kg`;

// ---------- 2) weekly hard sets per muscle ----------
// A "hard set" = a working set taken within ~4 reps of failure. Hypertrophy research suggests ~10–20 hard
// sets per muscle per week (Schoenfeld BJ et al. 2017, J Sports Sci; Pelland JC et al. 2024 meta-regression).
// Primary muscles count 1 set, secondary muscles ½ set.
export const MUSCLE_MAP = [
  [/incline/i, { chest: 1, shoulders: 0.5, triceps: 0.5 }],
  [/bench|chest press|push-?up|fly|dip/i, { chest: 1, triceps: 0.5, shoulders: 0.5 }],
  [/overhead|shoulder press|military|lateral raise/i, { shoulders: 1, triceps: 0.5 }],
  [/romanian|rdl|stiff/i, { hamstrings: 1, glutes: 1, back: 0.5 }],
  [/deadlift/i, { back: 1, glutes: 1, hamstrings: 1, quads: 0.5 }],
  [/squat|leg press|lunge/i, { quads: 1, glutes: 1, hamstrings: 0.5 }],
  [/hip thrust|glute/i, { glutes: 1, hamstrings: 0.5 }],
  [/leg curl/i, { hamstrings: 1 }],
  [/leg extension/i, { quads: 1 }],
  [/row|pull-?up|chin|pulldown|lat/i, { back: 1, biceps: 0.5 }],
  [/curl/i, { biceps: 1 }],
  [/tricep|pushdown|skull|extension/i, { triceps: 1 }],
  [/calf/i, { calves: 1 }],
  [/crunch|plank|ab |abs|core/i, { abs: 1 }],
];
export const MUSCLES = ['chest', 'back', 'shoulders', 'quads', 'hamstrings', 'glutes', 'biceps', 'triceps', 'calves', 'abs'];
export const musclesFor = (exercise) => MUSCLE_MAP.find(([re]) => re.test(exercise))?.[1] || {};

export function weeklyVolume(nowDate = today(userTz())) {
  const from = addDays(nowDate, -6);
  const rows = getDb().prepare('SELECT exercise, date, e1rm, rir FROM lifts WHERE date >= ? AND date <= ?').all(from, nowDate);
  // best e1RM per exercise per day, to drop warm-ups (sets under 75 % of that day's best)
  const best = {};
  for (const r of rows) { const k = `${r.exercise}|${r.date}`; best[k] = Math.max(best[k] || 0, r.e1rm || 0); }
  const sets = Object.fromEntries(MUSCLES.map((m) => [m, 0]));
  let unmapped = 0;
  for (const r of rows) {
    const hard = (r.rir == null || r.rir <= 4) && (!r.e1rm || r.e1rm >= 0.75 * best[`${r.exercise}|${r.date}`]);
    if (!hard) continue;
    const m = musclesFor(r.exercise);
    if (!Object.keys(m).length) { unmapped++; continue; }
    for (const [k, w] of Object.entries(m)) sets[k] += w;
  }
  return {
    from, to: nowDate, target: [10, 20], unmapped,
    muscles: MUSCLES.map((m) => ({ muscle: m, sets: sets[m], status: sets[m] === 0 ? 'none' : sets[m] < 10 ? 'low' : sets[m] <= 20 ? 'good' : 'high' })),
  };
}
