// Fills the database with ~60 days of realistic fake data so the UI can be tried without Google.
import { getDb, kvSet, setDaily, tx } from './db.js';
import { addDays, dayStart, localDate, today } from './time.js';

const TZ = 'Europe/Berlin';

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

export function seedDemo(days = 60) {
  const db = getDb();
  if (db.prepare('SELECT COUNT(*) n FROM hr_minute').get().n > 0) return false;
  const r = rng(42);
  const gauss = () => (r() + r() + r() + r() - 2) * 0.87;
  kvSet('tz', TZ);
  kvSet('profile_age', 30);
  kvSet('cardio_fitness_level', 'GOOD');
  kvSet('devices', [{ name: 'users/me/pairedDevices/demo', type: 'TRACKER', version: 'Fitbit Air', battery: 64, batteryStatus: 'MEDIUM', lastSyncTime: new Date(Date.now() - 9 * 60000).toISOString() }]);

  // find my band: a few places (made-up places: home + a gym), Google syncs placed by phone fixes, one dropped link
  const insSeen = db.prepare('INSERT OR REPLACE INTO band_seen (ts, lat, lon, acc, source, rssi) VALUES (?, ?, ?, ?, ?, ?)');
  const nowD = Date.now(), H = 3600e3;
  for (let k = 0; k < 30; k++) {
    const t = nowD - 9 * 60000 - k * 40 * 60000;
    insSeen.run(t, null, null, null, 'sync', null);
    insSeen.run(t + 90e3, 48.20612 + gauss() * 0.00005, 16.33158 + gauss() * 0.00005, 12, 'phone', null);
  }
  insSeen.run(nowD - 26 * H, 48.20303, 16.34402, 8, 'ble', null);
  insSeen.run(nowD - 25.2 * H, 48.20311, 16.34391, 9, 'ble-lost', null);
  insSeen.run(nowD - 24.9 * H, 48.20307, 16.34398, 6, 'finder', -61);
  const insHr = db.prepare('INSERT OR REPLACE INTO hr_minute (ts, date, avg, min, max) VALUES (?, ?, ?, ?, ?)');
  const insSpo2 = db.prepare('INSERT OR REPLACE INTO spo2_sample (ts, date, pct) VALUES (?, ?, ?)');
  const insSleep = db.prepare('INSERT OR REPLACE INTO sleep (id, date, start_ts, end_ts, main, data) VALUES (?, ?, ?, ?, ?, ?)');
  const insEx = db.prepare('INSERT OR REPLACE INTO exercise (id, date, start_ts, end_ts, data) VALUES (?, ?, ?, ?, ?)');
  const insSteps = db.prepare('INSERT OR REPLACE INTO steps_minute (ts, date, steps) VALUES (?, ?, ?)');

  const end = today(TZ);
  const now = Date.now();
  let fitness = 0;
  tx(() => {
    for (let i = days - 1; i >= 0; i--) {
      const date = addDays(end, -i);
      const midnight = dayStart(date, TZ);
      const dow = new Date(date + 'T12:00:00Z').getUTCDay();
      const workout = dow === 1 || dow === 3 || dow === 6 || r() < 0.15;
      const badNight = r() < 0.15;
      fitness += 0.02;

      // --- sleep (ends this morning) ---
      const bed = midnight - Math.round(60 + gauss() * 35) * 60000;          // ~23:00
      const sleepLen = Math.round((badNight ? 5.6 : 7.3 + gauss() * 0.5) * 60) * 60000;
      const wake = bed + sleepLen;
      const stages = [];
      let t = bed + Math.round(8 + r() * 10) * 60000;
      stages.push({ s: bed, e: t, t: 'awake' });
      let cycle = 0;
      while (t < wake - 10 * 60000) {
        const seq = [['light', 25], ['deep', cycle < 2 ? 35 : 12], ['light', 15], ['rem', 12 + cycle * 7]];
        for (const [type, base] of seq) {
          const len = Math.max(4, base + gauss() * 6) * 60000;
          const e = Math.min(t + len, wake);
          if (e > t) stages.push({ s: t, e, t: type });
          t = e;
          if (r() < 0.25 && t < wake - 5 * 60000) { const a = t + (2 + r() * 5) * 60000; stages.push({ s: t, e: a, t: 'awake' }); t = a; }
          if (t >= wake) break;
        }
        cycle++;
      }
      const sm = { deep: 0, light: 0, rem: 0, awake: 0, asleep: 0, restless: 0 };
      for (const x of stages) sm[x.t] += (x.e - x.s) / 60000;
      const asleep = sm.deep + sm.light + sm.rem;
      insSleep.run(`demo-sleep-${date}`, date, bed, wake, 1, JSON.stringify({
        type: 'STAGES', nap: false, minutesAsleep: Math.round(asleep), minutesAwake: Math.round(sm.awake),
        minutesInSleepPeriod: Math.round((wake - bed) / 60000), minutesToFallAsleep: 0,
        stageMinutes: sm, stages, awakenings: stages.filter((x) => x.t === 'awake').length - 1,
      }));

      // --- daily vitals ---
      const stress = badNight ? 1 : 0;
      const rhr = Math.round(58 - fitness * 0.8 + stress * 3 + gauss() * 1.5);
      const hrv = Math.max(18, 52 + fitness * 1.5 - stress * 12 + gauss() * 6);
      setDaily(date, 'rhr', rhr);
      setDaily(date, 'hrv', hrv);
      setDaily(date, 'hrv_deep', hrv * 1.15);
      setDaily(date, 'resp', 14.6 + stress * 0.6 + gauss() * 0.4);
      setDaily(date, 'temp_dev', gauss() * 0.25 + stress * 0.2);
      setDaily(date, 'vo2max', 44 + fitness * 0.6 + gauss() * 0.3);

      // --- SpO2 samples during sleep ---
      const spo2 = [];
      for (let s = bed + 30 * 60000; s < wake; s += 60000) {
        if (r() < 0.35) continue; // invalid minutes are removed by Google
        const v = Math.min(100, 96 + gauss() * 1.2 - (r() < 0.01 ? 4 : 0));
        spo2.push(v);
        insSpo2.run(s, date, Math.round(v * 10) / 10);
      }
      spo2.sort((a, b) => a - b);
      setDaily(date, 'spo2_avg', spo2.reduce((a, b) => a + b, 0) / spo2.length);
      setDaily(date, 'spo2_low', spo2[Math.floor(spo2.length * 0.05)]);
      setDaily(date, 'spo2_high', spo2[Math.floor(spo2.length * 0.95)]);

      // --- heart rate per minute ---
      const exStart = midnight + Math.round((17.5 + r()) * 60) * 60000;
      const exLen = Math.round(40 + r() * 35) * 60000;
      let steps = 0, azmFat = 0, azmCardio = 0, azmPeak = 0;
      // a stressful stretch on some days (meeting, deadline): HR up while sitting still
      const tense = r() < (badNight ? 0.8 : 0.45);
      const tenseFrom = midnight + Math.round((9.5 + r() * 6) * 60) * 60000, tenseLen = Math.round(25 + r() * 70) * 60000;
      let walking = 0;
      for (let m = 0; m < 1440; m++) {
        const ts = midnight + m * 60000;
        if (ts > now) break;
        if (r() < 0.03) continue; // gaps (band off / charging)
        const inSleep = ts >= bed && ts < wake || ts >= bed + 86400e3;
        let hr;
        if (ts < wake) hr = rhr - 4 + Math.sin(m / 40) * 3 + gauss() * 2;
        else if (ts > midnight + 23 * 3600e3) hr = rhr + 2 + gauss() * 2;
        else if (workout && ts >= exStart && ts < exStart + exLen) {
          const p = (ts - exStart) / exLen;
          hr = 120 + 45 * Math.sin(Math.PI * Math.min(1, p * 1.3)) + gauss() * 5;
          steps += 150;
          insSteps.run(ts, date, 150);
        } else {
          // walks come in bouts of several minutes; most of the day is sitting
          if (walking > 0) walking--; else if (r() < 0.012) walking = 3 + Math.floor(r() * 12);
          const fidget = !walking && r() < 0.08;
          const st = walking ? 95 : fidget ? 6 : 0;
          const tenseNow = tense && ts >= tenseFrom && ts < tenseFrom + tenseLen;
          hr = rhr + 9 + (badNight ? 3 : 0) + (walking ? 30 : 0) + (tenseNow ? 13 + gauss() * 3 : 0) + gauss() * 3;
          steps += st;
          if (st) insSteps.run(ts, date, st);
        }
        if (inSleep && ts < wake) hr = Math.min(hr, rhr + 4);
        hr = Math.round(hr);
        insHr.run(ts, date, hr, hr - 3 - Math.round(r() * 3), hr + 3 + Math.round(r() * 4));
        if (hr >= 125 && hr < 145) azmFat++; else if (hr >= 145 && hr < 165) azmCardio++; else if (hr >= 165) azmPeak++;
      }
      setDaily(date, 'steps', steps);
      setDaily(date, 'distance_m', steps * 0.76);
      setDaily(date, 'floors', Math.round(4 + r() * 10));
      setDaily(date, 'calories', 1850 + steps * 0.045 + (workout ? 380 : 0));
      setDaily(date, 'azm_fat', azmFat);
      setDaily(date, 'azm_cardio', azmCardio);
      setDaily(date, 'azm_peak', azmPeak);
      setDaily(date, 'azm', azmFat + 2 * (azmCardio + azmPeak));

      // --- v2: check-ins (worse after bad nights) and strength sessions from the Live view ---
      const insCi = db.prepare(`INSERT INTO checkins (ts, date, slot, energy, mood, stress, soreness, sleep_quality, ill, note)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)`);
      const lvl = (base) => Math.max(1, Math.min(5, Math.round(base + gauss() * 0.7)));
      [['morning', 9 * 60 + 10], ['midday', 14 * 60 + 5], ['evening', 20 * 60 + 15]].forEach(([slot, min], k) => {
        const ts = midnight + min * 60000;
        if (ts > now || (i === 0 && k > 0)) return; // leave today's later slots open
        if (r() < 0.15) return; // some skipped check-ins
        insCi.run(ts, date, slot, lvl(badNight ? 2.3 : 3.8), lvl(badNight ? 2.8 : 3.9), lvl(badNight ? 3.4 : 2.3),
          lvl(dow === 2 || dow === 4 ? 3.2 : 1.8), slot === 'morning' ? lvl(badNight ? 2 : 4) : null);
      });
      if ((dow === 1 || dow === 3) && exStart + exLen < now) {
        // strength sets: bench on Mondays, squat on Wednesdays, slowly getting stronger
        const ex = dow === 1 ? ['Bench press', 72.5] : ['Squat', 95];
        const w = Math.round((ex[1] + (days - i) * 0.12) / 2.5) * 2.5;
        const insLift = db.prepare(`INSERT INTO lifts (ts, date, exercise, weight_kg, reps, rir, e1rm, hr_avg, hr_max) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        for (let k = 0; k < 4; k++) {
          const reps = 5, rir = k === 3 ? 1 : 2, eff = reps + rir;
          const e = Math.round(((w * (1 + eff / 30)) + (w * 36) / (37 - eff)) / 2 * 10) / 10;
          insLift.run(exStart + (8 + k * 4) * 60000, date, ex[0], w, reps, rir, e, 128 + k * 3, 152 + k * 4);
        }
        const s = { minutes: Math.round(exLen / 60000), loadGained: 9.5, avgHr: 138, maxHr: 171, zoneMinutes: [8, 12, 14, 10, 3] };
        db.prepare("INSERT INTO workouts (date, start_ts, end_ts, type, summary) VALUES (?, ?, ?, 'strength', ?)").run(date, exStart, exStart + exLen, JSON.stringify(s));
      }

      if (workout && exStart + exLen < now) {
        insEx.run(`demo-ex-${date}`, date, exStart, exStart + exLen, JSON.stringify({
          type: dow === 6 ? 'HIKING' : 'RUNNING', name: dow === 6 ? 'Hike' : 'Run',
          activeMin: exLen / 60000, calories: Math.round(exLen / 60000 * 10.5), avgHr: 148,
          distanceKm: Math.round(exLen / 60000 * 0.16 * 100) / 100, steps: Math.round(exLen / 60000 * 150), azm: Math.round(exLen / 60000 * 1.6),
        }));
      }
    }
  });
  kvSet('last_sync', { at: Date.now(), ms: 0, ok: 1, failed: [] });
  db.prepare("INSERT OR REPLACE INTO sync_status (type, last_run, last_ok, last_count, total_count, since) VALUES ('demo', ?, ?, ?, ?, ?)")
    .run(Date.now(), Date.now(), days, days, addDays(end, -days + 1));
  return true;
}

export { localDate };
