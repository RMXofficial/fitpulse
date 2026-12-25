// Live HRV from the band's beat-to-beat (RR) intervals, sent with every Bluetooth heart-rate packet.
//
// DFA-α1 (detrended fluctuation analysis, short-term scaling exponent) over a 2-minute window:
//   ~1.0 easy · 0.75 ≈ aerobic threshold (VT1) · 0.5 ≈ anaerobic threshold (VT2)
//   Rogers B, Giles D, Draper N, Hoos O, Gronwald T. A new detection method defining the aerobic threshold …
//     based on fractal correlation properties of HRV. Front Physiol 2021;11:596567
//   Gronwald T, Rogers B, Hoos O. Fractal correlation properties of HRV: a new biomarker for intensity
//     distribution in endurance exercise? Front Physiol 2020;11:550572
// It needs clean RR data: with >5 % corrected beats the value is hidden (Rogers et al. 2021, Sensors:
// influence of artefact correction and recording device on DFA-α1).
// Optical wrist sensors give noisier RR than chest straps, so treat it as experimental.

/** Drop impossible intervals and beats that jump >20 % from the running median (ectopic/missed beats). */
export function cleanRr(rr) {
  const ok = [];
  let removed = 0;
  for (const x of rr) {
    if (x < 250 || x > 2000) { removed++; continue; }
    const win = ok.slice(-5).sort((a, b) => a - b);
    const ref = win.length ? win[win.length >> 1] : null; // running median of the last 5 good beats
    if (ref && Math.abs(x - ref) / ref > 0.2) { removed++; continue; }
    ok.push(x);
  }
  return { rr: ok, artefactPct: rr.length ? (removed / rr.length) * 100 : 0 };
}

export function rmssd(rr) {
  if (rr.length < 10) return null;
  let s = 0;
  for (let i = 1; i < rr.length; i++) s += (rr[i] - rr[i - 1]) ** 2;
  return Math.sqrt(s / (rr.length - 1));
}

/** DFA short-term exponent α1 (box sizes 4–16 beats). */
export function dfaAlpha1(rr) {
  const N = rr.length;
  if (N < 64) return null;
  const mean = rr.reduce((a, b) => a + b, 0) / N;
  const y = new Float64Array(N);
  let acc = 0;
  for (let i = 0; i < N; i++) { acc += rr[i] - mean; y[i] = acc; }
  const xs = [], ys = [];
  for (let n = 4; n <= 16; n++) {
    const boxes = Math.floor(N / n);
    let f2 = 0;
    for (let b = 0; b < boxes; b++) {
      // least-squares line through the box, sum of squared residuals
      let sx = 0, sy = 0, sxx = 0, sxy = 0;
      for (let k = 0; k < n; k++) { const v = y[b * n + k]; sx += k; sy += v; sxx += k * k; sxy += k * v; }
      const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx);
      const icpt = (sy - slope * sx) / n;
      for (let k = 0; k < n; k++) { const r = y[b * n + k] - (icpt + slope * k); f2 += r * r; }
    }
    const F = Math.sqrt(f2 / (boxes * n));
    if (F > 0) { xs.push(Math.log10(n)); ys.push(Math.log10(F)); }
  }
  const m = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / m, my = ys.reduce((a, b) => a + b, 0) / m;
  let num = 0, den = 0;
  for (let i = 0; i < m; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
  return num / den;
}

/** Everything we can say from the last ~2 minutes of beats. */
export function analyse(rrWithTs, now = Date.now()) {
  const last2 = rrWithTs.filter(([t]) => now - t <= 120000).map((x) => x[1]);
  const last1 = rrWithTs.filter(([t]) => now - t <= 60000).map((x) => x[1]);
  const c2 = cleanRr(last2), c1 = cleanRr(last1);
  const a1 = c2.artefactPct <= 5 ? dfaAlpha1(c2.rr) : null;
  return {
    beats: last2.length,
    artefactPct: Math.round(c2.artefactPct * 10) / 10,
    rmssd: c1.artefactPct <= 10 ? rmssd(c1.rr) : null,
    alpha1: a1 == null ? null : Math.round(a1 * 100) / 100,
    zone: a1 == null ? null : a1 > 0.75 ? 'below' : a1 > 0.5 ? 'between' : 'above',
  };
}
