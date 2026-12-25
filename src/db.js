import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

let db;

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
    -- one row per minute of heart rate (from the rollUp API, 60 s windows)
    CREATE TABLE IF NOT EXISTS hr_minute (
      ts INTEGER PRIMARY KEY, date TEXT NOT NULL, avg REAL, min REAL, max REAL);
    CREATE INDEX IF NOT EXISTS hr_minute_date ON hr_minute(date);
    -- steps per minute (rollUp 60 s; Google only returns minutes with steps). Used to tell stress from movement.
    CREATE TABLE IF NOT EXISTS steps_minute (ts INTEGER PRIMARY KEY, date TEXT NOT NULL, steps INTEGER);
    CREATE INDEX IF NOT EXISTS steps_minute_date ON steps_minute(date);
    -- logged strength sets (weight × reps × reps-in-reserve) → estimated 1RM
    CREATE TABLE IF NOT EXISTS lifts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, date TEXT NOT NULL, workout_id INTEGER,
      exercise TEXT NOT NULL, weight_kg REAL NOT NULL, reps INTEGER NOT NULL, rir INTEGER, e1rm REAL,
      hr_avg INTEGER, hr_max INTEGER);
    CREATE INDEX IF NOT EXISTS lifts_ex ON lifts(exercise, ts);
    -- find my band: moments the band was near the phone, with the phone's position (src/findband.js)
    CREATE TABLE IF NOT EXISTS band_seen (ts INTEGER NOT NULL, lat REAL, lon REAL, acc INTEGER, source TEXT NOT NULL, rssi INTEGER, PRIMARY KEY (ts, source));
    CREATE INDEX IF NOT EXISTS band_seen_ts ON band_seen(ts);
    -- raw SpO2 readings (1-minute resolution, only valid minutes are returned by Google)
    CREATE TABLE IF NOT EXISTS spo2_sample (ts INTEGER PRIMARY KEY, date TEXT NOT NULL, pct REAL);
    CREATE INDEX IF NOT EXISTS spo2_sample_date ON spo2_sample(date);
    -- one value per (civil date, metric key)
    CREATE TABLE IF NOT EXISTS daily (date TEXT, key TEXT, value REAL, PRIMARY KEY (date, key));
    CREATE TABLE IF NOT EXISTS sleep (
      id TEXT PRIMARY KEY, date TEXT NOT NULL, start_ts INTEGER, end_ts INTEGER,
      main INTEGER, data TEXT);
    CREATE INDEX IF NOT EXISTS sleep_date ON sleep(date);
    CREATE TABLE IF NOT EXISTS exercise (
      id TEXT PRIMARY KEY, date TEXT NOT NULL, start_ts INTEGER, end_ts INTEGER, data TEXT);
    CREATE INDEX IF NOT EXISTS exercise_date ON exercise(date);
    -- v2: "how do you feel" check-ins (1–5 scales)
    CREATE TABLE IF NOT EXISTS checkins (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, date TEXT NOT NULL, slot TEXT,
      energy INTEGER, mood INTEGER, stress INTEGER, soreness INTEGER, sleep_quality INTEGER,
      ill INTEGER DEFAULT 0, note TEXT);
    CREATE INDEX IF NOT EXISTS checkins_date ON checkins(date);
    -- v2: live heart rate straight from the band over Bluetooth (Heart Rate Profile)
    CREATE TABLE IF NOT EXISTS hr_live (ts INTEGER PRIMARY KEY, date TEXT NOT NULL, bpm INTEGER, rr TEXT);
    CREATE INDEX IF NOT EXISTS hr_live_date ON hr_live(date);
    -- v2: workout sessions started in the Live view
    CREATE TABLE IF NOT EXISTS workouts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, start_ts INTEGER NOT NULL, end_ts INTEGER,
      type TEXT, summary TEXT);
    -- v2: web push
    CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, p256dh TEXT, auth TEXT, created INTEGER);
    CREATE TABLE IF NOT EXISTS notif_log (key TEXT PRIMARY KEY, ts INTEGER);
    CREATE TABLE IF NOT EXISTS sync_status (
      type TEXT PRIMARY KEY, last_run INTEGER, last_ok INTEGER, last_error TEXT,
      last_count INTEGER, total_count INTEGER, since TEXT, sample TEXT);
  `);
  // v3: where an SpO₂ reading came from (NULL = the band via Google; 'oximeter' = Bluetooth; 'manual' = typed in)
  try { db.exec('ALTER TABLE spo2_sample ADD COLUMN source TEXT'); } catch { /* already there */ }
  try { db.exec('ALTER TABLE spo2_sample ADD COLUMN pr INTEGER'); } catch { /* already there */ }
  return db;
}

export const getDb = () => db;

export function kvGet(k, fallback = null) {
  const row = db.prepare('SELECT v FROM kv WHERE k = ?').get(k);
  if (!row) return fallback;
  try { return JSON.parse(row.v); } catch { return fallback; }
}

export function kvSet(k, v) {
  if (v === undefined || v === null) db.prepare('DELETE FROM kv WHERE k = ?').run(k);
  else db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, JSON.stringify(v));
}

export function tx(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

export function setDaily(date, key, value) {
  if (value === undefined || value === null || Number.isNaN(value)) return;
  db.prepare(`INSERT INTO daily (date, key, value) VALUES (?, ?, ?)
              ON CONFLICT(date, key) DO UPDATE SET value = excluded.value`).run(date, key, value);
}

export function getDailyRange(from, to) {
  // → { 'YYYY-MM-DD': { key: value } }
  const rows = db.prepare('SELECT date, key, value FROM daily WHERE date >= ? AND date <= ? ORDER BY date').all(from, to);
  const out = {};
  for (const r of rows) (out[r.date] ||= {})[r.key] = r.value;
  return out;
}
