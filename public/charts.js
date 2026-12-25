// Tiny dependency-free SVG charts with hover tooltips.
// Colors come from CSS custom properties so light/dark mode just works.
const NS = 'http://www.w3.org/2000/svg';
const el = (tag, attrs = {}, parent) => {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) n.setAttribute(k, v);
  if (parent) parent.appendChild(n);
  return n;
};

function niceTicks(lo, hi, count = 4) {
  if (lo === hi) { lo -= 1; hi += 1; }
  const span = hi - lo;
  const step0 = span / count;
  const mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= step0);
  const start = Math.floor(lo / step) * step;
  const ticks = [];
  for (let v = start; v <= hi + step * 0.5; v += step) ticks.push(+v.toFixed(10));
  return ticks;
}

function setup(container, height) {
  container.innerHTML = '';
  container.classList.add('chart');
  const width = Math.max(260, container.clientWidth || 320);
  const svg = el('svg', { viewBox: `0 0 ${width} ${height}`, width: '100%', height, role: 'img' }, container);
  const tip = document.createElement('div');
  tip.className = 'chart-tip';
  tip.hidden = true;
  container.appendChild(tip);
  return { svg, tip, width };
}

function showTip(container, tip, x, y, html) {
  tip.innerHTML = html;
  tip.hidden = false;
  const cw = container.clientWidth;
  const tw = tip.offsetWidth;
  tip.style.left = Math.min(Math.max(0, x - tw / 2), cw - tw) + 'px';
  tip.style.top = Math.max(0, y - tip.offsetHeight - 10) + 'px';
}

function yAxis(svg, ticks, y, m, width, fmt) {
  const g = el('g', { class: 'axis' }, svg);
  for (const t of ticks) {
    el('line', { x1: m.l, x2: width - m.r, y1: y(t), y2: y(t), class: 'grid' }, g);
    const tx = el('text', { x: m.l - 6, y: y(t) + 4, 'text-anchor': 'end' }, g);
    tx.textContent = fmt(t);
  }
}

function xLabels(svg, items, x, height, fmt) {
  const g = el('g', { class: 'axis' }, svg);
  for (const v of items) {
    const t = el('text', { x: x(v), y: height - 6, 'text-anchor': 'middle' }, g);
    t.textContent = fmt(v);
  }
}

/**
 * Line chart.
 * opts: { points: [[x, y|null]], xDomain?, yDomain?, height?, xFmt, yFmt, tipFmt(x, y), xTicks?: [x], bands?: [{from,to,cls}], area?: bool, dots?: bool, refLine?: {y, label} }
 */
export function lineChart(container, opts) {
  const height = opts.height || 180;
  const { svg, tip, width } = setup(container, height);
  const m = { l: 38, r: 10, t: 10, b: 24 };
  const pts = opts.points.filter((p) => p[1] != null);
  if (!pts.length) { empty(container, opts.emptyText); return; }
  const xs = opts.points.map((p) => p[0]);
  const [x0, x1] = opts.xDomain || [Math.min(...xs), Math.max(...xs)];
  let [y0, y1] = opts.yDomain || [Math.min(...pts.map((p) => p[1])), Math.max(...pts.map((p) => p[1]))];
  if (!opts.yDomain) { const pad = (y1 - y0) * 0.12 || 1; y0 -= pad; y1 += pad; }
  const ticks = niceTicks(y0, y1, 4).filter((t) => t >= y0 && t <= y1);
  const x = (v) => m.l + ((v - x0) / (x1 - x0 || 1)) * (width - m.l - m.r);
  const y = (v) => m.t + (1 - (v - y0) / (y1 - y0 || 1)) * (height - m.t - m.b);

  for (const b of opts.bands || []) {
    const top = y(Math.min(b.to, y1)), bot = y(Math.max(b.from, y0));
    if (bot > top) el('rect', { x: m.l, width: width - m.l - m.r, y: top, height: bot - top, class: b.cls || 'band' }, svg);
  }
  yAxis(svg, ticks, y, m, width, opts.yFmt || String);
  if (opts.xTicks) xLabels(svg, opts.xTicks, x, height, opts.xFmt || String);
  if (opts.refLine) {
    el('line', { x1: m.l, x2: width - m.r, y1: y(opts.refLine.y), y2: y(opts.refLine.y), class: 'refline' }, svg);
    const t = el('text', { x: width - m.r, y: y(opts.refLine.y) - 4, 'text-anchor': 'end', class: 'reflabel' }, svg);
    t.textContent = opts.refLine.label;
  }

  // split into segments at gaps (null values or big jumps in x)
  const segs = [];
  let cur = [];
  const gap = opts.maxGap ?? Infinity;
  let prevX = null;
  for (const p of opts.points) {
    if (p[1] == null || (prevX != null && p[0] - prevX > gap)) { if (cur.length) segs.push(cur); cur = []; }
    if (p[1] != null) cur.push(p);
    prevX = p[0];
  }
  if (cur.length) segs.push(cur);
  for (const s of segs) {
    const d = s.map((p, i) => `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join('');
    if (opts.area && s.length > 1) {
      el('path', { d: `${d}L${x(s.at(-1)[0]).toFixed(1)},${y(y0)}L${x(s[0][0]).toFixed(1)},${y(y0)}Z`, class: 'area' }, svg);
    }
    el('path', { d, class: 'line' }, svg);
    if (opts.dots || s.length === 1) for (const p of s) el('circle', { cx: x(p[0]), cy: y(p[1]), r: 4, class: 'dot' }, svg);
  }

  // hover layer
  const cross = el('line', { y1: m.t, y2: height - m.b, class: 'cross', visibility: 'hidden' }, svg);
  const mark = el('circle', { r: 5, class: 'hover-dot', visibility: 'hidden' }, svg);
  const hit = el('rect', { x: m.l, y: 0, width: width - m.l - m.r, height, fill: 'transparent' }, svg);
  const move = (ev) => {
    const r = svg.getBoundingClientRect();
    const px = ((ev.clientX - r.left) / r.width) * width;
    const xv = x0 + ((px - m.l) / (width - m.l - m.r)) * (x1 - x0);
    let best = null;
    for (const p of pts) if (!best || Math.abs(p[0] - xv) < Math.abs(best[0] - xv)) best = p;
    if (!best) return;
    cross.setAttribute('x1', x(best[0])); cross.setAttribute('x2', x(best[0]));
    mark.setAttribute('cx', x(best[0])); mark.setAttribute('cy', y(best[1]));
    cross.setAttribute('visibility', 'visible'); mark.setAttribute('visibility', 'visible');
    const scale = r.width / width;
    showTip(container, tip, x(best[0]) * scale, y(best[1]) * scale, (opts.tipFmt || ((a, b) => `${a}: ${b}`))(best[0], best[1]));
  };
  const leave = () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); mark.setAttribute('visibility', 'hidden'); };
  hit.addEventListener('pointermove', move);
  hit.addEventListener('pointerdown', move);
  hit.addEventListener('pointerleave', leave);
}

/**
 * Bar chart (single or stacked).
 * opts: { labels: [x], series: [{ key, name, cls, values: [v|null] }], height?, yFmt, xFmt, xEvery?, tipFmt(i) }
 */
export function barChart(container, opts) {
  const height = opts.height || 180;
  const { svg, tip, width } = setup(container, height);
  const m = { l: 38, r: 10, t: 10, b: 24 };
  const n = opts.labels.length;
  const totals = opts.labels.map((_, i) => opts.series.reduce((s, se) => s + (se.values[i] || 0), 0));
  if (!totals.some((t) => t > 0)) { empty(container, opts.emptyText); return; }
  const y1 = opts.yMax || Math.max(...totals) * 1.08;
  const ticks = niceTicks(0, y1, 4).filter((t) => t <= y1);
  const y = (v) => m.t + (1 - v / y1) * (height - m.t - m.b);
  yAxis(svg, ticks, y, m, width, opts.yFmt || String);
  const slot = (width - m.l - m.r) / n;
  const bw = Math.max(2, Math.min(28, slot - 2));
  const cx = (i) => m.l + slot * i + slot / 2;
  const every = opts.xEvery || Math.ceil(n / 7);
  xLabels(svg, opts.labels.map((_, i) => i).filter((i) => (n - 1 - i) % every === 0), cx, height, (i) => (opts.xFmt || String)(opts.labels[i]));
  if (opts.refLine) {
    el('line', { x1: m.l, x2: width - m.r, y1: y(opts.refLine.y), y2: y(opts.refLine.y), class: 'refline' }, svg);
    const t = el('text', { x: width - m.r, y: y(opts.refLine.y) - 4, 'text-anchor': 'end', class: 'reflabel' }, svg);
    t.textContent = opts.refLine.label;
  }

  const r = Math.min(4, bw / 2);
  opts.labels.forEach((_, i) => {
    let base = 0;
    const segs = opts.series.map((s) => ({ s, v: s.values[i] || 0 })).filter((x) => x.v > 0);
    segs.forEach(({ s, v }, k) => {
      const top = y(base + v), bot = y(base);
      const isTop = k === segs.length - 1;
      const h = Math.max(0, bot - top - (k > 0 ? 2 : 0)); // 2px surface gap between stacked segments
      const x0 = cx(i) - bw / 2;
      const yb = bot - (k > 0 ? 2 : 0);
      const path = isTop
        ? `M${x0},${yb}V${top + r}Q${x0},${top} ${x0 + r},${top}H${x0 + bw - r}Q${x0 + bw},${top} ${x0 + bw},${top + r}V${yb}Z`
        : `M${x0},${yb}V${yb - h}H${x0 + bw}V${yb}Z`;
      if (h > 0.5) el('path', { d: path, class: 'bar ' + (s.cls || '') }, svg);
      base += v;
    });
  });

  const hl = el('rect', { y: m.t, height: height - m.t - m.b, width: slot, class: 'bar-hover', visibility: 'hidden' }, svg);
  svg.insertBefore(hl, svg.firstChild.nextSibling);
  const hit = el('rect', { x: m.l, y: 0, width: width - m.l - m.r, height, fill: 'transparent' }, svg);
  const move = (ev) => {
    const rr = svg.getBoundingClientRect();
    const px = ((ev.clientX - rr.left) / rr.width) * width;
    const i = Math.max(0, Math.min(n - 1, Math.floor((px - m.l) / slot)));
    hl.setAttribute('x', m.l + slot * i); hl.setAttribute('visibility', 'visible');
    const scale = rr.width / width;
    showTip(container, tip, cx(i) * scale, y(totals[i]) * scale, opts.tipFmt(i));
  };
  hit.addEventListener('pointermove', move);
  hit.addEventListener('pointerdown', move);
  hit.addEventListener('pointerleave', () => { tip.hidden = true; hl.setAttribute('visibility', 'hidden'); });
}

/** Sleep hypnogram. stages: [{s, e, t}] with t in awake|rem|light|deep */
export function hypnogram(container, stages, { timeFmt }) {
  const height = 170;
  const { svg, tip, width } = setup(container, height);
  const m = { l: 52, r: 10, t: 8, b: 24 };
  if (!stages.length) { empty(container); return; }
  const rows = ['awake', 'rem', 'light', 'deep'];
  const names = { awake: 'Awake', rem: 'REM', light: 'Light', deep: 'Deep' };
  const t0 = stages[0].s, t1 = stages.at(-1).e;
  const x = (t) => m.l + ((t - t0) / (t1 - t0)) * (width - m.l - m.r);
  const rowH = (height - m.t - m.b) / rows.length;
  const g = el('g', { class: 'axis' }, svg);
  rows.forEach((r, i) => {
    const t = el('text', { x: m.l - 8, y: m.t + rowH * i + rowH / 2 + 4, 'text-anchor': 'end' }, g);
    t.textContent = names[r];
    el('line', { x1: m.l, x2: width - m.r, y1: m.t + rowH * (i + 1), y2: m.t + rowH * (i + 1), class: 'grid' }, g);
  });
  const hours = [];
  const h0 = new Date(t0); h0.setMinutes(0, 0, 0);
  for (let t = h0.getTime() + 3600e3; t < t1; t += 3600e3) hours.push(t);
  const every = Math.ceil(hours.length / 6);
  xLabels(svg, hours.filter((_, i) => i % every === 0), x, height, timeFmt);
  const list = stages.filter((s) => rows.includes(s.t === 'asleep' ? 'light' : s.t === 'restless' ? 'awake' : s.t));
  for (const s of list) {
    const t = s.t === 'asleep' ? 'light' : s.t === 'restless' ? 'awake' : s.t;
    const i = rows.indexOf(t);
    el('rect', { x: x(s.s), y: m.t + rowH * i + 3, width: Math.max(1, x(s.e) - x(s.s)), height: rowH - 6, rx: 3, class: `stage stage-${t}` }, svg);
  }
  const hit = el('rect', { x: m.l, y: 0, width: width - m.l - m.r, height, fill: 'transparent' }, svg);
  const move = (ev) => {
    const r = svg.getBoundingClientRect();
    const px = ((ev.clientX - r.left) / r.width) * width;
    const t = t0 + ((px - m.l) / (width - m.l - m.r)) * (t1 - t0);
    const s = list.find((z) => t >= z.s && t < z.e);
    if (!s) { tip.hidden = true; return; }
    const tt = s.t === 'asleep' ? 'light' : s.t;
    const scale = r.width / width;
    showTip(container, tip, x(t) * scale, (m.t + rowH * rows.indexOf(tt)) * scale + 10,
      `<b>${names[tt] || tt}</b><br>${timeFmt(s.s)}–${timeFmt(s.e)} · ${Math.round((s.e - s.s) / 60000)} min`);
  };
  hit.addEventListener('pointermove', move);
  hit.addEventListener('pointerdown', move);
  hit.addEventListener('pointerleave', () => { tip.hidden = true; });
}

/** Ring gauge for a single 0..max value. */
export function ring(value, max, { label, sub, cls = '' } = {}) {
  const r = 42, c = 2 * Math.PI * r;
  const f = value == null ? 0 : Math.max(0, Math.min(1, value / max));
  return `<div class="ring ${cls}">
    <svg viewBox="0 0 100 100" aria-hidden="true">
      <circle cx="50" cy="50" r="${r}" class="ring-track"/>
      <circle cx="50" cy="50" r="${r}" class="ring-fill" stroke-dasharray="${(f * c).toFixed(1)} ${c.toFixed(1)}" transform="rotate(-90 50 50)"/>
    </svg>
    <div class="ring-text"><div class="ring-value">${value == null ? '–' : value}</div><div class="ring-label">${label}</div>${sub ? `<div class="ring-sub">${sub}</div>` : ''}</div>
  </div>`;
}

function empty(container, text = 'No data yet') {
  container.innerHTML = `<div class="chart-empty">${text}</div>`;
}

/**
 * Semicircle body-load gauge (0..scale). Target band shaded, max as a tick, value as a filled arc + needle.
 * Returns an HTML string. level ∈ info|good|serious|critical colours the value arc.
 */
export function gauge(value, { scale = 21, low, high, max, level = 'info', label = 'Body load', sub = '' } = {}) {
  const cx = 120, cy = 118, r = 96;
  const ang = (v) => Math.PI * (1 - Math.max(0, Math.min(scale, v)) / scale); // 0 → left, scale → right
  const pt = (v, rr = r) => [cx + rr * Math.cos(ang(v)), cy - rr * Math.sin(ang(v))];
  const arc = (a, b, rr = r) => {
    const [x1, y1] = pt(a, rr), [x2, y2] = pt(b, rr);
    return `M${x1.toFixed(1)},${y1.toFixed(1)} A${rr},${rr} 0 0 1 ${x2.toFixed(1)},${y2.toFixed(1)}`;
  };
  const v = value ?? 0;
  const [nx1, ny1] = pt(v, r - 22), [nx2, ny2] = pt(v, r + 9);
  const [mx1, my1] = pt(max, r + 13), [mx2, my2] = pt(max, r - 13);
  const [lx, ly] = pt(max, r + 24);
  return `<div class="gauge g-${level}" role="img" aria-label="${label} ${value ?? '–'} of ${scale}. Target ${low} to ${high}, max ${max}.">
    <svg viewBox="0 0 240 134">
      <path d="${arc(0, scale)}" class="g-track"/>
      ${low != null ? `<path d="${arc(low, high)}" class="g-band"/>` : ''}
      ${value != null ? `<path d="${arc(0, Math.max(0.05, v))}" class="g-value"/>` : ''}
      ${max != null ? `<line x1="${mx1.toFixed(1)}" y1="${my1.toFixed(1)}" x2="${mx2.toFixed(1)}" y2="${my2.toFixed(1)}" class="g-max"/>
        <text x="${lx.toFixed(1)}" y="${(ly + 3).toFixed(1)}" text-anchor="middle" class="g-maxlabel">max ${max}</text>` : ''}
      <line x1="${nx1.toFixed(1)}" y1="${ny1.toFixed(1)}" x2="${nx2.toFixed(1)}" y2="${ny2.toFixed(1)}" class="g-needle"/>
      <text x="12" y="132" class="g-tick">0</text><text x="228" y="132" text-anchor="end" class="g-tick">${scale}</text>
    </svg>
    <div class="g-text"><div class="g-value-num">${value == null ? '–' : Number(value).toFixed(1)}</div><div class="g-label">${label}</div>${sub ? `<div class="g-sub">${sub}</div>` : ''}</div>
  </div>`;
}
