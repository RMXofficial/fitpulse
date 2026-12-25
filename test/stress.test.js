// Stress estimate (docs/STRESS.md): per-minute mapping, movement filtering, daily score.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

process.env.ENV_FILE = '/nonexistent';
process.env.APP_SECRET = 'test-secret-0123456789';
process.env.DEMO = '1';

const { openDb, getDb, kvSet, setDaily } = await import('../src/db.js');
const { stressFromElevation, levelOf, stressDay, reference } = await import('../src/stress.js');
const { addDays, dayStart } = await import('../src/time.js');

const TZ = 'Europe/Berlin';
const DATE = '2026-10-15';

before(() => {
  openDb(':memory:');
  kvSet('tz', TZ);
  kvSet('profile_age', 30);
  const db = getDb();
  const hr = db.prepare('INSERT INTO hr_minute (ts, date, avg, min, max) VALUES (?, ?, ?, ?, ?)');
  const st = db.prepare('INSERT INTO steps_minute (ts, date, steps) VALUES (?, ?, ?)');
  // 15 days: resting HR 60, sitting ~68 bpm (elevation 8 ± small noise), 08:00–20:00 awake
  for (let i = 14; i >= 0; i--) {
    const date = addDays(DATE, -i);
    setDaily(date, 'rhr', 60);
    const mid = dayStart(date, TZ);
    for (let m = 8 * 60; m < 20 * 60; m++) {
      const ts = mid + m * 60000;
      let bpm = 68 + ((m * 7) % 5) - 2; // deterministic wobble of ±2
      if (i === 0 && m >= 10 * 60 && m < 10 * 60 + 40) bpm = 88; // 40 tense minutes sitting still
      if (i === 0 && m >= 15 * 60 && m < 15 * 60 + 20) { bpm = 100; st.run(ts, date, 110); } // a brisk walk
      hr.run(ts, date, bpm, bpm, bpm);
    }
  }
});

test('mapping: your normal → 25, +1 spread → 50, +3 → 100, clamped', () => {
  const ref = { median: 8, spread: 4 };
  assert.equal(stressFromElevation(8, ref), 25);
  assert.equal(stressFromElevation(12, ref), 50);
  assert.equal(stressFromElevation(20, ref), 100);
  assert.equal(stressFromElevation(30, ref), 100);
  assert.equal(stressFromElevation(-10, ref), 0);
  assert.equal(levelOf(25).key, 'rest');
  assert.equal(levelOf(26).key, 'low');
  assert.equal(levelOf(75).key, 'medium');
  assert.equal(levelOf(76).key, 'high');
});

test('reference is learned from your own previous days', () => {
  const ref = reference(DATE, TZ);
  assert.equal(ref.personal, true);
  assert.ok(Math.abs(ref.median - 8) <= 1, `median ${ref.median}`);
  assert.equal(ref.spread, 3); // floor: a very steady person doesn't get a hair trigger
});

test('tense still minutes are high stress; walking is not counted as stress', () => {
  const s = stressDay(DATE);
  assert.ok(s.day.counts.high >= 30, `high minutes ${s.day.counts.high}`);
  assert.ok(s.day.longestHighMin >= 30);
  const at = (min) => s.points.find(([m]) => m === min);
  assert.equal(at(15 * 60 + 10)[2], 'active'); // during the walk
  assert.equal(at(15 * 60 + 10)[1], null);
  assert.equal(at(15 * 60 + 25)[2], 'active'); // HR still settling after the walk
  assert.equal(at(12 * 60)[2], 'still');
  assert.ok(at(12 * 60)[1] <= 50);
  assert.ok(s.score > 25 && s.score <= 100);
  // daytime (0.4) + night resting HR (0.3; flat at your baseline → 50), renormalised
  assert.equal(s.parts.find((p) => p.key === 'day').weight, 0.57);
  assert.equal(s.parts.find((p) => p.key === 'night').value, 50);
});

test('a calm day scores calm', () => {
  const s = stressDay(addDays(DATE, -1));
  assert.equal(s.day.counts.high, 0);
  assert.ok(s.day.avg <= 30, `daytime ${s.day.avg}`);
  assert.ok(s.score <= 40, `score ${s.score}`);
});
