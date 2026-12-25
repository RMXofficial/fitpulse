// Zone coaching: keeps you in a heart-rate zone without looking at the screen.
// Out of the target band for 10 s → a cue (beeps + vibration + optional voice), repeated every 25 s while
// you stay out; one soft chime when you are back in. Must be created from a tap (audio unlock).
export class ZoneCoach {
  constructor({ low, high, label, voice = true }) {
    Object.assign(this, { low, high, label, voice });
    this.state = 'unknown';   // in | high | low
    this.since = Date.now();
    this.lastCue = 0;
    const w = typeof window !== 'undefined' ? window : {};
    try {
      this.ctx = new (w.AudioContext || w.webkitAudioContext)();
      this.ctx.resume?.();
    } catch { this.ctx = null; }
    if (this.voice && 'speechSynthesis' in w) speechSynthesis.speak(Object.assign(new SpeechSynthesisUtterance(`Coaching ${label}`), { volume: 0.01 })); // unlock speech on iOS
  }

  beep(freq, ms, at = 0) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime + at;
    const o = this.ctx.createOscillator(), g = this.ctx.createGain();
    o.frequency.value = freq; o.type = 'sine';
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.35, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + ms / 1000);
    o.connect(g).connect(this.ctx.destination); o.start(t); o.stop(t + ms / 1000 + 0.05);
  }

  say(text) {
    if (!this.voice || typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    speechSynthesis.cancel();
    speechSynthesis.speak(Object.assign(new SpeechSynthesisUtterance(text), { rate: 1.05 }));
  }

  cue(kind, now = Date.now()) {
    this.lastCue = now;
    this.cues = (this.cues || 0) + 1; this.lastKind = kind;
    const vib = (p) => { try { globalThis.navigator?.vibrate?.(p); } catch { /* not supported */ } };
    if (kind === 'high') { this.beep(880, 140); this.beep(880, 140, 0.22); vib([120, 80, 120]); this.say('Too high. Ease off.'); }
    else if (kind === 'low') { this.beep(440, 450); vib([450]); this.say('Too low. Pick it up.'); }
    else { this.beep(660, 120); this.beep(990, 160, 0.14); vib([60]); this.say('In the zone.'); }
  }

  /** Feed every heart-rate reading; returns the current state for the UI. */
  onHr(bpm, now = Date.now()) {
    if (bpm == null) return this.state;
    const s = bpm > this.high ? 'high' : bpm < this.low ? 'low' : 'in';
    if (s !== this.state) {
      const wasOut = this.state === 'high' || this.state === 'low';
      this.state = s; this.since = now; this.episodeCue = 0; // a new episode: first warning after 10 s
      if (s === 'in' && wasOut && now - this.lastCue < 120000) this.cue('in', now);
    } else if (s !== 'in' && now - this.since >= 10000 && (!this.episodeCue || now - this.episodeCue >= 25000)) {
      this.cue(s, now);
      this.episodeCue = now;
    }
    return this.state;
  }

  stop() { try { this.ctx?.close(); } catch { /* ignore */ } if (typeof window !== 'undefined' && 'speechSynthesis' in window) speechSynthesis.cancel(); }
}
