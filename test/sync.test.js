// Runs a full sync against a mocked Google Health API (response shapes follow the v4 API description).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

process.env.ENV_FILE = '/nonexistent';
process.env.APP_SECRET = 'test-secret-0123456789';
process.env.APP_PASSWORD = 'pw';
process.env.GOOGLE_CLIENT_ID = 'cid';
process.env.GOOGLE_CLIENT_SECRET = 'csecret';
process.env.DEMO = '0';

const { openDb, getDb, kvGet, kvSet } = await import('../src/db.js');
const { encrypt } = await import('../src/crypto.js');
const { syncNow, syncStatus } = await import('../src/sync.js');
const { dashboard, trends } = await import('../src/metrics.js');
const { today, addDays } = await import('../src/time.js');

const calls = [];
const TZ = 'Europe/Berlin';
const T = today(TZ);
const Y = addDays(T, -1);
const ymd = (d) => { const [year, month, day] = d.split('-').map(Number); return { year, month, day }; };

function respond(url, init) {
  const u = new URL(url);
  const p = u.pathname.replace('/v4/users/me', '');
  const body = init.body ? JSON.parse(init.body) : null;
  calls.push({ method: init.method || 'GET', path: p, filter: u.searchParams.get('filter'), body });
  if (p === '/settings') return { name: 'users/me/settings', timeZone: TZ };
  if (p === '/profile') return { name: 'users/me/profile', age: 31 };
  if (p === '/pairedDevices') return { pairedDevices: [{ name: 'users/me/pairedDevices/1', deviceVersion: 'Fitbit Air', batteryLevel: 80, lastSyncTime: new Date().toISOString(), deviceType: 'TRACKER' }] };
  if (p === '/dataTypes/heart-rate/dataPoints:rollUp') {
    const start = Date.parse(body.range.startTime);
    // two minutes of data at the start of each requested range
    return { rollupDataPoints: [0, 1].map((i) => ({
      startTime: new Date(start + i * 60000).toISOString(), endTime: new Date(start + (i + 1) * 60000).toISOString(),
      heartRate: { beatsPerMinuteAvg: 60 + i, beatsPerMinuteMin: 58, beatsPerMinuteMax: 65 },
    })) };
  }
  if (p === '/dataTypes/steps/dataPoints:rollUp') {
    const start = Date.parse(body.range.startTime);
    return { rollupDataPoints: [{ startTime: new Date(start).toISOString(), endTime: new Date(start + 60000).toISOString(), steps: { countSum: '42' } }] };
  }
  const daily = (type, value) => ({ rollupDataPoints: [{ civilStartTime: { date: ymd(Y), time: {} }, civilEndTime: { date: ymd(T), time: {} }, [type]: value }] });
  if (p === '/dataTypes/steps/dataPoints:dailyRollUp') return daily('steps', { countSum: '8421' });
  if (p === '/dataTypes/distance/dataPoints:dailyRollUp') return daily('distance', { millimetersSum: '6200000' });
  if (p === '/dataTypes/floors/dataPoints:dailyRollUp') return daily('floors', { countSum: '7' });
  if (p === '/dataTypes/total-calories/dataPoints:dailyRollUp') return daily('totalCalories', { kcalSum: 2410.5 });
  if (p === '/dataTypes/active-zone-minutes/dataPoints:dailyRollUp') return daily('activeZoneMinutes', { sumInFatBurnHeartZone: '10', sumInCardioHeartZone: '5', sumInPeakHeartZone: '1' });
  if (p === '/dataTypes/active-minutes/dataPoints:dailyRollUp') return daily('activeMinutes', { activeMinutesRollupByActivityLevel: [{ activityLevel: 'MODERATE', activeMinutesSum: '22' }] });
  const list = (type, v) => ({ dataPoints: [{ name: `users/me/dataTypes/x/dataPoints/1`, [type]: { date: ymd(Y), ...v } }] });
  if (p === '/dataTypes/daily-resting-heart-rate/dataPoints') return list('dailyRestingHeartRate', { beatsPerMinute: '56' });
  if (p === '/dataTypes/daily-heart-rate-variability/dataPoints') return list('dailyHeartRateVariability', { averageHeartRateVariabilityMilliseconds: 48.2 });
  if (p === '/dataTypes/daily-oxygen-saturation/dataPoints') return list('dailyOxygenSaturation', { averagePercentage: 95.7, lowerBoundPercentage: 93.1, upperBoundPercentage: 98 });
  if (p === '/dataTypes/daily-respiratory-rate/dataPoints') return list('dailyRespiratoryRate', { breathsPerMinute: 14.2 });
  if (p === '/dataTypes/daily-sleep-temperature-derivations/dataPoints') return list('dailySleepTemperatureDerivations', { nightlyTemperatureCelsius: 34.1, baselineTemperatureCelsius: 33.9 });
  if (p === '/dataTypes/daily-vo2-max/dataPoints') {
    // page 1 → page 2, to test pagination
    if (!u.searchParams.get('pageToken')) return { ...list('dailyVo2Max', { vo2Max: 45.1, cardioFitnessLevel: 'GOOD' }), nextPageToken: 'p2' };
    return { dataPoints: [] };
  }
  if (p === '/dataTypes/oxygen-saturation/dataPoints') {
    return { dataPoints: [{ name: 'a', oxygenSaturation: { percentage: 96.5, sampleTime: { physicalTime: `${Y}T01:00:00Z`, utcOffset: '3600s' } } }] };
  }
  if (p === '/dataTypes/sleep/dataPoints:reconcile') {
    return { dataPoints: [{ dataPointName: 'users/me/dataTypes/sleep/dataPoints/s1', sleep: {
      interval: { startTime: `${addDays(Y, -1)}T22:00:00Z`, endTime: `${Y}T05:00:00Z`, civilEndTime: { date: ymd(Y), time: { hours: 6 } } },
      type: 'STAGES',
      stages: [
        { startTime: `${addDays(Y, -1)}T22:00:00Z`, endTime: `${addDays(Y, -1)}T23:00:00Z`, type: 'LIGHT' },
        { startTime: `${addDays(Y, -1)}T23:00:00Z`, endTime: `${Y}T01:00:00Z`, type: 'DEEP' },
        { startTime: `${Y}T01:00:00Z`, endTime: `${Y}T03:00:00Z`, type: 'REM' },
        { startTime: `${Y}T03:00:00Z`, endTime: `${Y}T05:00:00Z`, type: 'LIGHT' },
      ],
      summary: { minutesAsleep: '410', minutesAwake: '10', minutesInSleepPeriod: '420' },
      metadata: { mainSleep: true },
    } }] };
  }
  if (p === '/dataTypes/exercise/dataPoints') {
    return { dataPoints: [{ name: 'users/me/dataTypes/exercise/dataPoints/e1', exercise: {
      exerciseType: 'RUNNING', displayName: 'Run', activeDuration: '1800s',
      interval: { startTime: `${Y}T16:00:00Z`, endTime: `${Y}T16:30:00Z`, civilStartTime: { date: ymd(Y), time: { hours: 17 } } },
      metricsSummary: { caloriesKcal: 320, averageHeartRateBeatsPerMinute: '151', distanceMillimeters: 5100000 },
    } }] };
  }
  return null;
}

before(() => {
  openDb(':memory:');
  kvSet('google_tokens', encrypt({ access_token: 'at', refresh_token: 'rt', expires_at: Date.now() + 3600e3 }));
  globalThis.fetch = async (url, init = {}) => {
    const r = respond(String(url), init);
    if (!r) return new Response(JSON.stringify({ error: { code: 404, status: 'NOT_FOUND', message: 'no mock' } }), { status: 404 });
    assert.equal(init.headers.Authorization, 'Bearer at');
    return new Response(JSON.stringify(r), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
});

test('full sync stores every data type', async () => {
  const results = await syncNow();
  const failed = results.filter((r) => !r.ok);
  assert.deepEqual(failed, [], JSON.stringify(failed));

  assert.equal(kvGet('tz'), TZ);
  assert.equal(kvGet('profile_age'), 31);
  assert.equal(kvGet('devices')[0].battery, 80);

  const db = getDb();
  const d = Object.fromEntries(db.prepare('SELECT key, value FROM daily WHERE date = ?').all(Y).map((r) => [r.key, r.value]));
  assert.equal(d.steps, 8421);
  assert.equal(d.distance_m, 6200);
  assert.equal(d.floors, 7);
  assert.equal(d.calories, 2410.5);
  assert.equal(d.azm, 10 + 2 * 6);
  assert.equal(d.active_moderate, 22);
  assert.equal(d.rhr, 56);
  assert.equal(d.hrv, 48.2);
  assert.equal(d.spo2_avg, 95.7);
  assert.equal(d.spo2_low, 93.1);
  assert.equal(d.resp, 14.2);
  assert.ok(Math.abs(d.temp_dev - 0.2) < 1e-9);
  assert.equal(d.vo2max, 45.1);
  assert.equal(kvGet('cardio_fitness_level'), 'GOOD');

  assert.ok(db.prepare('SELECT COUNT(*) n FROM hr_minute').get().n >= 2);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM spo2_sample').get().n, 1);
  const sl = db.prepare('SELECT * FROM sleep').get();
  assert.equal(sl.date, Y);
  const sd = JSON.parse(sl.data);
  assert.equal(sd.minutesAsleep, 410);
  assert.equal(sd.stageMinutes.deep, 120);
  assert.equal(sd.stageMinutes.rem, 120);
  const ex = JSON.parse(db.prepare('SELECT data FROM exercise').get().data);
  assert.equal(ex.activeMin, 30);
  assert.equal(ex.distanceKm, 5.1);
  assert.equal(ex.avgHr, 151);

  assert.ok(syncStatus().every((s) => !s.last_error));
});

test('requests use the documented shapes', () => {
  // filters use snake_case data type names and only >= comparisons
  const filters = calls.filter((c) => c.filter).map((c) => c.filter);
  for (const f of filters) {
    assert.match(f, /^[a-z0-9_]+\.[a-z_.]+ >= "[0-9T:\-Z.]+"$/, f);
    assert.doesNotMatch(f.split(' ')[0], /-/, f);
  }
  assert.ok(filters.some((f) => f.startsWith('sleep.interval.civil_end_time >= ')));
  assert.ok(filters.some((f) => f.startsWith('daily_resting_heart_rate.date >= ')));
  assert.ok(filters.some((f) => f.startsWith('oxygen_saturation.sample_time.physical_time >= ')));

  const roll = calls.find((c) => c.path.endsWith('heart-rate/dataPoints:rollUp'));
  assert.equal(roll.method, 'POST');
  assert.equal(roll.body.windowSize, '60s');
  assert.ok(Date.parse(roll.body.range.endTime) - Date.parse(roll.body.range.startTime) <= 14 * 86400e3);

  const dr = calls.filter((c) => c.path.endsWith(':dailyRollUp'));
  assert.ok(dr.length > 0);
  for (const c of dr) {
    assert.equal(c.method, 'POST');
    assert.deepEqual(Object.keys(c.body.range.start), ['date', 'time']);
    assert.equal(c.body.windowSizeDays, 1);
  }
  // pagination followed the nextPageToken
  assert.equal(calls.filter((c) => c.path === '/dataTypes/daily-vo2-max/dataPoints').length, 2);
});

test('dashboard and trends compute from synced data', () => {
  const d = dashboard(Y);
  assert.equal(d.activity.steps, 8421);
  assert.equal(d.spo2.everReceived, true);
  assert.equal(d.spo2.avg, 95.7);
  assert.equal(d.sleep.asleepMin, 410);
  assert.ok(d.sleep.score > 0 && d.sleep.score <= 100);
  assert.equal(d.model.maxHr, Math.round(208 - 0.7 * 31));
  const t = trends(7, T);
  assert.equal(t.days.length, 7);
  assert.equal(t.days.find((x) => x.date === Y).steps, 8421);
});

test('a failing data type does not stop the others', async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('oxygen-saturation')) {
      return new Response(JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'region' } }), { status: 403 });
    }
    return orig(url, init);
  };
  const results = await syncNow();
  globalThis.fetch = orig;
  const bad = results.filter((r) => !r.ok).map((r) => r.type);
  assert.deepEqual(bad.sort(), ['daily-oxygen-saturation', 'oxygen-saturation']);
  assert.ok(syncStatus().find((s) => s.type === 'oxygen-saturation').last_error.includes('403'));
});
