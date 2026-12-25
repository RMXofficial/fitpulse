// Phone sensors during a workout (the band only broadcasts heart rate, so the phone adds the rest):
//  • GPS (Geolocation, high accuracy): distance, speed/pace, climb
//  • accelerometer (DeviceMotion): movement intensity and step cadence when the phone is on you
//  • Screen Wake Lock: keeps the screen (and the live view) on for the whole session
// All of this uses battery on purpose. Everything must be started from a tap (browser rule).

const R = 6371000;
const rad = (d) => (d * Math.PI) / 180;
export function haversine(a, b) {
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export class WorkoutSensors extends EventTarget {
  constructor() {
    super();
    this.reset();
  }

  reset() {
    this.gps = { on: false, error: null, points: 0, distanceM: 0, climbM: 0, speed: null, accuracy: null, last: null, altRef: null };
    this.motion = { on: false, error: null, intensity: null, cadence: null, steps: 0 };
    this.wake = { on: false, error: null };
    this._mag = []; // [ts, |a|] last 15 s
    this._stepTs = [];
    this._above = false;
  }

  /** Call from the click handler. */
  async start({ gps = true, motion = true } = {}) {
    this.stopped = false;
    const jobs = [this.keepAwake()];
    if (motion) jobs.push(this.startMotion());
    if (gps) this.startGps();
    await Promise.allSettled(jobs);
    this.emit();
  }

  async keepAwake() {
    try {
      if (!('wakeLock' in navigator)) throw new Error('not supported');
      this.lock = await navigator.wakeLock.request('screen');
      this.wake.on = true;
      this.lock.addEventListener('release', () => { this.wake.on = false; this.emit(); });
      // the lock is dropped when the tab is hidden; take it again when we come back
      this._vis ||= () => { if (document.visibilityState === 'visible' && !this.stopped && !this.wake.on) this.keepAwake(); };
      document.addEventListener('visibilitychange', this._vis);
    } catch (e) { this.wake.error = e.message; }
  }

  startGps() {
    if (!navigator.geolocation) { this.gps.error = 'No GPS in this browser'; return; }
    this.gps.on = true;
    this.watch = navigator.geolocation.watchPosition((p) => this.onPos(p), (e) => {
      this.gps.error = e.code === 1 ? 'Location permission denied' : e.message;
      this.gps.on = e.code !== 1;
      this.emit();
    }, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
  }

  onPos(p) {
    const c = p.coords;
    const pt = { lat: c.latitude, lon: c.longitude, alt: c.altitude, ts: p.timestamp, acc: c.accuracy };
    this.gps.accuracy = Math.round(c.accuracy);
    this.gps.error = null;
    if (c.accuracy > 35) { this.emit(); return; } // too vague to count
    const last = this.gps.last;
    if (last) {
      const d = haversine(last, pt), dt = (pt.ts - last.ts) / 1000;
      if (dt > 0 && d / dt < 12 && d > Math.min(last.acc, pt.acc) * 0.3) { // ignore GPS jumps (>43 km/h) and jitter
        this.gps.distanceM += d;
        this.gps.speed = c.speed != null && c.speed >= 0 ? c.speed : d / dt;
      } else if (dt > 0 && d < 2) this.gps.speed = 0;
    }
    if (pt.alt != null) {
      if (this.gps.altRef == null) this.gps.altRef = pt.alt;
      const rise = pt.alt - this.gps.altRef;
      if (rise > 3) { this.gps.climbM += rise; this.gps.altRef = pt.alt; } // 3 m hysteresis against altitude noise
      else if (rise < -3) this.gps.altRef = pt.alt;
    }
    this.gps.last = pt;
    this.gps.points++;
    this.emit();
  }

  async startMotion() {
    if (typeof DeviceMotionEvent === 'undefined') { this.motion.error = 'No motion sensor in this browser'; return; }
    try {
      if (typeof DeviceMotionEvent.requestPermission === 'function') { // iPhone asks first
        const r = await DeviceMotionEvent.requestPermission();
        if (r !== 'granted') throw new Error('Motion permission denied');
      }
      this._onMotion ||= (e) => this.onMotion(e);
      window.addEventListener('devicemotion', this._onMotion);
      this.motion.on = true;
    } catch (e) { this.motion.error = e.message; }
  }

  onMotion(e) {
    const a = e.accelerationIncludingGravity || e.acceleration;
    if (!a || a.x == null) return;
    const now = performance.now();
    const mag = Math.hypot(a.x, a.y, a.z) - (e.accelerationIncludingGravity ? 9.81 : 0);
    this._mag.push([now, mag]);
    while (this._mag.length && now - this._mag[0][0] > 15000) this._mag.shift();
    // step detection: rising through +1.2 m/s² with at least 250 ms between steps
    if (!this._above && mag > 1.2 && (!this._stepTs.length || now - this._stepTs.at(-1) > 250)) { this._stepTs.push(now); this.motion.steps++; this._above = true; }
    if (mag < 0.3) this._above = false;
    while (this._stepTs.length && now - this._stepTs[0] > 15000) this._stepTs.shift();
    if (!this._emitAt || now - this._emitAt > 1000) {
      this._emitAt = now;
      const rms = Math.sqrt(this._mag.reduce((s, [, m]) => s + m * m, 0) / this._mag.length);
      this.motion.intensity = Math.round(rms * 10) / 10;
      const span = this._mag.length ? (now - this._mag[0][0]) / 1000 : 0;
      this.motion.cadence = span >= 5 && this._stepTs.length >= 4 ? Math.round((this._stepTs.length / span) * 60) : 0;
      this.emit();
    }
  }

  emit() { this.dispatchEvent(new CustomEvent('update', { detail: this.snapshot() })); }

  snapshot() {
    const g = this.gps;
    return {
      gps: { on: g.on, error: g.error, accuracy: g.accuracy, distanceKm: Math.round(g.distanceM) / 1000, climbM: Math.round(g.climbM), speedKmh: g.speed == null ? null : Math.round(g.speed * 36) / 10, fixes: g.points },
      motion: { ...this.motion },
      wake: { ...this.wake },
    };
  }

  stop() {
    this.stopped = true;
    if (this.watch != null) navigator.geolocation.clearWatch(this.watch);
    if (this._onMotion) window.removeEventListener('devicemotion', this._onMotion);
    if (this._vis) document.removeEventListener('visibilitychange', this._vis);
    try { this.lock?.release(); } catch { /* already released */ }
    const s = this.snapshot();
    this.gps.on = this.motion.on = false;
    return s;
  }

  /** Demo only: pretend to run ~10 km/h with a 168 spm cadence. */
  simulate({ gps = true, motion = true } = {}) {
    this.gps.on = gps; this.motion.on = motion;
    clearInterval(this._sim);
    this._sim = setInterval(() => {
      if (gps) { this.gps.distanceM += 2.8; this.gps.speed = 2.8; this.gps.accuracy = 6; this.gps.points++; if (Math.random() < 0.05) this.gps.climbM += 1; }
      if (motion) { this.motion.intensity = 3.1 + Math.random() * 0.4; this.motion.cadence = 166 + Math.round(Math.random() * 4); this.motion.steps += 3; }
      this.emit();
    }, 1000);
    const stop = this.stop.bind(this);
    this.stop = () => { clearInterval(this._sim); return stop(); };
  }
}
