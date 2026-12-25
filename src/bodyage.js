// Body age (estimate).
// Core = fitness age from VO2max (NTNU/HUNT approach); then small, transparent lifestyle adjustments.
import { getDb, getDailyRange } from './db.js';
import { userSettings } from './metrics.js';
import { userTz } from './sync.js';
import { addDays, localMinuteOfDay, today } from './time.js';

// FRIEND registry (Kaminsky et al. 2015, Mayo Clin Proc; 7,783 US treadmill tests, ages 20–79):
// VO2max falls ~10 % per decade. Base = approximate 50th percentile at age 20–29 (men ≈ 48.0, women ≈ 37.6;
// recalled from the paper's table, not re-verified). We use FRIEND rather than HUNT3 (Norway, 20–29 mean 54.0 / 42.9)
// because HUNT volunteers were unusually fit, and Fitbit's VO2max estimate would read as "old" against them.
export const VO2_BASE = { male: 48.0, female: 37.6 };
const DECLINE = 0.90;

/** Population-mean VO2peak at a given age. */
export const meanVo2 = (age, sex) => VO2_BASE[sex === 'female' ? 'female' : 'male'] * DECLINE ** ((age - 25) / 10);

/** Age at which the population mean VO2peak equals `vo2` (clamped 18–90). */
export function fitnessAge(vo2, sex) {
  if (!vo2) return null;
  const base = VO2_BASE[sex === 'female' ? 'female' : 'male'];
  return Math.min(90, Math.max(18, 25 + (10 * Math.log(vo2 / base)) / Math.log(DECLINE)));
}

const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const sdv = (a) => { if (a.length < 3) return null; const m = avg(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);

/** Body age as of `date`, from the 30 days before it. */
export function bodyAgeAt(date, settings = userSettings()) {
  const tz = userTz();
  const realAge = settings.age;
  const from = addDays(date, -29);
  const daily = getDailyRange(from, date);
  const col = (k) => Object.values(daily).map((d) => d[k]).filter((v) => v != null);
  const vo2Recent = Object.entries(daily).filter(([d]) => d > addDays(date, -14)).map(([, v]) => v.vo2max).filter((v) => v != null);
  const vo2 = avg(vo2Recent);
  const fa = fitnessAge(vo2, settings.sex);

  const components = [];
  const add = (key, label, value, years, hint) => components.push({ key, label, value, years, hint });

  const rhr = col('rhr');
  if (rhr.length >= 5) {
    const m = [...rhr].sort((a, b) => a - b)[rhr.length >> 1];
    add('rhr', 'Resting heart rate', `${Math.round(m)} bpm`, m < 55 ? -1 : m < 65 ? 0 : m < 75 ? 1 : 2,
      'Lower resting HR usually follows regular cardio training.');
  }
  const sleeps = getDb().prepare('SELECT start_ts, data FROM sleep WHERE main = 1 AND date >= ? AND date <= ?').all(from, date)
    .map((r) => ({ start: r.start_ts, asleep: JSON.parse(r.data).minutesAsleep }));
  const asleep = sleeps.map((s) => s.asleep).filter((v) => v != null);
  if (asleep.length >= 7) {
    const h = avg(asleep) / 60;
    add('sleep', 'Average sleep', `${h.toFixed(1)} h`, h < 6 ? 1.5 : h < 7 ? 0.5 : h <= 9 ? 0 : 0.5, 'Aim for 7–9 h of sleep.');
    const bt = sleeps.map((s) => { let m = localMinuteOfDay(s.start, tz); if (m < 720) m += 1440; return m; });
    const spread = sdv(bt);
    if (spread != null) add('regularity', 'Bedtime regularity', `±${Math.round(spread)} min`, spread < 30 ? -0.5 : 0, 'Going to bed at the same time (within ±30 min) helps.');
  }
  const steps = col('steps');
  if (steps.length >= 7) {
    const s = avg(steps);
    add('steps', 'Average steps', `${Math.round(s).toLocaleString('en')}/day`, s < 5000 ? 1.5 : s < 7500 ? 0.5 : s < 10000 ? 0 : -1, 'Build towards 7,500–10,000 steps a day.');
  }
  const azm = col('azm');
  if (azm.length >= 7) {
    const perWeek = (azm.reduce((a, b) => a + b, 0) / azm.length) * 7;
    add('azm', 'Active Zone Minutes', `${Math.round(perWeek)}/week`, perWeek >= 150 ? -1 : 0, 'The WHO recommends at least 150 min of moderate activity per week.');
  }

  const base = fa ?? realAge;
  const adj = components.reduce((s, c) => s + c.years, 0);
  const bodyAge = Math.min(realAge + 15, Math.max(realAge - 15, base + adj));
  return {
    date, realAge, bodyAge: r1(bodyAge), delta: r1(bodyAge - realAge),
    fitnessAge: r1(fa), vo2max: r1(vo2), vo2ForAge: r1(meanVo2(realAge, settings.sex)),
    components, hasVo2: fa != null,
  };
}

export function bodyAge(weeks = 12) {
  const settings = userSettings();
  const now = today(userTz());
  const current = bodyAgeAt(now, settings);
  const history = [];
  for (let w = weeks - 1; w >= 0; w--) {
    const d = addDays(now, -7 * w);
    const b = w === 0 ? current : bodyAgeAt(d, settings);
    history.push({ date: d, bodyAge: b.bodyAge, fitnessAge: b.fitnessAge });
  }
  // biggest improvement opportunity first
  const tips = current.components.filter((c) => c.years > 0).sort((a, b) => b.years - a.years).map((c) => ({ ...c, tip: c.hint }));
  if (!current.hasVo2) tips.unshift({ key: 'vo2', label: 'VO₂ max', years: 0, tip: 'No VO₂ max yet: Fitbit estimates it after a few outdoor runs/walks with heart rate. Until then body age starts from your real age.' });
  return { ...current, history, tips };
}
