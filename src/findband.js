// Find my band. The band can't run our code or reach other people's phones, so we collect every moment we
// KNOW it was near the phone, together with where the phone was at that moment:
//   ble       FitPulse had a Bluetooth link to the band (it is within ~10–30 m of the phone)
//   ble-lost  that link dropped without Stop: the best clue for "left it behind" — the band is near this spot
//   finder    the hot/cold search picked up its signal
//   sync      the band synced to Google through the phone (Google's lastSyncTime; no position of its own)
//   phone     just the phone's position while FitPulse was open (used to place 'sync' moments)
import { getDb } from './db.js';

export const SOURCES = ['ble', 'ble-lost', 'finder', 'sync', 'phone'];
const BAND_SOURCES = ['ble', 'ble-lost', 'finder', 'sync'];
const MATCH_MS = 20 * 60000;       // a phone fix within ±20 min of a Google sync places that sync
const KEEP_MS = 30 * 86400e3;
export const DEFAULT_ALERT_H = 3;

const ok = (v, lo, hi) => Number.isFinite(v) && v >= lo && v <= hi;

/** Store one sighting. Returns false when the input is unusable. */
export function recordSeen({ ts, lat, lon, acc, source, rssi } = {}, now = Date.now()) {
  if (!SOURCES.includes(source)) return false;
  if (!ok(ts, now - 7 * 86400e3, now + 60e3)) return false;
  const hasPos = ok(lat, -90, 90) && ok(lon, -180, 180);
  if (source === 'phone' && !hasPos) return false;
  getDb().prepare(`INSERT INTO band_seen (ts, lat, lon, acc, source, rssi) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(ts, source) DO UPDATE SET lat=coalesce(excluded.lat, lat), lon=coalesce(excluded.lon, lon), acc=coalesce(excluded.acc, acc), rssi=coalesce(excluded.rssi, rssi)`)
    .run(Math.round(ts), hasPos ? +lat.toFixed(6) : null, hasPos ? +lon.toFixed(6) : null,
      hasPos && ok(acc, 0, 100000) ? Math.round(acc) : null, source, ok(rssi, -127, 20) ? Math.round(rssi) : null);
  return true;
}

/** Called after every Google sync with the paired-device list. */
export function recordGoogleSync(devices, now = Date.now()) {
  for (const d of devices || []) {
    const t = Date.parse(d.lastSyncTime);
    if (Number.isFinite(t) && t <= now + 60e3) recordSeen({ ts: t, source: 'sync' }, now);
  }
}

export function cleanupSeen(now = Date.now()) {
  getDb().prepare('DELETE FROM band_seen WHERE ts < ?').run(now - KEEP_MS);
}

const R = 6371000, rad = (d) => (d * Math.PI) / 180;
export function distanceM(a, b) {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Where was the phone around `ts`? The closest-in-time fix within ±20 min, preferring accurate ones. */
function phoneNear(ts) {
  const rows = getDb().prepare(`SELECT ts, lat, lon, acc FROM band_seen WHERE lat IS NOT NULL AND ts BETWEEN ? AND ? ORDER BY abs(ts - ?) LIMIT 5`)
    .all(ts - MATCH_MS, ts + MATCH_MS, ts);
  return rows.sort((a, b) => (Math.abs(a.ts - ts) + (a.acc || 50) * 2000) - (Math.abs(b.ts - ts) + (b.acc || 50) * 2000))[0] || null;
}

/** Everything the Find-band screen needs. */
export function bandStatus(devices = [], { now = Date.now(), alertHours = DEFAULT_ALERT_H } = {}) {
  const db = getDb();
  const device = devices.find((d) => /air|tracker/i.test(`${d.version} ${d.type}`)) || devices[0] || null;
  const rows = db.prepare(`SELECT * FROM band_seen WHERE ts >= ? ORDER BY ts DESC LIMIT 400`).all(now - KEEP_MS);
  const band = rows.filter((r) => BAND_SOURCES.includes(r.source));
  const googleSync = device ? Date.parse(device.lastSyncTime) || null : null;
  const lastContact = Math.max(band[0]?.ts || 0, googleSync || 0) || null;

  // places: band events with their own position, and Google syncs placed by a nearby phone fix
  const places = [];
  for (const r of band) {
    if (r.lat != null) places.push({ ts: r.ts, lat: r.lat, lon: r.lon, acc: r.acc, source: r.source, rssi: r.rssi, offsetMin: 0 });
    else if (r.source === 'sync') {
      const p = phoneNear(r.ts);
      if (p) places.push({ ts: r.ts, lat: p.lat, lon: p.lon, acc: p.acc, source: 'sync', offsetMin: Math.round((p.ts - r.ts) / 60000) });
    }
    if (places.length >= 60) break;
  }
  // the trail: drop repeats at the same spot so the list shows movements, not 40 rows of "home"
  const trail = [];
  for (const p of places) {
    const prev = trail.at(-1);
    if (prev && distanceM(prev, p) < Math.max(60, (prev.acc || 0) + (p.acc || 0))) { prev.firstTs = p.ts; prev.count++; continue; }
    trail.push({ ...p, firstTs: p.ts, count: 1 });
    if (trail.length >= 15) break;
  }
  const last = trail[0] || null;
  const quality = !last ? null
    : last.source === 'sync' ? (Math.abs(last.offsetMin) <= 5 ? 'good' : 'rough')
    : last.source === 'ble-lost' ? 'good' : 'exact';

  const silentMin = lastContact ? Math.round((now - lastContact) / 60000) : null;
  const battery = device?.battery ?? null;
  const lostLink = band[0]?.source === 'ble-lost' && (!googleSync || googleSync < band[0].ts);
  return {
    device: device && { version: device.version, battery, batteryStatus: device.batteryStatus, lastSyncTime: googleSync },
    lastContact, silentMin,
    missing: silentMin != null && silentMin >= alertHours * 60,
    lostLink,
    likelyFlat: battery != null && battery <= 10,
    last, quality, trail,
    phoneFixes: rows.filter((r) => r.source === 'phone').length,
    alertHours,
  };
}

/** Push text when the band has gone quiet (pure; `quiet` = the user's night window). */
export function bandAlert(st, { enabled = true, quiet = false } = {}) {
  if (!enabled || quiet || !st?.missing || !st.lastContact) return null;
  if (st.silentMin > 48 * 60) return null; // after two days stop nagging; the screen still shows it
  const h = Math.floor(st.silentMin / 60);
  const where = st.last ? ` Last seen ${st.last.source === 'ble-lost' ? 'where the Bluetooth link dropped' : 'near your phone'} at ${new Date(st.last.ts).toTimeString().slice(0, 5)}.` : '';
  return {
    key: `band-${st.lastContact}`,
    title: 'Where is your Fitbit?',
    body: `It hasn't synced for ${h} h${st.likelyFlat ? ` (battery was ${st.device.battery} %, it may just be flat)` : ''}.${where}`,
    url: '/#/band',
  };
}
