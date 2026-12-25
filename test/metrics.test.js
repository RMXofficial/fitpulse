import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.ENV_FILE = '/nonexistent';
process.env.APP_SECRET = 'test-secret-0123456789';

const { hrModel, hrDayStats, strainFromTrimp, sleepNight, recoveryFor } = await import('../src/metrics.js');
const { dayStart, localDate, addDays, tzOffsetMin } = await import('../src/time.js');
const { encrypt, decrypt, makeSession, checkSession } = await import('../src/crypto.js');

test('time helpers handle Europe/Berlin DST', () => {
  const s = dayStart('2026-03-29', 'Europe/Berlin'); // DST starts that night
  assert.equal(new Date(s).toISOString(), '2026-03-28T23:00:00.000Z');
  assert.equal(localDate(s, 'Europe/Berlin'), '2026-03-29');
  assert.equal(tzOffsetMin(Date.parse('2026-07-01T12:00:00Z'), 'Europe/Berlin'), 120);
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
});

test('heart-rate zones and strain', () => {
  const m = hrModel({ age: 30, maxHr: null }, 60);
  assert.equal(m.maxHr, 187);
  assert.equal(m.zones[0].from, Math.round(60 + 0.5 * 127));
  const rest = Array.from({ length: 600 }, () => ({ avg: 62 }));
  assert.equal(hrDayStats(rest, m, 'male').strain, 0);
  const run = Array.from({ length: 60 }, () => ({ avg: 160 }));
  const s = hrDayStats([...rest, ...run], m, 'male');
  assert.ok(s.strain > 8 && s.strain < 18, `strain ${s.strain}`);
  assert.equal(s.zoneMinutes.reduce((a, b) => a + b), 60);
  assert.ok(strainFromTrimp(10000) <= 21);
});

test('sleep score rewards long, efficient, restorative sleep', () => {
  const mk = (asleep, deep, rem, light, inBed) => [{ main: 1, start_ts: 0, end_ts: inBed * 60000, data: { minutesAsleep: asleep, minutesInSleepPeriod: inBed, stageMinutes: { deep, rem, light, awake: inBed - asleep }, stages: [] } }];
  const good = sleepNight(mk(470, 100, 100, 270, 490), { sleepGoalH: 8 });
  const bad = sleepNight(mk(300, 30, 30, 240, 400), { sleepGoalH: 8 });
  assert.ok(good.score > 85, `good ${good.score}`);
  assert.ok(bad.score < 60, `bad ${bad.score}`);
});

test('recovery drops when HRV is low and resting HR high', () => {
  const daily = {};
  for (let i = 1; i <= 30; i++) daily[addDays('2026-11-18', -i)] = { hrv: 50 + (i % 5), rhr: 58 + (i % 3) };
  daily['2026-11-18'] = { hrv: 35, rhr: 65 };
  const low = recoveryFor('2026-11-18', daily, 60);
  daily['2026-11-18'] = { hrv: 60, rhr: 55 };
  const high = recoveryFor('2026-11-18', daily, 90);
  assert.ok(low.score < 34, `low ${low.score}`);
  assert.ok(high.score > 67, `high ${high.score}`);
});

test('token encryption and sessions', () => {
  const enc = encrypt({ a: 1 });
  assert.deepEqual(decrypt(enc), { a: 1 });
  const s = makeSession();
  assert.ok(checkSession(s));
  assert.ok(!checkSession(s.slice(0, -2) + 'xx'));
});
