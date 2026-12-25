// v2: coach, body age, live load, reminders.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

process.env.ENV_FILE = '/nonexistent';
process.env.APP_SECRET = 'test-secret-0123456789';
process.env.DEMO = '1';

const { openDb, getDb, kvSet } = await import('../src/db.js');
const { seedDemo } = await import('../src/demo.js');
const { strainTarget, plan, dueCheckinSlot } = await import('../src/coach.js');
const { fitnessAge, meanVo2, bodyAge } = await import('../src/bodyage.js');
const { liveState, storeLiveSamples, startWorkout, stopWorkout, trimpFor } = await import('../src/live.js');
const { strainFromTrimp, wellnessFrom } = await import('../src/metrics.js');
const { dueReminders } = await import('../src/push.js');

before(() => { openDb(':memory:'); seedDemo(); });

test('strain target follows recovery, load and check-ins', () => {
  assert.deepEqual((({ low, high, max }) => ({ low, high, max }))(strainTarget({ recovery: 80 })), { low: 14, high: 18, max: 18 });
  assert.equal(strainTarget({ recovery: 50 }).max, 14);
  assert.equal(strainTarget({ recovery: 20 }).max, 9);
  assert.equal(strainTarget({ recovery: 80, acwr: 1.4 }).max, 16);
  assert.equal(strainTarget({ recovery: 80, acwr: 1.6 }).max, 15);
  assert.equal(strainTarget({ recovery: 80, checkin: { soreness: 4, energy: 4 } }).max, 16);
  const sick = strainTarget({ recovery: 80, checkin: { ill: 1 } });
  assert.equal(sick.rest, true);
  assert.equal(sick.max, 6);
  assert.equal(strainTarget({ recovery: 80, flags: ['temp'] }).rest, true);
});

test('check-in slots are due between their time and the next slot', () => {
  const s = { checkinTimes: ['09:00', '14:00', '20:00'] };
  assert.equal(dueCheckinSlot(s, [], 8 * 60), null);
  assert.equal(dueCheckinSlot(s, [], 9 * 60 + 5), 'morning');
  assert.equal(dueCheckinSlot(s, [{ slot: 'morning' }], 10 * 60), null);
  assert.equal(dueCheckinSlot(s, [], 15 * 60), 'midday');
  assert.equal(dueCheckinSlot(s, [], 21 * 60), 'evening');
});

test('wellness maps 1–5 answers to [-1, 1]', () => {
  assert.equal(wellnessFrom({ energy: 5, mood: 5, stress: 1, soreness: 1, sleep_quality: 5 }).score, 1);
  assert.equal(wellnessFrom({ energy: 1, mood: 1, stress: 5, soreness: 5, sleep_quality: 1 }).score, -1);
  assert.equal(wellnessFrom({ energy: 3, mood: 3 }).score, 0);
});

test('plan has a bedtime, sourced shower items and sensible timeline', () => {
  const p = plan();
  assert.ok(p.headline.length > 10);
  const bedLocal = new Date(p.sleep.bedtime).toLocaleTimeString('en-GB', { timeZone: 'Europe/Berlin', hour12: false });
  const h = Number(bedLocal.slice(0, 2));
  assert.ok(h >= 20 || h <= 2, `bedtime ${bedLocal}`);
  const warm = p.items.find((i) => i.id === 'shower-pm');
  assert.equal(warm.source, 'haghayegh2019');
  assert.equal(p.sleep.bedtime - warm.from, 120 * 60000); // starts 2 h before bed
  assert.equal(p.items.find((i) => i.id === 'caffeine').source, 'gardiner2023');
  for (let k = 1; k < p.timeline.length; k++) assert.ok(p.timeline[k].from >= p.timeline[k - 1].from);
  for (const i of p.items) assert.ok(i.title && i.kind);
});

test('ill check-in turns the day into a rest day', () => {
  const now = Date.now();
  const date = new Date(now).toLocaleDateString('en-CA', { timeZone: 'Europe/Berlin' });
  getDb().prepare("INSERT INTO checkins (ts, date, slot, energy, mood, ill) VALUES (?, ?, 'adhoc', 2, 2, 1)").run(now, date);
  const p = plan();
  assert.equal(p.dayType, 'rest');
  assert.ok(p.items.some((i) => i.id === 'rest'));
  assert.ok(!p.items.some((i) => i.id === 'shower-am'), 'no cold shower when ill');
  getDb().prepare("DELETE FROM checkins WHERE slot = 'adhoc'").run();
});

test('body age: fitness age inverts the reference curve', () => {
  assert.ok(Math.abs(fitnessAge(meanVo2(40, 'male'), 'male') - 40) < 1e-9);
  assert.ok(Math.abs(fitnessAge(meanVo2(55, 'female'), 'female') - 55) < 1e-9);
  assert.ok(fitnessAge(60, 'male') < 25);
  assert.equal(fitnessAge(null, 'male'), null);
  const b = bodyAge();
  assert.equal(b.history.length, 12);
  assert.ok(Math.abs(b.bodyAge - b.realAge) <= 15);
  assert.ok(b.components.length >= 3);
});

test('live: bluetooth samples count toward body load and the session', () => {
  assert.ok(Math.abs(strainFromTrimp(trimpFor(12)) - 12) < 0.06);
  const w = startWorkout('cardio');
  const now = Date.now();
  // Google's per-minute data arrives minutes late; during a live session only Bluetooth has the latest minutes
  getDb().prepare('DELETE FROM hr_minute WHERE ts >= ?').run(now - 25 * 60000);
  const samples = [];
  for (let t = now - 20 * 60000; t <= now; t += 5000) samples.push([t, 165]);
  // pretend the workout started 20 min ago
  getDb().prepare('UPDATE workouts SET start_ts = ? WHERE id = ?').run(now - 20 * 60000, w.id);
  assert.ok(storeLiveSamples(samples) > 200);
  assert.equal(storeLiveSamples([[now, 500], [now, 10], ['x', 100]]), 0, 'rejects nonsense');
  const l = liveState();
  assert.equal(l.hr.source, 'bluetooth');
  assert.equal(l.hr.bpm, 165);
  assert.ok(l.session.loadGained > 0, `gained ${l.session.loadGained}`);
  assert.ok(['info', 'good', 'serious', 'critical'].includes(l.coaching.level));
  const done = stopWorkout();
  assert.ok(done.summary.recordedMinutes >= 20);
});

test('reminders: fire once in their window, never after bedtime', () => {
  const p = plan();
  const settings = { notify: { checkin: true, recovery: true, training: true, caffeine: true, shower: true, winddown: true } };
  const warm = p.items.find((i) => i.id === 'shower-pm');
  const at = dueReminders(p, settings, warm.from + 60000).map((r) => r.key);
  assert.ok(at.includes('shower-pm'));
  assert.ok(!dueReminders(p, settings, warm.from + 40 * 60000).map((r) => r.key).includes('shower-pm'));
  assert.deepEqual(dueReminders(p, settings, p.sleep.bedtime + 60000), []);
  assert.ok(!dueReminders(p, { notify: { ...settings.notify, shower: false } }, warm.from + 60000).map((r) => r.key).includes('shower-pm'));
});
