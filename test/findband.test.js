// Find my band (src/findband.js).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

process.env.ENV_FILE = '/nonexistent';
process.env.APP_SECRET = 'test-secret-0123456789';
process.env.DEMO = '1';

const { openDb, getDb } = await import('../src/db.js');
const { recordSeen, recordGoogleSync, bandStatus, bandAlert, distanceM } = await import('../src/findband.js');
const { rssiToMeters, warmth } = await import('../public/findband.js');

before(() => openDb(':memory:'));
const H = 3600e3, NOW = Date.UTC(2026, 10, 26, 14, 0);
const home = { lat: 48.2061, lon: 16.3316 }, gym = { lat: 48.2030, lon: 16.3440 };

test('rejects bad sightings', () => {
  assert.equal(recordSeen({ ts: NOW, source: 'nope' }, NOW), false);
  assert.equal(recordSeen({ ts: NOW - 30 * 86400e3, source: 'ble' }, NOW), false); // too old
  assert.equal(recordSeen({ ts: NOW, source: 'phone' }, NOW), false);              // phone fix needs a position
  assert.equal(recordSeen({ ts: NOW, source: 'ble', lat: 200, lon: 0 }, NOW), true); // stored, position dropped
  assert.equal(getDb().prepare("SELECT lat FROM band_seen WHERE source='ble'").get().lat, null);
  getDb().exec('DELETE FROM band_seen');
});

test('a Google sync is placed by the phone fix closest in time', () => {
  recordSeen({ ts: NOW - 5 * H, ...gym, acc: 10, source: 'phone' }, NOW);
  recordSeen({ ts: NOW - 2 * H - 3 * 60000, ...home, acc: 15, source: 'phone' }, NOW);
  const devices = [{ version: 'Fitbit Air', type: 'TRACKER', battery: 40, lastSyncTime: new Date(NOW - 2 * H).toISOString() }];
  recordGoogleSync(devices, NOW);
  const st = bandStatus(devices, { now: NOW, alertHours: 3 });
  assert.equal(st.silentMin, 120);
  assert.equal(st.missing, false);
  assert.equal(st.last.source, 'sync');
  assert.ok(distanceM(st.last, home) < 1);
  assert.equal(st.last.offsetMin, -3);
  assert.equal(st.quality, 'good');
  const later = bandStatus(devices, { now: NOW + 2 * H, alertHours: 3 });
  assert.equal(later.missing, true);
  const a = bandAlert(later);
  assert.match(a.body, /hasn't synced for 4 h/);
  assert.equal(a.url, '/#/band');
  assert.equal(bandAlert(later, { quiet: true }), null);
  assert.equal(bandAlert(later, { enabled: false }), null);
});

test('a dropped Bluetooth link wins and flags lostLink', () => {
  const devices = [{ version: 'Fitbit Air', battery: 8, lastSyncTime: new Date(NOW - 2 * H).toISOString() }];
  recordSeen({ ts: NOW - 60 * 60000, ...gym, acc: 8, source: 'ble' }, NOW);
  recordSeen({ ts: NOW - 50 * 60000, lat: gym.lat + 0.0001, lon: gym.lon, acc: 8, source: 'ble-lost' }, NOW);
  const st = bandStatus(devices, { now: NOW });
  assert.equal(st.lostLink, true);
  assert.equal(st.last.source, 'ble-lost');
  assert.equal(st.trail[0].count, 2); // ble + ble-lost at the same spot merge into one row
  assert.equal(st.likelyFlat, true);
});

test('signal strength helpers', () => {
  assert.equal(rssiToMeters(-62), 1);
  assert.ok(rssiToMeters(-86) > 8 && rssiToMeters(-86) < 12);
  assert.equal(warmth(-45), 100);
  assert.equal(warmth(-100), 0);
});
