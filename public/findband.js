// Find my band, phone side.
//  • where(): the phone's position (only prompts when called from a tap)
//  • BandFinder: hot/cold search. Uses the band's Bluetooth signal strength (RSSI) when the browser gives it
//    (watchAdvertisements in Chrome, requestLEScan in Bluefy/Chrome with the experimental flag); otherwise it
//    keeps trying to connect and tells you "in range / out of range" (~10–30 m).
//  • BandGuard: holds a Bluetooth link while the app is open and raises an alarm when it drops (left behind).
// Fitbit Air must have "Share heart rate" on, ideally "Always visible", or it isn't discoverable at all.

const FILTERS = [{ services: ['heart_rate'] }, { namePrefix: 'Fitbit' }];

// ---------- location ----------
export async function geoAllowed() {
  try { if (localStorage.getItem('fp_geo_ok') === '1') return true; } catch { /* private mode */ }
  try { return (await navigator.permissions.query({ name: 'geolocation' })).state === 'granted'; } catch { return false; }
}

/** Current position {lat, lon, acc, ts} or null. Set `ask` only inside a tap handler. */
export async function where({ ask = false, maxAgeMs = 60000, timeoutMs = 12000 } = {}) {
  if (!navigator.geolocation || (!ask && !(await geoAllowed()))) return null;
  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition((p) => {
      try { localStorage.setItem('fp_geo_ok', '1'); } catch { /* ignore */ }
      resolve({ lat: p.coords.latitude, lon: p.coords.longitude, acc: Math.round(p.coords.accuracy), ts: p.timestamp || Date.now() });
    }, () => resolve(null), { enableHighAccuracy: true, maximumAge: maxAgeMs, timeout: timeoutMs });
  });
}

// ---------- the band as a Bluetooth device ----------
export async function knownBand() {
  try {
    if (!navigator.bluetooth?.getDevices) return null;
    const id = localStorage.getItem('fp_band');
    const list = await navigator.bluetooth.getDevices();
    return list.find((d) => d.id === id) || list.find((d) => /fitbit/i.test(d.name || '')) || null;
  } catch { return null; }
}

/** The band: the remembered one, or the picker (needs a tap). */
export async function pickBand({ ask = true } = {}) {
  const known = await knownBand();
  if (known || !ask) return known;
  if (!navigator.bluetooth) throw new Error('This browser has no Bluetooth. On iPhone use the Bluefy browser; on Android use Chrome.');
  const d = await navigator.bluetooth.requestDevice({ filters: FILTERS, optionalServices: ['heart_rate'] });
  try { localStorage.setItem('fp_band', d.id); } catch { /* ignore */ }
  return d;
}

const timeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

/** Rough distance from signal strength: log-distance path loss, -62 dBm at 1 m, n = 2.4 (indoors, body in the way). */
export function rssiToMeters(rssi, at1m = -62, n = 2.4) {
  if (!Number.isFinite(rssi)) return null;
  const d = 10 ** ((at1m - rssi) / (10 * n));
  return d < 1 ? Math.round(d * 10) / 10 : Math.round(d);
}
/** 0 (barely heard) … 100 (touching). */
export const warmth = (rssi) => (Number.isFinite(rssi) ? Math.max(0, Math.min(100, Math.round(((rssi + 98) / 53) * 100))) : 0);
export function warmthLabel(w) {
  return w >= 85 ? 'Right here — under 1 m' : w >= 65 ? 'Very close' : w >= 45 ? 'Close — keep going' : w >= 25 ? 'Getting warmer' : 'Far — the signal is weak';
}

// ---------- sound ----------
export class Beeper {
  constructor() {
    try { this.ctx = new (window.AudioContext || window.webkitAudioContext)(); this.ctx.resume?.(); } catch { this.ctx = null; }
  }
  beep(freq = 880, ms = 90, vol = 0.4) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime, o = this.ctx.createOscillator(), g = this.ctx.createGain();
    o.type = 'square'; o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(vol, t + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t + ms / 1000);
    o.connect(g).connect(this.ctx.destination); o.start(t); o.stop(t + ms / 1000 + 0.05);
  }
  close() { try { this.ctx?.close(); } catch { /* ignore */ } }
}

// ---------- hot/cold search ----------
export class BandFinder extends EventTarget {
  constructor({ sound = true } = {}) { super(); this.sound = sound; }

  async start(device) {
    this.device = device;
    this.running = true;
    this.hits = []; // [ts, rssi]
    this.beeper = new Beeper();
    try { this.lock = await navigator.wakeLock?.request('screen'); } catch { /* fine */ }
    if (device.watchAdvertisements) {
      try {
        this._onAdv = (e) => this.onRssi(e.rssi, e.txPower);
        device.addEventListener('advertisementreceived', this._onAdv);
        await device.watchAdvertisements();
        this.mode = 'rssi';
      } catch { device.removeEventListener('advertisementreceived', this._onAdv); this.mode = null; }
    }
    if (!this.mode && navigator.bluetooth.requestLEScan) {
      try {
        this.scan = await navigator.bluetooth.requestLEScan({ filters: FILTERS, keepRepeatedDevices: true });
        this._onScan = (e) => { if (e.device.id === device.id || (device.name && e.device.name === device.name)) this.onRssi(e.rssi, e.txPower); };
        navigator.bluetooth.addEventListener('advertisementreceived', this._onScan);
        this.mode = 'rssi';
      } catch { this.scan = null; }
    }
    if (!this.mode) { this.mode = 'range'; this.rangeLoop(); }
    this.tick = setInterval(() => this.emit(), 1000);
    this.emit();
    this.soundLoop();
  }

  onRssi(rssi) {
    if (!Number.isFinite(rssi) || rssi === 127) return;
    const now = Date.now();
    this.hits.push([now, rssi]);
    this.hits = this.hits.filter(([t]) => now - t < 20000);
    // median of the last 3 s then an exponential average: RSSI jumps ±8 dB from packet to packet
    const recent = this.hits.filter(([t]) => now - t < 3000).map((h) => h[1]).sort((a, b) => a - b);
    const med = recent[recent.length >> 1];
    this.smooth = this.smooth == null ? med : this.smooth * 0.6 + med * 0.4;
    this.lastHit = now;
    this.dispatchEvent(new CustomEvent('hit', { detail: { ts: now, rssi: Math.round(this.smooth) } }));
    this.emit();
  }

  async rangeLoop() {
    while (this.running) {
      if (!this.device.gatt.connected) {
        try {
          await timeout(this.device.gatt.connect(), 6000);
          this.lastHit = Date.now();
          this.dispatchEvent(new CustomEvent('hit', { detail: { ts: this.lastHit, rssi: null } }));
          this.listenHr();
        } catch { /* not in range yet */ }
      } else this.lastHit = Date.now();
      this.emit();
      await new Promise((r) => setTimeout(r, 2500));
    }
  }

  async listenHr() {
    try {
      const ch = await (await this.device.gatt.getPrimaryService('heart_rate')).getCharacteristic('heart_rate_measurement');
      ch.addEventListener('characteristicvaluechanged', (e) => {
        const dv = e.target.value, f = dv.getUint8(0);
        this.bpm = f & 1 ? dv.getUint16(1, true) : dv.getUint8(1);
        this.bpmAt = Date.now();
      });
      await ch.startNotifications();
    } catch { /* heart rate is a bonus here */ }
  }

  snapshot() {
    const now = Date.now();
    const fresh = this.lastHit && now - this.lastHit < (this.mode === 'rssi' ? 8000 : 9000);
    const old = this.hits?.filter(([t]) => now - t >= 6000 && now - t < 12000).map((h) => h[1]) || [];
    const before = old.length ? old.reduce((a, b) => a + b, 0) / old.length : null;
    const rssi = fresh && this.smooth != null ? Math.round(this.smooth) : null;
    return {
      mode: this.mode, running: this.running, inRange: !!fresh, lastHit: this.lastHit || null,
      rssi, warmth: this.mode === 'rssi' ? (fresh ? warmth(this.smooth) : 0) : fresh ? 50 : 0,
      meters: rssi == null ? null : rssiToMeters(rssi),
      trend: rssi == null || before == null ? 0 : rssi - before > 3 ? 1 : before - rssi > 3 ? -1 : 0,
      bpm: this.bpmAt && now - this.bpmAt < 10000 ? this.bpm : null,
    };
  }

  emit() { this.dispatchEvent(new CustomEvent('update', { detail: this.snapshot() })); }

  async soundLoop() {
    // Geiger-counter style: the closer the band, the faster the clicks
    while (this.running) {
      const s = this.snapshot();
      if (this.sound && s.inRange) {
        this.beeper.beep(600 + s.warmth * 6, 60);
        if (s.warmth >= 85) try { navigator.vibrate?.(40); } catch { /* ignore */ }
      }
      const gap = !s.inRange ? 1000 : this.mode === 'rssi' ? Math.max(120, 1500 - s.warmth * 14) : 1200;
      await new Promise((r) => setTimeout(r, gap));
    }
  }

  stop({ keepLink = false } = {}) {
    this.running = false;
    clearInterval(this.tick);
    try { if (this._onAdv) this.device.removeEventListener('advertisementreceived', this._onAdv); } catch { /* ignore */ }
    try { if (this._onScan) navigator.bluetooth.removeEventListener('advertisementreceived', this._onScan); this.scan?.stop(); } catch { /* ignore */ }
    try { if (this.mode === 'range' && !keepLink) this.device.gatt.disconnect(); } catch { /* ignore */ }
    try { this.lock?.release(); } catch { /* ignore */ }
    this.beeper?.close();
  }
}

// ---------- left-behind alarm ----------
export class BandGuard extends EventTarget {
  constructor({ graceMs = 25000 } = {}) { super(); this.graceMs = graceMs; this.state = 'off'; }

  set(state, detail = {}) { this.state = state; this.dispatchEvent(new CustomEvent('state', { detail: { state, ...detail } })); }

  /** Call from a tap (audio unlock + picker). */
  async arm(device) {
    this.device = device;
    this.beeper ||= new Beeper();
    this._onDrop ||= () => this.onDrop();
    device.addEventListener('gattserverdisconnected', this._onDrop);
    this.set('connecting');
    await timeout(device.gatt.connect(), 10000);
    this.since = Date.now();
    this.set('armed');
    this.dispatchEvent(new CustomEvent('contact', { detail: { ts: Date.now() } }));
    clearInterval(this.ping);
    this.ping = setInterval(() => { if (this.state === 'armed' && device.gatt.connected) this.dispatchEvent(new CustomEvent('contact', { detail: { ts: Date.now() } })); }, 5 * 60000);
  }

  async onDrop() {
    if (this.state !== 'armed') return;
    const droppedAt = Date.now();
    this.set('searching', { droppedAt });
    this.dispatchEvent(new CustomEvent('drop', { detail: { ts: droppedAt } })); // remember the spot right away
    while (this.state === 'searching' && Date.now() - droppedAt < this.graceMs) {
      try { await timeout(this.device.gatt.connect(), 5000); this.set('armed'); return; } catch { /* still gone */ }
      await new Promise((r) => setTimeout(r, 1500));
    }
    if (this.state === 'searching') { this.set('alarm', { droppedAt }); this.alarm(); this.rearm(); }
  }

  alarm() {
    clearInterval(this.siren);
    let k = 0;
    this.siren = setInterval(() => { this.beeper.beep(k++ % 2 ? 988 : 740, 220, 0.6); }, 260);
    try { navigator.vibrate?.([400, 200, 400, 200, 400, 200, 400]); } catch { /* ignore */ }
    setTimeout(() => clearInterval(this.siren), 20000); // 20 s of siren, the overlay stays until dismissed
  }

  /** After the alarm, keep listening: if the band comes back into range we say so. */
  async rearm() {
    while (this.state === 'alarm') {
      await new Promise((r) => setTimeout(r, 4000));
      if (this.state !== 'alarm') return;
      try { await timeout(this.device.gatt.connect(), 5000); clearInterval(this.siren); this.set('armed', { back: true }); this.beeper.beep(660, 120); this.beeper.beep(990, 160); return; } catch { /* still gone */ }
    }
  }

  silence() { clearInterval(this.siren); try { navigator.vibrate?.(0); } catch { /* ignore */ } }

  /** keepLink: the workout screen still uses the same Bluetooth link, so don't cut it. */
  disarm({ keepLink = false } = {}) {
    this.silence();
    clearInterval(this.ping);
    this.set('off');
    try { this.device?.removeEventListener('gattserverdisconnected', this._onDrop); if (!keepLink) this.device?.gatt.disconnect(); } catch { /* ignore */ }
  }
}
