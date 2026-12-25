// Progression/deload, weekly volume, heart-rate recovery, illness warning, zone coach.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

process.env.ENV_FILE = '/nonexistent';
process.env.APP_SECRET = 'test-secret-0123456789';
process.env.DEMO = '1';

const { openDb, getDb, kvSet, setDaily } = await import('../src/db.js');
const { logSet, nextSession, weeklyVolume, musclesFor } = await import('../src/strength.js');
const { hrRecovery, hrrLabel } = await import('../src/live.js');
const { illnessCheck } = await import('../src/illness.js');
const { ZoneCoach } = await import('../public/zonecoach.js');
const { addDays, today } = await import('../src/time.js');

const TZ = 'Europe/Berlin';
const DAY = 86400e3;
before(() => { openDb(':memory:'); kvSet('tz', TZ); });

const session = (ex, daysAgo, weight, repsList, rir = 2) => repsList.forEach((reps, k) => logSet({ exercise: ex, weightKg: weight, reps, rir, ts: Date.now() - daysAgo * DAY + k * 180000 }));

test('progression: all sets at the top of the range → add weight; otherwise add a rep', () => {
  session('Bench press', 3, 80, [8, 8, 8]);
  let n = nextSession('Bench press');
  assert.equal(n.weightKg, 82.5); assert.equal(n.reps, 5); assert.equal(n.deload, false);
  session('Squat', 3, 100, [8, 7, 6]);
  n = nextSession('Squat');
  assert.equal(n.weightKg, 100); assert.equal(n.reps, 7);
  session('Deadlift', 3, 140, [8, 8]);
  assert.equal(nextSession('Deadlift').weightKg, 145); // lower body jumps 5 kg
});

test('deload on low recovery, load spike or a 3-session stall', () => {
  assert.equal(nextSession('Bench press', { recovery: 25 }).deload, true);
  assert.equal(nextSession('Bench press', { recovery: 25 }).weightKg, 70); // 80 × 0.9 = 72 → rounded down to 70
  assert.equal(nextSession('Bench press', { acwr: 1.6 }).deload, true);
  for (const [d, reps] of [[20, 6], [16, 6], [12, 5], [8, 5]]) session('Overhead press', d, 50, [reps]);
  assert.equal(nextSession('Overhead press').deload, true);
});

test('weekly volume: primary 1, secondary ½, warm-ups and easy sets ignored', () => {
  assert.deepEqual(musclesFor('Incline bench press'), { chest: 1, shoulders: 0.5, triceps: 0.5 });
  assert.deepEqual(musclesFor('Romanian deadlift'), { hamstrings: 1, glutes: 1, back: 0.5 });
  logSet({ exercise: 'Barbell row', weightKg: 30, reps: 5, rir: 5 });   // easy (5 in reserve): not a hard set
  logSet({ exercise: 'Barbell row', weightKg: 70, reps: 8, rir: 2 });
  logSet({ exercise: 'Barbell row', weightKg: 30, reps: 8, rir: 2 });   // warm-up weight (< 75 % of the day's best)
  const v = weeklyVolume();
  const sets = Object.fromEntries(v.muscles.map((x) => [x.muscle, x.sets]));
  // bench 3×, squat 3×, deadlift 2×, row 1× in the last 7 days (overhead press sessions are older)
  assert.deepEqual(sets, { chest: 3, back: 3, shoulders: 1.5, quads: 4, hamstrings: 3.5, glutes: 5, biceps: 0.5, triceps: 1.5, calves: 0, abs: 0 });
  assert.equal(v.muscles.find((x) => x.muscle === 'glutes').status, 'low');
});

test('heart-rate recovery from Bluetooth samples around Stop', () => {
  const db = getDb();
  const end = Date.now() - 5 * 60000;
  const ins = db.prepare('INSERT OR REPLACE INTO hr_live (ts, date, bpm) VALUES (?, ?, ?)');
  for (let t = end - 30000; t <= end; t += 2000) ins.run(t, today(TZ), 165);
  for (let t = end + 55000; t <= end + 65000; t += 2000) ins.run(t, today(TZ), 140);
  const r = hrRecovery({ end_ts: end });
  assert.equal(r.drop, 25); assert.equal(r.source, 'bluetooth'); assert.equal(r.level, 'good');
  assert.equal(hrrLabel(12).level, 'low'); assert.equal(hrrLabel(35).level, 'great');
  assert.equal(hrRecovery({ end_ts: end - 3600e3 }), null);
});

test('illness warning needs two signals moving together', () => {
  const t = today(TZ);
  for (let i = 1; i <= 20; i++) { const d = addDays(t, -i); setDaily(d, 'rhr', 56 + (i % 3) - 1); setDaily(d, 'resp', 14.5 + ((i % 2) ? 0.2 : -0.2)); setDaily(d, 'hrv', 55 + (i % 4)); }
  setDaily(t, 'rhr', 57); setDaily(t, 'resp', 14.6); setDaily(t, 'hrv', 55); setDaily(t, 'temp_dev', 0.1);
  assert.equal(illnessCheck(t).warn, false);
  setDaily(t, 'rhr', 62);                                    // one signal only
  assert.equal(illnessCheck(t).warn, false);
  setDaily(t, 'temp_dev', 0.6);                              // + skin temperature
  const w = illnessCheck(t);
  assert.equal(w.warn, true); assert.equal(w.level, 'possible'); assert.deepEqual(w.signals.map((x) => x.key), ['rhr', 'temp']);
  setDaily(t, 'resp', 16);
  assert.equal(illnessCheck(t).level, 'high');
});

test('zone coach: cue after 10 s out of zone, repeat every 25 s, chime when back', () => {
  const zc = new ZoneCoach({ low: 120, high: 135, label: 'Zone 2', voice: false });
  const t0 = 1_000_000;
  zc.onHr(128, t0); assert.equal(zc.state, 'in');
  zc.onHr(142, t0 + 1000); zc.onHr(142, t0 + 5000);
  assert.equal(zc.cues || 0, 0);                    // not yet: under 10 s
  zc.onHr(142, t0 + 12000); assert.equal(zc.cues, 1); assert.equal(zc.lastKind, 'high');
  zc.onHr(143, t0 + 20000); assert.equal(zc.cues, 1); // waits 25 s before repeating
  zc.onHr(143, t0 + 38000); assert.equal(zc.cues, 2);
  zc.onHr(130, t0 + 40000); assert.equal(zc.lastKind, 'in'); assert.equal(zc.cues, 3);
  zc.onHr(110, t0 + 41000); zc.onHr(110, t0 + 52000); assert.equal(zc.lastKind, 'low');
});
