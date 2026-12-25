// SpO₂ from a Bluetooth fingertip pulse oximeter (the Fitbit Air does not give SpO₂ in every country).
// Supported:
//  • the standard Bluetooth Pulse Oximeter Service (PLX, 0x1822): continuous (0x2A5F) and spot-check (0x2A5E)
//  • the "BerryMed" serial protocol many cheap BLE oximeters use (service 49535343-fe7d-…) — experimental
// Chrome on Android or a computer only (no Web Bluetooth on iPhone). Any other oximeter: type the reading in by hand.

const PLX = 0x1822, PLX_CONT = 0x2a5f, PLX_SPOT = 0x2a5e;
const BERRY = '49535343-fe7d-4ae5-8fa9-9fafd205e455';
const BERRY_RX = '49535343-1e4d-4bd9-ba61-23c647249616';

/** IEEE-11073 16-bit SFLOAT → number (null for NaN/NRes/±INF). */
export function sfloat(raw) {
  if ([0x07ff, 0x0800, 0x07fe, 0x0802, 0x0801].includes(raw)) return null;
  let m = raw & 0x0fff;
  let e = raw >> 12;
  if (m >= 0x0800) m -= 0x1000;
  if (e >= 0x8) e -= 0x10;
  return Math.round(m * 10 ** e * 1e4) / 1e4; // avoid 96.89999…
}

/** PLX continuous or spot-check measurement: flags, SpO2 (SFLOAT), pulse rate (SFLOAT), … */
export function parsePlx(dv) {
  if (dv.byteLength < 5) return null;
  const spo2 = sfloat(dv.getUint16(1, true)), pr = sfloat(dv.getUint16(3, true));
  return spo2 == null ? null : { spo2, pr };
}

/**
 * BerryMed protocol: 5-byte packets, the first byte has bit 7 set (sync), the others don't.
 * byte2 bit6 = pulse-rate bit 7, byte3 = pulse-rate bits 0–6, byte4 = SpO₂ (127 = no finger / invalid).
 */
export function parseBerry(bytes, carry = []) {
  const buf = [...carry, ...bytes];
  const out = [];
  let i = 0;
  while (i + 5 <= buf.length) {
    if (!(buf[i] & 0x80)) { i++; continue; }
    const p = buf.slice(i, i + 5);
    if (p.slice(1).some((b) => b & 0x80)) { i++; continue; }
    const pr = ((p[2] & 0x40) << 1) | (p[3] & 0x7f);
    const spo2 = p[4];
    if (spo2 >= 50 && spo2 <= 100 && pr > 25 && pr < 250) out.push({ spo2, pr });
    i += 5;
  }
  return { readings: out, rest: buf.slice(i) };
}

export class Oximeter extends EventTarget {
  constructor() {
    super();
    this.state = 'idle';
    this.device = null;
    this.readings = []; // [ts, spo2, pr] since connect
    this.carry = [];
  }

  setState(s, detail) { this.state = s; this.dispatchEvent(new CustomEvent('state', { detail: { state: s, detail } })); }

  async connect() {
    if (!navigator.bluetooth) throw new Error('This browser has no Bluetooth access. Use Chrome on Android, or type the reading in.');
    this.setState('connecting');
    this.device = await navigator.bluetooth.requestDevice({
      filters: [{ services: [PLX] }, { services: [BERRY] }, { namePrefix: 'Berry' }, { namePrefix: 'BerryMed' }],
      optionalServices: [PLX, BERRY],
    });
    this.device.addEventListener('gattserverdisconnected', () => { if (this.state !== 'idle') this.setState('idle', 'Oximeter disconnected'); });
    const server = await this.device.gatt.connect();
    let ok = false;
    try {
      const svc = await server.getPrimaryService(PLX);
      for (const id of [PLX_CONT, PLX_SPOT]) {
        try {
          const ch = await svc.getCharacteristic(id);
          ch.addEventListener('characteristicvaluechanged', (e) => { const r = parsePlx(e.target.value); if (r) this.onReading(r); });
          await ch.startNotifications(); // also subscribes to indications (spot-check uses those)
          ok = true;
        } catch { /* characteristic not offered */ }
      }
    } catch { /* not a PLX device */ }
    if (!ok) {
      const svc = await server.getPrimaryService(BERRY);
      const ch = await svc.getCharacteristic(BERRY_RX);
      ch.addEventListener('characteristicvaluechanged', (e) => {
        const { readings, rest } = parseBerry(new Uint8Array(e.target.value.buffer), this.carry);
        this.carry = rest.slice(-10);
        for (const r of readings) this.onReading(r);
      });
      await ch.startNotifications();
    }
    this.setState('connected', this.device.name || 'Pulse oximeter');
  }

  onReading({ spo2, pr }) {
    const ts = Date.now();
    this.readings.push([ts, Math.round(spo2 * 10) / 10, pr == null ? null : Math.round(pr)]);
    if (this.readings.length > 3600) this.readings.shift();
    this.dispatchEvent(new CustomEvent('reading', { detail: { ts, spo2, pr } }));
  }

  /** Median SpO₂ of the last `sec` seconds — a steadier number than any single reading. */
  stable(sec = 20) {
    const now = Date.now();
    const v = this.readings.filter(([t]) => now - t < sec * 1000).map((r) => r[1]).sort((a, b) => a - b);
    return v.length >= 5 ? v[v.length >> 1] : null;
  }

  disconnect() {
    clearInterval(this.sim);
    this.setState('idle');
    try { this.device?.gatt?.disconnect(); } catch { /* ignore */ }
    this.device = null;
  }

  /** Demo only. */
  simulate() {
    this.setState('connected', 'Simulated oximeter (demo)');
    clearInterval(this.sim);
    this.sim = setInterval(() => this.onReading({ spo2: 96 + Math.round((Math.random() - 0.4) * 2), pr: 64 + Math.round(Math.random() * 4) }), 1000);
  }
}
