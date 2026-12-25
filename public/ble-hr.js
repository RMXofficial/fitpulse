// Live heart rate straight from the band over Bluetooth (standard Heart Rate Profile, GATT 0x180D / 0x2A37).
// Fitbit Air: Google Health app → Connections → your device → "Share heart rate" → "Get started" first.
// Works in Chrome/Edge on Android, Windows, macOS, ChromeOS. Not available in iOS Safari.

export const bleSupported = () => typeof navigator !== 'undefined' && !!navigator.bluetooth;

/** Parse a Heart Rate Measurement characteristic value (Bluetooth spec). */
export function parseHeartRate(dv) {
  const flags = dv.getUint8(0);
  let i = 1;
  const bpm = flags & 0x01 ? dv.getUint16(i, true) : dv.getUint8(i);
  i += flags & 0x01 ? 2 : 1;
  const contact = flags & 0x04 ? !!(flags & 0x02) : null; // sensor contact, if supported
  if (flags & 0x08) i += 2; // energy expended present
  const rr = [];
  if (flags & 0x10) for (; i + 1 < dv.byteLength; i += 2) rr.push(Math.round((dv.getUint16(i, true) / 1024) * 1000)); // → ms
  return { bpm, rr, contact };
}

/** Rolling RMSSD (ms) over RR intervals from the last `windowMs`. */
export function rmssd(rrList) {
  if (rrList.length < 5) return null;
  let s = 0;
  for (let k = 1; k < rrList.length; k++) s += (rrList[k] - rrList[k - 1]) ** 2;
  return Math.sqrt(s / (rrList.length - 1));
}

export class HeartRateMonitor extends EventTarget {
  constructor({ post }) {
    super();
    this.post = post; // async (samples) => void
    this.device = null;
    this.state = 'idle'; // idle | connecting | connected | reconnecting | error
    this.buffer = [];
    this.rr = []; // [ts, ms]
    this.last = null;
    this.retries = 0;
    this.flushTimer = null;
    this.simTimer = null;
  }

  setState(state, detail) {
    this.state = state;
    this.dispatchEvent(new CustomEvent('state', { detail: { state, detail } }));
  }

  async connect() {
    if (!bleSupported()) throw new Error('This browser has no Web Bluetooth. Use Chrome on Android or a computer.');
    this.setState('connecting');
    // Reconnect to a band this site was already allowed to use, without the picker (Chrome supports getDevices()).
    const known = await this.knownDevice();
    if (known) {
      this.device = known;
      try {
        await Promise.race([this.openGatt(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 2500))]);
        this.device.addEventListener('gattserverdisconnected', () => this.onDisconnect());
        this.startFlushing();
        return;
      } catch { this.device = null; /* out of range or sharing off: fall back to the picker */ }
    }
    this.device = await navigator.bluetooth.requestDevice({ filters: [{ services: ['heart_rate'] }] });
    try { localStorage.setItem('fp_band', this.device.id); } catch { /* private mode */ }
    this.device.addEventListener('gattserverdisconnected', () => this.onDisconnect());
    await this.openGatt();
    this.startFlushing();
  }

  async knownDevice() {
    try {
      if (!navigator.bluetooth.getDevices) return null;
      const id = localStorage.getItem('fp_band');
      const list = await navigator.bluetooth.getDevices();
      return list.find((d) => d.id === id) || null;
    } catch { return null; }
  }

  async openGatt() {
    const server = await this.device.gatt.connect();
    const svc = await server.getPrimaryService('heart_rate');
    const ch = await svc.getCharacteristic('heart_rate_measurement');
    ch.addEventListener('characteristicvaluechanged', (e) => this.onValue(parseHeartRate(e.target.value)));
    await ch.startNotifications();
    this.retries = 0;
    this.setState('connected', this.device.name || 'Heart-rate sensor');
  }

  onValue({ bpm, rr }) {
    if (!bpm) return;
    const ts = Date.now();
    this.last = { ts, bpm };
    this.buffer.push(rr.length ? [ts, bpm, rr] : [ts, bpm]);
    for (const x of rr) this.rr.push([ts, x]);
    this.rr = this.rr.filter(([t]) => ts - t < 150000); // 2.5 min of beats: enough for DFA-α1
    const recent = this.rr.filter(([t]) => ts - t < 60000).map((x) => x[1]);
    this.dispatchEvent(new CustomEvent('hr', { detail: { ts, bpm, rmssd: rmssd(recent), rrCount: rr.length } }));
  }

  async onDisconnect() {
    if (this.state === 'idle') return;
    this.setState('reconnecting');
    while (this.device && this.state === 'reconnecting' && this.retries < 8) {
      await new Promise((r) => setTimeout(r, Math.min(30000, 1000 * 2 ** this.retries++)));
      try { await this.openGatt(); return; } catch { /* keep trying */ }
    }
    if (this.state === 'reconnecting') this.setState('error', 'Lost the band. Is "Share heart rate" still on?');
  }

  startFlushing() {
    clearInterval(this.flushTimer);
    this.flushTimer = setInterval(() => this.flush(), 5000);
  }

  async flush() {
    if (!this.buffer.length) return;
    const batch = this.buffer.splice(0);
    try { await this.post(batch); } catch { this.buffer.unshift(...batch.slice(-500)); }
  }

  disconnect() {
    this.setState('idle');
    clearInterval(this.flushTimer);
    clearInterval(this.simTimer);
    this.flush();
    try { this.device?.gatt?.disconnect(); } catch { /* ignore */ }
    this.device = null;
  }

  /** Demo only: a realistic workout HR curve (warm-up → intervals → cool-down), 1 sample/s. */
  simulate(restHr = 62) {
    this.setState('connected', 'Simulated sensor (demo)');
    const t0 = Date.now();
    let rrPrev = 60000 / restHr;
    this.simTimer = setInterval(() => {
      const min = (Date.now() - t0) / 60000 * 10; // 10x speed: 1 real minute = 10 simulated minutes
      const phase = min < 8 ? 95 + min * 5 : min < 40 ? (Math.floor(min / 4) % 2 ? 128 : 165) : Math.max(90, 160 - (min - 40) * 6);
      const bpm = Math.round(phase + (Math.random() - 0.5) * 6);
      const rr = Math.round(60000 / bpm + (Math.random() - 0.5) * 20);
      rrPrev = rr;
      this.onValue({ bpm, rr: [rrPrev] });
    }, 1000);
    this.startFlushing();
  }
}
