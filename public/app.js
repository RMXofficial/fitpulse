import { lineChart, barChart, hypnogram, ring, gauge } from './charts.js';
import { HeartRateMonitor, bleSupported } from './ble-hr.js';
import { analyse as analyseRr } from './hrv.js';
import { WorkoutSensors } from './sensors.js';
import { ZoneCoach } from './zonecoach.js';
import { where, pickBand, knownBand, BandFinder, BandGuard, warmthLabel } from './findband.js';

const $view = document.getElementById('view');
const $tabbar = document.getElementById('tabbar');
const $syncBtn = document.getElementById('sync-btn');
const $syncState = document.getElementById('sync-state');
const $settingsBtn = document.getElementById('settings-btn');

const state = { date: null, trendDays: 30, status: null };

// ---------- utils ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtN = (v, d = 0) => (v == null ? '–' : Number(v).toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: d }));
const fmtHM = (min) => (min == null ? '–' : `${Math.floor(min / 60)}h ${String(Math.round(min % 60)).padStart(2, '0')}m`);
const fmtTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const fmtDay = (d, opts = { weekday: 'short', day: 'numeric', month: 'short' }) => new Date(d + 'T12:00:00').toLocaleDateString(undefined, opts);
const ago = (ms) => {
  if (!ms) return 'never';
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  if (m < 48 * 60) return `${Math.round(m / 60)} h ago`;
  return `${Math.round(m / 1440)} days ago`;
};
const addDays = (d, n) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const signed = (v, d = 0, unit = '') => (v == null ? '' : `${v > 0 ? '+' : v < 0 ? '−' : '±'}${fmtN(Math.abs(v), d)}${unit}`);

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 401 && !path.startsWith('/api/login')) { renderLogin(); throw new Error('login'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  if (res.headers.get('X-From-Cache')) data.__offline = true;
  return data;
}

// ---------- shell ----------
async function boot() {
  try {
    state.status = await api('/api/status');
  } catch {
    $view.innerHTML = '<div class="loading">Can’t reach the server.</div>';
    return;
  }
  if (!state.status.authed) return renderLogin();
  $tabbar.hidden = false;
  $syncBtn.hidden = false;
  $settingsBtn.hidden = false;
  updateSyncLabel(state.status);
  route();
  startPhoneFixes();
}

function renderLogin() {
  $tabbar.hidden = true;
  $syncBtn.hidden = true;
  $settingsBtn.hidden = true;
  $syncState.textContent = '';
  $view.innerHTML = `
    <div class="login">
      <img src="/icons/icon.svg" width="64" height="64" alt="">
      <h1>FitPulse</h1>
      <p class="muted">Your Fitbit data, calculated.</p>
      <form id="login-form">
        <input type="password" name="password" placeholder="Password" autocomplete="current-password" required autofocus>
        <button class="btn primary" type="submit">Log in</button>
        <div id="login-err" class="small" style="color:var(--critical)"></div>
      </form>
    </div>`;
  document.getElementById('login-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('/api/login', { method: 'POST', body: { password: e.target.password.value } });
      boot();
    } catch (err) { document.getElementById('login-err').textContent = err.message; }
  };
}

function route() {
  const [path, qs] = (location.hash.slice(1) || '/').split('?');
  const params = new URLSearchParams(qs || '');
  const tab = path.replace(/^\//, '') || 'today';
  if (tab !== state.lastTab) window.scrollTo(0, 0);
  state.lastTab = tab;
  for (const a of $tabbar.querySelectorAll('a')) a.classList.toggle('active', a.dataset.tab === tab);
  if (params.get('checkin') === '1') state.forceCheckin = true;
  if (tab !== 'live') stopLivePolling();
  if (tab !== 'band') stopFinder();
  const views = { today: renderToday, plan: renderPlan, live: renderLive, sleep: renderSleep, trends: renderTrends, settings: renderSettings, band: renderBand };
  (views[tab] || renderToday)(params).catch((e) => {
    if (e.message !== 'login') $view.innerHTML = `<div class="banner err">${esc(e.message)}</div>`;
  });
}
window.addEventListener('hashchange', route);

function updateSyncLabel(conn) {
  if (!conn) return;
  state.status = { ...state.status, ...conn };
  $syncBtn.classList.toggle('spin', !!conn.syncing);
  $syncState.textContent = conn.demo ? 'Demo data' : conn.connected ? `Synced ${ago(conn.lastSync?.at)}` : 'Not connected';
}

$syncBtn.onclick = async () => {
  $syncBtn.classList.add('spin');
  await api('/api/sync', { method: 'POST' }).catch(() => {});
  // poll until done (max ~3 min)
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    const s = await api('/api/status').catch(() => null);
    if (s && !s.syncing) { updateSyncLabel(s); break; }
  }
  $syncBtn.classList.remove('spin');
  route();
};

function dateBar(date, today) {
  return `<div class="datebar">
    <button data-nav="-1" aria-label="Previous day">‹</button>
    <div class="date">${date === today ? 'Today' : date === addDays(today, -1) ? 'Yesterday' : fmtDay(date)}</div>
    <button data-nav="1" aria-label="Next day" ${date >= today ? 'disabled' : ''}>›</button>
  </div>`;
}
function bindDateBar(today, rerender) {
  for (const b of $view.querySelectorAll('[data-nav]')) {
    b.onclick = () => {
      const d = addDays(state.date || today, Number(b.dataset.nav));
      state.date = d >= today ? null : d;
      rerender();
    };
  }
}

const deltaDot = (v, goodWhenUp = true) => (v == null || Math.abs(v) < 1e-9 ? 'flat' : (v > 0) === goodWhenUp ? 'up' : 'down');

function tile(k, v, unit = '', d = '', est = false) {
  return `<div class="tile"><div class="k"><span>${k}</span>${est ? '<span class="est">est.</span>' : ''}</div>
    <div class="v">${v}${unit && v !== '–' ? `<small>${unit}</small>` : ''}</div>${d ? `<div class="d">${d}</div>` : ''}</div>`;
}

const minuteFmt = (m) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(Math.round(m % 60)).padStart(2, '0')}`;

// ---------- Today ----------
async function renderToday() {
  const q = state.date ? `?date=${state.date}` : '';
  const [d, heart, stress] = await Promise.all([api('/api/dashboard' + q), api('/api/heart' + q), api('/api/stress' + q).catch(() => null)]);
  updateSyncLabel(d.connection);
  if (!state.date) state.realToday = d.date; // server decides "today" in the user's time zone
  const rt = state.realToday || d.date;

  const rec = d.recovery;
  const conn = d.connection;
  const notConnected = !conn.connected;
  const noData = !d.hr && !d.sleep && d.activity.steps == null;

  const z = d.hr?.zoneMinutes || [0, 0, 0, 0, 0];
  const zMax = Math.max(1, ...z);
  const vit = d.vitals;

  const coach = d.coach;
  const tgt = coach?.strainTarget;
  const isToday = d.date === rt;
  const wantCheckin = isToday && (coach?.checkinDue || state.forceCheckin);
  $view.innerHTML = `
    ${dateBar(d.date, rt)}
    ${d.illness?.warn ? `<div class="banner err illness"><b>${d.illness.level === 'high' ? 'Your body may be getting sick' : 'Possible early sign of illness'}</b><br>${d.illness.signals.map((x) => esc(x.text)).join(' · ')}.<br>${esc(d.illness.advice)} <span class="small muted">Not a diagnosis: alcohol, a late hard workout or a hot room can do the same.</span></div>` : ''}
    ${wantCheckin ? checkinCard(coach.checkinDue || 'adhoc') : ''}
    ${d.__offline ? '<div class="banner warn">Offline. Showing the last saved data.</div>' : ''}
    ${notConnected ? `<div class="banner warn">Your Fitbit isn’t connected yet. <a href="#/settings">Connect it in Settings →</a></div>` : ''}
    ${d.band?.missing || d.band?.lostLink ? `<div class="banner warn"><b>${d.band.lostLink ? 'Bluetooth lost your Fitbit' : `Your Fitbit hasn’t synced for ${fmtHM(d.band.silentMin)}`}</b>. Did you leave it somewhere? <a href="#/band">Find it →</a></div>` : ''}
    ${conn.disconnectedReason ? `<div class="banner err">${esc(conn.disconnectedReason)} <a href="#/settings">Settings →</a></div>` : ''}
    ${!notConnected && noData ? `<div class="banner">No data for this day yet. The band syncs to the Google Health app about every 15 minutes, and then this server picks it up.</div>` : ''}

    <section class="card">
      <div class="rings">
        ${ring(rec?.score ?? null, 100, { label: 'Recovery', sub: rec ? `<span class="status ${rec.level}">${rec.level}</span>` : 'needs HRV', cls: rec?.level || '' })}
        ${ring(d.hr?.strain ?? null, 21, { label: 'Body load', sub: tgt ? `target ${tgt.low}–${tgt.high}` : 'of 21' })}
        ${ring(d.sleep?.score ?? null, 100, { label: 'Sleep', sub: d.sleep ? fmtHM(d.sleep.asleepMin) : 'no sleep' })}
      </div>
      ${rec?.notes?.length ? `<ul class="notes">${rec.notes.map((n) => `<li><span class="dot ${n.z > 0.5 ? 'up' : n.z < -0.5 ? 'down' : 'flat'}"></span>${esc(n.text)}</li>`).join('')}</ul>` : ''}
      <p class="small muted" style="margin:10px 0 0">Recovery, body load (strain) and sleep score are FitPulse estimates calculated from your HRV, resting heart rate, heart-rate minutes and sleep stages. They are not medical measurements.</p>
    </section>
    ${isToday && coach ? coachCard(coach) : ''}

    ${stress ? stressCard(stress) : ''}

    <section class="card">
      <h2>Activity</h2>
      <div class="tiles">
        ${tile('Steps', fmtN(d.activity.steps))}
        ${tile('Distance', fmtN(d.activity.distanceKm, 2), 'km')}
        ${tile('Calories', fmtN(d.activity.calories), 'kcal')}
        ${tile('Active Zone Min', fmtN(d.activity.azm), '', d.activity.azm != null ? `fat burn ${d.activity.azmZones.fat ?? 0} · cardio ${d.activity.azmZones.cardio ?? 0} · peak ${d.activity.azmZones.peak ?? 0}` : '')}
        ${tile('Floors', fmtN(d.activity.floors))}
        ${tile('Training load', d.load.acwr != null ? fmtN(d.load.acwr, 2) : '–', '', d.load.acwr != null ? loadLabel(d.load.acwr) : 'needs 10+ days', true)}
      </div>
      ${d.exercises.length ? `<h3>Workouts</h3><div class="list">${d.exercises.map((e) => `
        <div class="ex"><div><b>${esc(e.name || prettyEnum(e.type))}</b><div class="small muted">${fmtTime(e.start)} · ${Math.round(e.activeMin)} min${e.distanceKm ? ` · ${fmtN(e.distanceKm, 2)} km` : ''}</div></div>
        <div class="small" style="text-align:right">${e.avgHr ? `${e.avgHr} bpm avg` : ''}<br>${e.calories ? `${fmtN(e.calories)} kcal` : ''}</div></div>`).join('')}</div>` : ''}
    </section>

    <section class="card">
      <h2>Heart rate <span class="small muted">${d.hr ? `${fmtN(d.hr.avg)} avg · ${fmtN(d.hr.min)}–${fmtN(d.hr.max)} bpm` : ''}</span></h2>
      <div id="hr-chart"></div>
      <h3>Time in heart-rate zones <span class="est">est.</span></h3>
      <div class="zones">
        ${d.model.zones.map((zz, i) => `<div class="zone"><span>${zz.name} <span class="muted">${zz.from}+</span></span>
          <div class="bar-bg"><div class="bar-fg" style="width:${(z[i] / zMax) * 100}%"></div></div><span class="n">${z[i] < 60 ? `${z[i]} min` : fmtHM(z[i])}</span></div>`).join('')}
      </div>
      <p class="small muted" style="margin:8px 0 0">Zones use heart-rate reserve (Karvonen) with max HR ${d.model.maxHr}${d.settings.maxHr ? '' : ' (from age)'} and resting HR ${Math.round(d.model.rest)}. You can change both in Settings.</p>
    </section>

    <section class="card">
      <h2>Vitals</h2>
      <div class="tiles">
        ${vitalTile('Resting HR', vit.rhr, 'bpm', 0, false)}
        ${vitalTile('HRV (RMSSD)', vit.hrv, 'ms', 1, true)}
        ${vitalTile('Breathing rate', vit.resp, 'br/min', 1, false)}
        ${tile('Skin temp', vit.tempDev.value == null ? '–' : signed(vit.tempDev.value, 1), '°C', 'vs your baseline')}
        ${vitalTile('VO₂ max', vit.vo2max, '', 1, true, vit.vo2max.level ? prettyEnum(vit.vo2max.level) : '')}
      </div>
    </section>

    ${spo2Card(d)}

    <section class="card">
      <h2>Sleep debt <span class="est">est.</span></h2>
      <div class="tiles">
        ${tile('Last 7 nights', d.sleepDebtMin == null ? '–' : fmtHM(d.sleepDebtMin), '', `goal ${d.settings.sleepGoalH} h per night`)}
        ${tile('Bedtime consistency', d.bedtimeVariabilityMin == null ? '–' : `±${d.bedtimeVariabilityMin}`, 'min', 'spread of your bedtimes')}
      </div>
    </section>`;

  bindDateBar(rt, renderToday);
  bindSpo2(renderToday);
  bindCheckin(() => { state.forceCheckin = false; renderToday(); });
  bindOpenCheckin(renderToday);
  const zones = d.model.zones;
  lineChart(document.getElementById('hr-chart'), {
    points: heart.points, xDomain: [0, 1440], maxGap: 10, height: 190,
    xTicks: [0, 360, 720, 1080, 1440], xFmt: minuteFmt,
    bands: [{ from: zones[2].from, to: zones[4].to }],
    tipFmt: (x, y) => `<b>${Math.round(y)} bpm</b> · ${minuteFmt(x)}`,
    emptyText: 'No heart-rate data for this day',
  });
  if (stress) drawStress(stress);
}

// ---------- stress (docs/STRESS.md) ----------
const STRESS_LEVELS = [['rest', 'Rest', '0–25'], ['low', 'Low', '26–50'], ['medium', 'Medium', '51–75'], ['high', 'High', '76–100']];
const stressWord = (lvl) => ({ rest: 'calm', low: 'low', medium: 'medium', high: 'high' }[lvl] || '');

function stressCard(st) {
  const c = st.day.counts;
  const still = c.rest + c.low + c.medium + c.high;
  const seg = (k) => (still ? (c[k] / still) * 100 : 0);
  const ref = st.reference;
  return `<section class="card" id="stress-card">
    <h2><span>Stress <span class="est">est.</span></span><span class="small muted">${st.day.avg != null ? `daytime avg ${st.day.avg}` : ''}</span></h2>
    <div class="stress-head">
      <div class="stress-score lvl-${st.level || 'none'}"><b>${st.score ?? '–'}</b><span>${st.level ? stressWord(st.level) : 'not enough data'}</span></div>
      <div class="stress-parts">${st.parts.map((p) => `<div class="sp"><span>${esc(p.label)}</span><div class="bar-bg"><div class="bar-fg lvl-${levelKey(p.value)}" style="width:${Math.max(2, p.value)}%"></div></div><span class="n">${p.value}</span></div>`).join('') || '<p class="small muted">Needs heart-rate minutes, HRV or a check-in.</p>'}</div>
    </div>
    <h3>Through the day</h3>
    <div id="stress-chart"></div>
    ${still ? `<div class="stressbar" role="img" aria-label="Still minutes: ${STRESS_LEVELS.map(([k, n]) => `${n} ${c[k]} min`).join(', ')}">${STRESS_LEVELS.map(([k]) => (c[k] ? `<i class="lvl-${k}" style="width:${seg(k)}%"></i>` : '')).join('')}</div>
    <div class="legend">${STRESS_LEVELS.map(([k, n, r]) => `<span><i class="lvl-${k}"></i>${n} ${r} · ${minText(c[k])}</span>`).join('')}<span><i style="background:var(--surface-2);border:1px solid var(--muted)"></i>Moving ${minText(c.active)}</span></div>` : ''}
    ${st.day.longestHighMin >= 10 ? `<p class="small" style="margin:8px 0 0">Longest high-stress stretch: <b>${st.day.longestHighMin} min</b>${st.day.peak ? ` · peak ${st.day.peak.value} at ${minuteFmt(st.day.peak.minute)}` : ''}</p>` : ''}
    ${st.why.length ? `<ul class="notes">${st.why.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
    <details class="small muted" style="margin-top:8px"><summary>How this is calculated</summary>
      <p>Your Fitbit only measures HRV while you sleep, so daytime stress comes from your heart rate: minutes when it is higher than usual <b>while you are not moving</b> (no steps, no workout, not asleep). Extra beats you can't explain with movement are a known sign of mental strain.</p>
      <p>Per minute: stress = 25 + 25 × (HR − resting HR − ${fmtN(ref.median, 1)}) ÷ ${fmtN(ref.spread, 1)}, capped to 0–100. ${ref.personal ? `${fmtN(ref.median, 1)} and ${fmtN(ref.spread, 1)} bpm are your own normal and spread from the last ${ref.days} days.` : 'Those two numbers are starting values; after 3 days they are learned from your own data.'} Resting HR today: ${fmtN(ref.restingHr)} bpm.</p>
      <p>Daily score = daytime 40 % + night HRV &amp; resting HR vs your baseline 30 % + sleep 15 % + your check-ins 15 % (missing parts are left out).</p>
      ${st.stepsKnown ? '' : '<p><b>No step data for this day yet</b>, so walking can\'t be told apart from stress. Treat this day\'s number with care.</p>'}
      <p>${Object.values(st.sources).slice(0, 4).map((x) => esc(x.short)).join(' · ')}</p>
    </details>
  </section>`;
}
const levelKey = (v) => (v == null ? 'none' : v <= 25 ? 'rest' : v <= 50 ? 'low' : v <= 75 ? 'medium' : 'high');

function drawStress(st) {
  const node = document.getElementById('stress-chart');
  if (!node) return;
  // 15-minute buckets: bar height = average stress of the still minutes, colour = level
  const B = 15, n = 1440 / B;
  const sum = new Array(n).fill(0), cnt = new Array(n).fill(0);
  for (const [m, v] of st.points) if (v != null) { const i = Math.min(n - 1, Math.floor(m / B)); sum[i] += v; cnt[i]++; }
  const avg = sum.map((x, i) => (cnt[i] >= 3 ? Math.round(x / cnt[i]) : null));
  const labels = avg.map((_, i) => i * B);
  barChart(node, {
    labels, height: 150, yMax: 100, xEvery: 24, xFmt: (m) => minuteFmt(m + B), // ticks land on 06:00, 12:00, 18:00, 24:00
    series: STRESS_LEVELS.map(([k, name]) => ({ key: k, name, cls: 'lvl-' + k, values: avg.map((v) => (levelKey(v) === k ? Math.max(v, 3) : null)) })),
    tipFmt: (i) => (avg[i] == null ? `${minuteFmt(labels[i])}–${minuteFmt(labels[i] + B)}<br>moving, asleep or no data` : `<b>${avg[i]}</b> ${stressWord(levelKey(avg[i]))}<br>${minuteFmt(labels[i])}–${minuteFmt(labels[i] + B)} · ${cnt[i]} still min`),
    emptyText: 'No still, awake minutes with heart rate for this day',
  });
}
const minText = (m) => (m < 60 ? `${m} min` : fmtHM(m));

function vitalTile(name, v, unit, dec, upIsGood, extra = '') {
  // Dot only colours changes bigger than half your usual day-to-day spread
  const dot = v.z == null || Math.abs(v.z) < 0.5 ? 'flat' : deltaDot(v.z, upIsGood);
  const delta = v.delta != null ? `<span class="dot ${dot}" style="display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:4px"></span>${signed(v.delta, dec + 1)} vs ${fmtN(v.baseline, dec + 1)} baseline` : '';
  return tile(name, fmtN(v.value, dec), unit, [delta, extra].filter(Boolean).join('<br>'));
}

function loadLabel(acwr) {
  if (acwr < 0.8) return 'below your usual load';
  if (acwr <= 1.3) return 'in your usual range';
  if (acwr <= 1.5) return 'higher than usual';
  return 'big spike, injury risk';
}

function spo2Card(d) {
  const s = d.spo2;
  const band = s.everReceived ? `
    <div class="tiles">
      ${tile('Average', fmtN(s.avg, 1), '%', 'during sleep')}
      ${tile('Range', s.low != null ? `${fmtN(s.low, 1)}–${fmtN(s.high, 1)}` : '–', '%')}
      ${tile('Lowest minute', fmtN(s.sampleMin, 1), '%', `${s.samples} valid minutes`)}
      ${tile('Minutes below 90%', fmtN(s.minutesBelow90), '', s.minutesBelow90 > 0 ? 'Talk to a doctor if this happens often' : '')}
    </div>` : `<p class="small muted" style="margin:0 0 10px">Your Fitbit doesn’t send SpO₂ in your country, so measure it with a fingertip pulse oximeter (about €15–30) and FitPulse keeps the history.</p>`;
  const r = s.readings || [];
  return `<section class="card" id="spo2-card"><h2><span>Blood oxygen (SpO₂)</span>${s.everReceived ? '<span class="small muted">from your Fitbit</span>' : ''}</h2>
    ${band}
    <div class="measure">
      <div class="measure-live"><span class="measure-num" id="ox-val">${r[0] ? fmtN(r[0].pct, 0) : '–'}</span><span class="measure-unit">%</span>
        <div class="small muted" id="ox-sub">${r[0] ? `last reading ${fmtDay(new Date(r[0].ts).toISOString().slice(0, 10), { day: 'numeric', month: 'short' })} ${fmtTime(r[0].ts)}${r[0].pr ? ` · pulse ${r[0].pr}` : ''}` : 'no reading yet'}</div></div>
      <div class="measure-actions">
        ${bleSupported() ? '<button class="btn primary" id="ox-connect" type="button">Connect oximeter</button>' : ''}
        ${state.status?.demo ? '<button class="btn" id="ox-sim" type="button">Simulate (demo)</button>' : ''}
        <form class="ox-manual" id="ox-form"><input type="number" inputmode="decimal" min="70" max="100" step="1" placeholder="SpO₂ %" id="ox-pct" aria-label="SpO₂ percent" required><input type="number" inputmode="numeric" min="30" max="220" placeholder="Pulse" id="ox-pr" aria-label="Pulse (optional)"><button class="btn" type="submit">Save</button></form>
      </div>
    </div>
    <div id="ox-msg" class="small" role="status"></div>
    ${r.length > 1 ? `<div class="readings">${r.slice(0, 6).map((x) => `<span class="pill${x.pct < 92 ? ' warn' : ''}"><b>${fmtN(x.pct, 0)}%</b> ${fmtDay(new Date(x.ts).toISOString().slice(0, 10), { day: 'numeric', month: 'short' })} ${fmtTime(x.ts)}</span>`).join('')}</div>` : ''}
    <details class="small muted" style="margin-top:8px"><summary>Which oximeter works with Bluetooth?</summary>
      <p>Any oximeter that supports the standard <b>Bluetooth Pulse Oximeter profile</b> (0x1822), and many cheap ones that use the BerryMed protocol. Use Chrome on Android (iPhone browsers can’t use Bluetooth). Sit still, keep the finger warm, and wait ~20 seconds: FitPulse saves the steady middle value. Every other oximeter: type the number in.</p>
      <p>Normal at rest is about 95–100 %. Repeated readings under 92 % at rest are a reason to see a doctor. A fingertip oximeter is more accurate than a wrist band, but still not a medical diagnosis.</p>
    </details>
  </section>`;
}

let oximeter = null;
function bindSpo2(rerender) {
  const msg = (t, err) => { const m = document.getElementById('ox-msg'); if (m) { m.textContent = t; m.style.color = err ? 'var(--critical)' : 'var(--text-2)'; } };
  const save = async (samples, source) => {
    await api('/api/spo2', { method: 'POST', body: { samples, source } });
    msg(`Saved ${samples.length > 1 ? `${samples.length} readings` : `${samples[0][1]} %`}.`);
  };
  const form = document.getElementById('ox-form');
  if (form) form.onsubmit = async (e) => {
    e.preventDefault();
    const pct = Number(document.getElementById('ox-pct').value), pr = Number(document.getElementById('ox-pr').value) || null;
    try { await save([[Date.now(), pct, pr]], 'manual'); setTimeout(rerender, 700); } catch (err) { msg(err.message, true); }
  };
  const start = async (sim) => {
    const { Oximeter } = await import('./oximeter.js');
    oximeter?.disconnect();
    oximeter = new Oximeter();
    let savedAt = 0;
    oximeter.addEventListener('reading', (e) => {
      const v = document.getElementById('ox-val'), sub = document.getElementById('ox-sub');
      if (v) v.textContent = Math.round(e.detail.spo2);
      const steady = oximeter.stable(20);
      if (sub) sub.textContent = `live${e.detail.pr ? ` · pulse ${e.detail.pr}` : ''}${steady ? ` · steady ${steady} %` : ' · hold still…'}`;
      // save one steady value per minute while measuring
      if (steady && Date.now() - savedAt > 60000) { savedAt = Date.now(); save([[Date.now(), steady, e.detail.pr]], 'oximeter').catch(() => {}); }
    });
    oximeter.addEventListener('state', (e) => { if (e.detail.state === 'idle' && e.detail.detail) msg(e.detail.detail); });
    try {
      if (sim) oximeter.simulate(); else await oximeter.connect();
      msg('Connected. Keep your hand still for about 20 seconds.');
      const b = document.getElementById('ox-connect') || document.getElementById('ox-sim');
      if (b) { b.textContent = 'Stop measuring'; b.onclick = () => { oximeter.disconnect(); rerender(); }; }
    } catch (err) {
      msg(err.name === 'NotFoundError' ? 'No oximeter picked. Turn it on (finger inside) and try again.' : err.message, true);
    }
  };
  const c = document.getElementById('ox-connect'); if (c) c.onclick = () => start(false);
  const sim = document.getElementById('ox-sim'); if (sim) sim.onclick = () => start(true);
}

const prettyEnum = (s) => (s ? s.toLowerCase().replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase()) : '');

// ---------- Sleep ----------
async function renderSleep() {
  const q = state.date ? `?date=${state.date}` : '';
  const d = await api('/api/sleep' + q);
  const rt = state.realToday || d.date;
  const s = d.sleep;
  const st = s?.stageMinutes || {};
  const staged = (st.deep || 0) + (st.light || 0) + (st.rem || 0);
  const share = (v) => (staged ? Math.round((v / staged) * 100) + '%' : '');
  $view.innerHTML = `
    ${dateBar(d.date, rt)}
    ${!s ? '<div class="card"><div class="chart-empty">No sleep recorded for this night.</div></div>' : `
    <section class="card">
      <h2>${fmtTime(s.start)} → ${fmtTime(s.end)} <span class="small muted">night ending ${fmtDay(d.date)}</span></h2>
      <div class="tiles">
        ${tile('Asleep', fmtHM(s.asleepMin))}
        ${tile('Sleep score', fmtN(s.score), '/100', '', true)}
        ${tile('Efficiency', fmtN(s.efficiency), '%', `in bed ${fmtHM(s.inBedMin)}`)}
        ${tile('Deep + REM', fmtN(s.restorativePct), '%', 'of sleep')}
        ${tile('Awake', fmtHM(s.awakeMin), '', s.awakenings ? `${s.awakenings} short awakenings` : '')}
        ${s.napMin ? tile('Naps', fmtHM(s.napMin)) : ''}
      </div>
    </section>
    <section class="card">
      <h2>Sleep stages</h2>
      <div id="hypno"></div>
      <div class="legend">
        <span><i style="background:var(--series-1)"></i>Deep ${fmtHM(st.deep)} ${share(st.deep)}</span>
        <span><i style="background:var(--series-2)"></i>REM ${fmtHM(st.rem)} ${share(st.rem)}</span>
        <span><i style="background:var(--series-3)"></i>Light ${fmtHM(st.light)} ${share(st.light)}</span>
        <span><i style="background:var(--series-4)"></i>Awake ${fmtHM(st.awake)}</span>
      </div>
    </section>
    <section class="card"><h2>Heart rate during sleep</h2><div id="sleep-hr"></div></section>
    <section class="card"><h2>SpO₂ during sleep</h2><div id="sleep-spo2"></div></section>`}`;
  bindDateBar(rt, renderSleep);
  if (!s) return;
  hypnogram(document.getElementById('hypno'), s.stages, { timeFmt: fmtTime });
  lineChart(document.getElementById('sleep-hr'), {
    points: d.hr, maxGap: 10 * 60000, height: 160, xDomain: [s.start, s.end],
    xTicks: hourTicks(s.start, s.end), xFmt: fmtTime,
    tipFmt: (x, y) => `<b>${Math.round(y)} bpm</b> · ${fmtTime(x)}`,
  });
  lineChart(document.getElementById('sleep-spo2'), {
    points: d.spo2, maxGap: 15 * 60000, height: 150, xDomain: [s.start, s.end], dots: d.spo2.length < 60,
    xTicks: hourTicks(s.start, s.end), xFmt: fmtTime, refLine: d.spo2.length ? { y: 90, label: '90%' } : null,
    yDomain: d.spo2.length ? [Math.min(88, ...d.spo2.map((p) => p[1])) - 1, 100] : undefined,
    tipFmt: (x, y) => `<b>${y}%</b> · ${fmtTime(x)}`,
    emptyText: 'No SpO₂ readings for this night (not supported in your region, or the band was loose)',
  });
}

function hourTicks(a, b) {
  const out = [];
  const h = new Date(a); h.setMinutes(0, 0, 0);
  const step = Math.max(1, Math.ceil((b - a) / 3600e3 / 5)) * 3600e3;
  for (let t = h.getTime() + 3600e3; t < b; t += step) out.push(t);
  return out;
}

// ---------- Trends ----------
async function renderTrends() {
  const [t, str] = await Promise.all([api(`/api/trends?days=${state.trendDays}`), api('/api/strength').catch(() => null)]);
  const days = t.days;
  const labels = days.map((x) => x.date);
  const short = (dd) => fmtDay(dd, state.trendDays > 31 ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'numeric' });
  const avg = (k) => { const v = days.map((x) => x[k]).filter((x) => x != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };

  const charts = [
    ['recovery', 'Recovery', '', 0, true, 'line'],
    ['stressScore', 'Stress score', '', 0, true, 'line'],
    ['strain', 'Body load (strain)', 'of 21', 1, true, 'bar'],
    ['hrv', 'HRV', 'ms', 1, false, 'line'],
    ['rhr', 'Resting heart rate', 'bpm', 0, false, 'line'],
    ['spo2', 'SpO₂ average', '%', 1, false, 'line'],
    ['resp', 'Breathing rate', 'br/min', 1, false, 'line'],
    ['tempDev', 'Skin temperature vs baseline', '°C', 2, false, 'line'],
    ['steps', 'Steps', '', 0, false, 'bar'],
    ['azm', 'Active Zone Minutes', '', 0, false, 'bar'],
    ['calories', 'Calories burned', 'kcal', 0, false, 'bar'],
    ['vo2max', 'VO₂ max', '', 1, false, 'line'],
    ['energy', 'Energy (check-ins)', '/5', 1, false, 'line'],
    ['stress', 'Stress (check-ins)', '/5', 1, false, 'line'],
  ];

  $view.innerHTML = `
    <div class="datebar"><h1 style="margin:0">Trends</h1>
      <div class="seg" id="range">${[7, 30, 90, 180].map((n) => `<button data-n="${n}" class="${n === state.trendDays ? 'on' : ''}">${n}d</button>`).join('')}</div></div>
    <section class="card">
      <h2>Sleep <span class="small muted">avg ${fmtHM(avg('sleepMin'))} · score ${fmtN(avg('sleepScore'))}</span></h2>
      <div id="t-sleep"></div>
      <div class="legend">
        <span><i style="background:var(--series-1)"></i>Deep</span><span><i style="background:var(--series-2)"></i>REM</span>
        <span><i style="background:var(--series-3)"></i>Light</span><span><i style="background:var(--series-4)"></i>Awake</span>
      </div>
    </section>
    ${str?.volume && str.used?.length ? volumeCard(str.volume) : ''}
    ${str?.summaries?.length ? `<section class="card" id="strength-card"><h2><span>Strength · estimated max <span class="est">est.</span></span><span class="small muted" id="str-best"></span></h2>
      <div class="seg str-seg" id="str-ex">${str.summaries.map((x, i) => `<button type="button" data-i="${i}" class="${i === 0 ? 'on' : ''}">${esc(x.exercise)}</button>`).join('')}</div>
      <div id="str-chart" style="margin-top:10px"></div>
      <p class="small muted" style="margin:8px 0 0">Best estimated one-rep max per day, from your logged sets (Epley + Brzycki, counting reps left in the tank). Log sets on the Live tab during a workout.</p></section>` : ''}
    <div class="grid2">
    ${charts.map(([k, name, unit, dec, est]) => `<section class="card"><h2><span>${name} ${est ? '<span class="est">est.</span>' : ''}</span><span class="small muted">avg ${fmtN(avg(k), dec)} ${unit}</span></h2><div id="t-${k}"></div></section>`).join('')}
    </div>`;

  const drawStrength = (i) => {
    const sm = str.summaries[i];
    for (const b of $view.querySelectorAll('#str-ex button')) b.classList.toggle('on', Number(b.dataset.i) === i);
    const best = document.getElementById('str-best');
    if (best) best.textContent = sm.best ? `best ${fmtN(sm.best.e1rm, 1)} kg · ${fmtDay(sm.best.date, { day: 'numeric', month: 'short' })}` : '';
    const h = sm.history;
    const idx = h.map((x, k) => [k, x.e1rm]);
    lineChart(document.getElementById('str-chart'), {
      points: idx, height: 170, xDomain: [0, Math.max(1, h.length - 1)], dots: true,
      xTicks: idx.filter(([k]) => (h.length - 1 - k) % Math.max(1, Math.ceil(h.length / 5)) === 0).map(([k]) => k),
      xFmt: (k) => fmtDay(h[k].date, { day: 'numeric', month: 'numeric' }), yFmt: (v) => `${v}`,
      tipFmt: (k, v) => `<b>${fmtN(v, 1)} kg</b> est. max<br>${fmtN(h[k].weightKg, 1)} kg × ${h[k].reps}${h[k].rir != null ? ` @${h[k].rir} RIR` : ''} · ${fmtDay(h[k].date)}`,
      emptyText: 'No sets logged yet',
    });
  };
  if (str?.summaries?.length) { drawStrength(0); for (const b of $view.querySelectorAll('#str-ex button')) b.onclick = () => drawStrength(Number(b.dataset.i)); }
  for (const b of $view.querySelectorAll('#range button')) b.onclick = () => { state.trendDays = Number(b.dataset.n); renderTrends(); };

  const sleepSeries = [['deep', 'Deep', ''], ['rem', 'REM', 's2'], ['light', 'Light', 's3'], ['awake', 'Awake', 's4']];
  barChart(document.getElementById('t-sleep'), {
    labels, height: 190, xFmt: short,
    series: sleepSeries.map(([key, name, cls]) => ({ key, name, cls, values: days.map((x) => (x[key] != null ? x[key] / 60 : null)) })),
    yFmt: (v) => `${v}h`,
    tipFmt: (i) => { const x = days[i]; return `<b>${fmtDay(x.date)}</b><br>Asleep ${fmtHM(x.sleepMin)} · score ${fmtN(x.sleepScore)}<br>Deep ${fmtHM(x.deep)} · REM ${fmtHM(x.rem)}<br>Light ${fmtHM(x.light)} · Awake ${fmtHM(x.awake)}`; },
    emptyText: 'No sleep data in this range',
  });

  for (const [k, name, unit, dec, , kind] of charts) {
    const node = document.getElementById(`t-${k}`);
    const tipFmt = (date, v) => `<b>${fmtN(v, dec)} ${unit}</b> · ${fmtDay(date)}`;
    if (kind === 'bar') {
      barChart(node, {
        labels, height: 150, xFmt: short,
        series: [{ key: k, name, values: days.map((x) => x[k]) }],
        yFmt: (v) => (v >= 10000 ? `${v / 1000}k` : v),
        tipFmt: (i) => tipFmt(days[i].date, days[i][k]),
        emptyText: 'No data in this range',
      });
    } else {
      const idx = days.map((x, i) => [i, x[k]]);
      lineChart(node, {
        points: idx, height: 150, xDomain: [0, days.length - 1], dots: days.length <= 31,
        xTicks: idx.filter(([i]) => (days.length - 1 - i) % Math.ceil(days.length / 6) === 0).map(([i]) => i),
        xFmt: (i) => short(days[i].date),
        yDomain: k === 'recovery' || k === 'stressScore' ? [0, 100] : k === 'energy' || k === 'stress' ? [1, 5] : undefined,
        tipFmt: (i, v) => tipFmt(days[i].date, v),
        emptyText: k === 'spo2' ? 'No SpO₂ data (see the Today page)' : 'No data in this range',
      });
    }
  }
}

function volumeCard(v) {
  const max = Math.max(24, ...v.muscles.map((m) => m.sets));
  const pct = (x) => `${(x / max) * 100}%`;
  return `<section class="card" id="volume-card"><h2><span>Hard sets per muscle · last 7 days</span><span class="small muted">target 10–20</span></h2>
    <div class="vol">${v.muscles.map((m) => `<div class="vol-row"><span class="vol-name">${m.muscle}</span>
      <div class="vol-bar"><i class="vol-band" style="left:${pct(10)};width:${pct(10)}"></i><i class="vol-fill v-${m.status}" style="width:${pct(m.sets)}"></i></div>
      <span class="vol-n">${fmtN(m.sets, m.sets % 1 ? 1 : 0)}</span></div>`).join('')}</div>
    <div class="legend"><span><i class="v-low"></i>under 10</span><span><i class="v-good"></i>10–20</span><span><i class="v-high"></i>over 20</span><span><i style="background:var(--surface-2);border:1px solid var(--border)"></i>shaded = target</span></div>
    <p class="small muted" style="margin:8px 0 0">Hard sets = working sets within ~4 reps of failure. Main muscle counts 1, helping muscles ½ (bench press: chest 1, triceps ½, shoulders ½). About 10–20 hard sets per muscle per week works well for muscle growth (Schoenfeld et al. 2017).${v.unmapped ? ` ${v.unmapped} sets from exercises FitPulse couldn’t map to a muscle are not counted.` : ''}</p>
  </section>`;
}

// ---------- Settings ----------
async function renderSettings(params) {
  const [diag, set, pushInfo] = await Promise.all([api('/api/diagnostics'), api('/api/settings'), api('/api/push/key')]);
  const c = diag.connection;
  updateSyncLabel(c);
  const s = set.saved;
  const err = params.get('error');
  const errText = err === 'account_not_linked'
    ? 'Your Google account isn’t linked to a Google Health profile yet. Open the Google Health app on your phone, sign in with Google, finish the Fitbit migration, and then connect again.'
    : err === 'access_denied' ? 'You cancelled the Google sign-in.'
    : err === 'google_not_configured' ? 'The server has no Google OAuth keys yet. Put GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in the server env file and restart (README step 2).' : err;
  const daysLeft = c.refreshExpiresAt ? Math.round((c.refreshExpiresAt - Date.now()) / 86400e3) : null;

  $view.innerHTML = `
    <h1>Settings</h1>
    ${params.get('connected') ? '<div class="banner ok">Connected. The first sync is running and can take a minute or two for 60 days of data.</div>' : ''}
    ${errText ? `<div class="banner err">${esc(errText)}</div>` : ''}

    <section class="card">
      <h2>Fitbit connection <span class="small muted">via Google Health API</span></h2>
      ${c.demo ? '<div class="banner warn">Demo mode: the data is generated, and Google isn’t used. Set <code>DEMO=0</code> and add your Google credentials to <code>.env</code> to use your real Fitbit.</div>' : c.connected ? `
        <p><span class="status good">Connected</span> ${c.identity?.healthUserId ? `<span class="small muted">· health user ${esc(c.identity.healthUserId.slice(0, 10))}…</span>` : ''}</p>
        <p class="small muted">Last sync: ${ago(c.lastSync?.at)}${c.lastSync?.failed?.length ? ` · ${c.lastSync.failed.length} types failed (see below)` : ''} · runs every ${c.syncEveryMin} min · time zone ${esc(c.tz)}</p>
        ${daysLeft != null && daysLeft < 30 ? `<div class="banner warn">Google will expire this login in about ${daysLeft} days. That happens when the OAuth app is in “Testing” mode. Publish the app (“In production”) in Google Cloud so the login stops expiring. The README explains how.</div>` : ''}
        ${c.devices.map((dv) => `<div class="ex"><div><b>${esc(dv.version || 'Fitbit device')}</b><div class="small muted">last synced to Google ${ago(Date.parse(dv.lastSyncTime))}</div></div><div class="small" style="text-align:right">${dv.battery != null ? `battery ${dv.battery}%` : esc(prettyEnum(dv.batteryStatus))}<br><a href="#/band">Find band →</a></div></div>`).join('')}
        <div class="row" style="margin-top:12px">
          <button class="btn primary" id="sync-now">Sync now</button>
          <button class="btn" id="sync-full">Re-download history</button>
          <button class="btn danger" id="disconnect">Disconnect</button>
        </div>` : `
        <p class="small">Sign in with the Google account that your Fitbit is linked to. FitPulse asks for read-only access to activity, health metrics, sleep, profile and settings.</p>
        <p class="small muted">Before this works, your Fitbit has to be moved to a Google account and opened once in the <b>Google Health</b> app. The redirect URI to register in Google Cloud is <code>${esc(c.redirectUri)}</code>.</p>
        ${c.googleConfigured ? '<a class="btn primary" href="/auth/google">Connect Fitbit (Google)</a>' : '<div class="banner warn">Google OAuth keys are not set on the server yet. Create them in Google Cloud (README step 2), put them in the env file and restart the service. Then this button appears.</div>'}`}
    </section>

    <section class="card">
      <h2>About you <span class="small muted">used for heart-rate zones and strain</span></h2>
      <form class="form" id="settings-form">
        <label>Age <input name="age" type="number" min="10" max="100" placeholder="${set.settings.age}" value="${s.age ?? ''}"></label>
        <label>Sex <select name="sex"><option value="male" ${set.settings.sex === 'male' ? 'selected' : ''}>Male</option><option value="female" ${set.settings.sex === 'female' ? 'selected' : ''}>Female</option></select></label>
        <label>Weight (kg) <input name="weightKg" type="number" min="25" max="300" step="0.1" value="${s.weightKg ?? ''}" placeholder="${set.settings.weightKg}"></label>
        <label>Max heart rate <input name="maxHr" type="number" min="120" max="230" value="${s.maxHr ?? ''}" placeholder="from age"></label>
        <label>Sleep goal (hours) <input name="sleepGoalH" type="number" min="4" max="12" step="0.25" value="${s.sleepGoalH ?? ''}" placeholder="${set.settings.sleepGoalH}"></label>
        <label>Time zone <input name="tz" value="${esc(set.tz)}" placeholder="Europe/Berlin"></label>
      </form>
      <div class="row" style="margin-top:12px"><button class="btn primary" id="save-settings">Save</button><span id="saved" class="small muted"></span></div>
    </section>

    <section class="card">
      <h2>Find my band</h2>
      <p class="small muted">Last known place on a map, a hot/cold Bluetooth search, and an alarm if you walk away without it.</p>
      <a class="btn" href="#/band">Open Find my band →</a>
    </section>

    ${coachSettingsHtml({ ...set, subscriptions: pushInfo.subscriptions })}

    <section class="card">
      <h2>Diagnostics <span class="small muted">what Google returned per data type</span></h2>
      <div style="overflow-x:auto"><table class="diag">
        <thead><tr><th>Data type</th><th>Last OK</th><th>Points</th><th>Status</th></tr></thead>
        <tbody>${diag.status.length ? diag.status.map((r) => `<tr>
          <td><b>${esc(r.type)}</b>${r.sample ? `<details><summary>sample</summary><pre>${esc(JSON.stringify(r.sample, null, 1))}</pre></details>` : ''}</td>
          <td>${ago(r.last_ok)}</td><td>${r.last_count ?? '–'}</td>
          <td class="${r.last_error ? 'err' : ''}">${r.last_error ? esc(r.last_error) : r.last_count === 0 ? '<span class="muted">OK, but empty</span>' : 'OK'}</td></tr>`).join('') : '<tr><td colspan="4" class="muted">No sync has run yet.</td></tr>'}</tbody>
      </table></div>
    </section>

    <section class="card">
      <h2>App</h2>
      <p class="small muted">To install on your phone, open this site in Chrome (Android) and choose “Install app”, or in Safari (iPhone) choose Share → “Add to Home Screen”.</p>
      <button class="btn" id="logout">Log out</button>
    </section>`;

  const on = (id, fn) => { const n = document.getElementById(id); if (n) n.onclick = fn; };
  on('sync-now', () => $syncBtn.click());
  on('sync-full', async () => { if (confirm('Download the full history again? This takes a minute or two.')) { await api('/api/sync?full=1', { method: 'POST' }); $syncBtn.click(); } });
  on('disconnect', async () => { if (confirm('Disconnect your Google account? Data already downloaded stays here.')) { await api('/api/disconnect', { method: 'POST' }); route(); } });
  on('logout', async () => { await api('/api/logout', { method: 'POST' }); renderLogin(); });
  on('save-settings', async () => {
    const f = new FormData(document.getElementById('settings-form'));
    const body = Object.fromEntries(f.entries());
    await api('/api/settings', { method: 'PUT', body });
    document.getElementById('saved').textContent = 'Saved';
  });
  bindCoachSettings();
}

// ---------- v2: check-ins ----------
const SCALES = [
  ['energy', 'Energy', ['Exhausted', 'Tired', 'OK', 'Good', 'Full of energy']],
  ['mood', 'Mood', ['Very low', 'Low', 'OK', 'Good', 'Great']],
  ['stress', 'Stress', ['Calm', 'Relaxed', 'Some', 'High', 'Very high']],
  ['soreness', 'Muscle soreness', ['None', 'A little', 'Some', 'Sore', 'Very sore']],
];
const SLEEPQ = ['sleepQuality', 'Sleep quality', ['Terrible', 'Poor', 'OK', 'Good', 'Excellent']];

function checkinCard(slot) {
  const scales = slot === 'morning' ? [...SCALES, SLEEPQ] : SCALES;
  const title = { morning: 'Good morning! How do you feel?', midday: 'Midday check-in: how are you?', evening: 'Evening check-in: how was your day?' }[slot] || 'How do you feel right now?';
  return `<section class="card checkin" id="checkin" data-slot="${slot}">
    <h2>${title} <button class="linkbtn small" id="ci-skip" type="button">Later</button></h2>
    ${scales.map(([k, label, words]) => `<div class="scale" data-k="${k}">
      <div class="scale-label">${label}</div>
      <div class="scale-btns" role="radiogroup" aria-label="${label}">
        ${words.map((w, i) => `<button type="button" role="radio" aria-checked="false" data-v="${i + 1}" title="${w}"><b>${i + 1}</b><span>${w}</span></button>`).join('')}
      </div></div>`).join('')}
    <label class="toggle"><input type="checkbox" id="ci-ill"> I feel ill (cold, flu, fever…)</label>
    <input id="ci-note" class="note-input" placeholder="Note (optional)" maxlength="500">
    <div class="row" style="margin-top:10px"><button class="btn primary" id="ci-save" type="button">Save check-in</button><span id="ci-msg" class="small muted"></span></div>
  </section>`;
}

function bindCheckin(after) {
  const card = document.getElementById('checkin');
  if (!card) return;
  const vals = {};
  for (const sc of card.querySelectorAll('.scale')) {
    for (const b of sc.querySelectorAll('button')) {
      b.onclick = () => {
        vals[sc.dataset.k] = Number(b.dataset.v);
        for (const x of sc.querySelectorAll('button')) { x.classList.toggle('on', x === b); x.setAttribute('aria-checked', x === b); }
      };
    }
  }
  document.getElementById('ci-skip').onclick = () => { card.remove(); state.forceCheckin = false; };
  document.getElementById('ci-save').onclick = async () => {
    const msg = document.getElementById('ci-msg');
    try {
      await api('/api/checkins', { method: 'POST', body: { ...vals, slot: card.dataset.slot, ill: document.getElementById('ci-ill').checked, note: document.getElementById('ci-note').value || null } });
      card.innerHTML = `<p class="small" style="margin:0"><span class="status good">Logged</span> Thanks! Check-in saved at ${fmtTime(Date.now())}. Your plan is updated.</p>`;
      setTimeout(after, 900);
    } catch (e) { msg.textContent = e.message; }
  };
}

// ---------- v2: coach ----------
const KIND_ICON = { train: '🏋️', rest: '🛌', sleep: '🌙', winddown: '📵', shower: '🚿', caffeine: '☕', checkin: '💬', recover: '💧', breathe: '🧘' };
const dayWord = { green: 'good', yellow: 'moderate', red: 'low', rest: 'low', unknown: '' };

function coachCard(c) {
  return `<section class="card coach">
    <h2>Coach <a href="#/plan" class="small">Full plan →</a></h2>
    <p class="headline"><span class="status ${dayWord[c.dayType]}">${c.dayType === 'rest' ? 'rest' : c.dayType}</span> ${esc(c.headline)}</p>
    ${c.sub ? `<p class="small muted" style="margin:4px 0 0">${esc(c.sub)}</p>` : ''}
    <div class="list" style="margin-top:10px">${c.next.map(itemRow).join('')}</div>
    <div class="row" style="margin-top:10px"><a class="btn" href="#/live">Start a workout</a><button class="btn" id="open-checkin" type="button">Log how I feel</button></div>
  </section>`;
}

function itemRow(i) {
  const time = i.from ? `${fmtTime(i.from)}${i.to ? `–${fmtTime(i.to)}` : ''}` : '';
  return `<div class="item k-${i.kind}${i.done ? ' done' : ''}${i.from && i.from <= Date.now() && (!i.to || i.to > Date.now()) ? ' now' : ''}">
    <div class="item-ico" aria-hidden="true">${KIND_ICON[i.kind] || '•'}</div>
    <div class="item-body"><div class="item-title">${esc(i.title)}</div>
      <div class="small muted">${esc(i.detail || '')}</div>
      ${time && !i.title.includes(time.slice(0, 5)) ? `<div class="small item-time">${time}</div>` : ''}
    </div></div>`;
}

async function renderPlan() {
  const [p, b] = await Promise.all([api('/api/plan'), api('/api/bodyage')]);
  const t = p.strainTarget;
  const nowIdx = p.timeline.findIndex((i) => (i.to || i.from) > p.now);
  $view.innerHTML = `
    <h1>Today’s plan</h1>
    <section class="card coach">
      <p class="headline"><span class="status ${dayWord[p.dayType]}">${p.dayType}</span> ${esc(p.headline)}</p>
      ${p.sub ? `<p class="small muted" style="margin:4px 0 0">${esc(p.sub)}</p>` : ''}
      <div class="tiles" style="margin-top:12px">
        ${tile('Body load target', `${t.low}–${t.high}`, '', `max ${t.max} · now ${p.load.toFixed(1)}`, true)}
        ${tile('Bedtime', fmtTime(p.sleep.bedtime), '', `wake ${fmtTime(p.sleep.wake)} (${esc(p.sleep.wakeSource)})`)}
        ${tile('Sleep need', fmtHM(p.sleep.needMin), '', 'tonight', true)}
      </div>
      <details style="margin-top:8px"><summary>Why this target?</summary><ul class="small">${t.reasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>
        <ul class="small">${p.sleep.reasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul></details>
      ${p.missing.length ? `<p class="small muted">Missing: ${p.missing.map(esc).join(', ')}.</p>` : ''}
    </section>

    ${p.checkinDue ? checkinCard(p.checkinDue) : ''}

    <section class="card">
      <h2>Timeline</h2>
      <div class="timeline">
        ${p.items.filter((i) => !i.from).map((i) => planItem(i, p)).join('')}
        ${p.timeline.map((i, k) => (k === nowIdx ? `<div class="now-marker"><span>now ${fmtTime(p.now)}</span></div>` : '') + planItem(i, p)).join('')}
      </div>
    </section>

    <section class="card">
      <h2>Body age <span class="est">est.</span></h2>
      <div class="bodyage">
        <div class="ba-num">${fmtN(b.bodyAge, 1)}<small> years</small></div>
        <div class="small">${b.delta == null ? '' : b.delta < 0 ? `<span class="status good">${fmtN(-b.delta, 1)} years younger</span> than your real age (${b.realAge})` : b.delta > 0 ? `<span class="status low">${fmtN(b.delta, 1)} years older</span> than your real age (${b.realAge})` : `Same as your real age (${b.realAge})`}</div>
      </div>
      <div class="tiles" style="margin-top:10px">
        ${tile('Fitness age', b.fitnessAge == null ? '–' : fmtN(b.fitnessAge, 1), '', b.vo2max ? `VO₂ max ${fmtN(b.vo2max, 1)} · typical for ${b.realAge}: ${fmtN(b.vo2ForAge, 1)}` : 'needs VO₂ max from Fitbit')}
        ${b.components.map((c) => tile(c.label, esc(c.value), '', c.years === 0 ? '±0 years' : `${c.years > 0 ? '+' : '−'}${Math.abs(c.years)} ${Math.abs(c.years) === 1 ? 'year' : 'years'}`)).join('')}
      </div>
      <h3>Last 12 weeks</h3>
      <div id="ba-chart"></div>
      ${b.tips.length ? `<h3>How to lower it</h3><ul class="small">${b.tips.map((x) => `<li><b>${esc(x.label)}</b>${x.years ? ` (+${x.years} y)` : ''}: ${esc(x.tip)}</li>`).join('')}</ul>` : ''}
      <p class="small muted">Fitness age compares your Fitbit VO₂ max with the typical value for each age (FRIEND registry, ~10 % decline per decade). The other lines are FitPulse rules of thumb, shown so you can see exactly where the number comes from.</p>
    </section>

    <section class="card">
      <h2>Today’s check-ins <button class="linkbtn small" id="open-checkin" type="button">+ Add</button></h2>
      ${p.checkins.length ? `<div class="list">${p.checkins.map((c) => `<div class="ex"><div><b>${fmtTime(c.ts)}</b> <span class="muted small">${esc(c.slot)}</span>${c.ill ? ' <span class="status low">ill</span>' : ''}${c.note ? `<div class="small muted">${esc(c.note)}</div>` : ''}</div>
        <div class="small" style="text-align:right">energy ${c.energy ?? '–'} · mood ${c.mood ?? '–'}<br>stress ${c.stress ?? '–'} · soreness ${c.soreness ?? '–'}</div></div>`).join('')}</div>` : '<p class="small muted">No check-ins yet today.</p>'}
    </section>

    <p class="small muted disclaimer">Suggestions are general wellness guidance from your own data, not medical advice. If you have a heart condition or another medical condition, check with a doctor before cold exposure or hard training.</p>`;

  bindCheckin(() => renderPlan());
  bindOpenCheckin(renderPlan);
  for (const d of $view.querySelectorAll('[data-src]')) d.onclick = () => d.nextElementSibling.hidden = !d.nextElementSibling.hidden;
  const hist = b.history.map((h, i) => [i, h.bodyAge]);
  lineChart(document.getElementById('ba-chart'), {
    points: hist, height: 140, xDomain: [0, hist.length - 1], dots: true,
    xTicks: hist.filter(([i]) => i % 3 === 2 || i === hist.length - 1).map(([i]) => i), xFmt: (i) => fmtDay(b.history[i].date, { day: 'numeric', month: 'short' }),
    refLine: { y: b.realAge, label: `real age ${b.realAge}` },
    yDomain: [Math.min(b.realAge, ...b.history.map((h) => h.bodyAge)) - 3, Math.max(b.realAge, ...b.history.map((h) => h.bodyAge)) + 3],
    tipFmt: (i, v) => `<b>${fmtN(v, 1)} y</b> · week of ${fmtDay(b.history[i].date)}`,
  });
}

function planItem(i, p) {
  const src = i.source && p.sources[i.source];
  return `<div class="tl-item">${itemRow(i)}
    ${i.why?.length || src ? `<details class="why"><summary>Why?</summary>
      ${i.why?.length ? `<ul class="small">${i.why.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
      ${src ? `<p class="small"><b>Source:</b> ${esc(src.short)}. ${esc(src.text)}</p>` : ''}</details>` : ''}</div>`;
}

function bindOpenCheckin(rerender) {
  for (const b of $view.querySelectorAll('#open-checkin')) {
    b.onclick = () => { state.forceCheckin = true; if (location.hash.startsWith('#/plan')) { location.hash = '#/'; } else rerender(); };
  }
}

// ---------- v2: live body load ----------
let liveTimer = null;
let monitor = null;
let liveLast = null;
function stopLivePolling() { clearTimeout(liveTimer); liveTimer = null; }

async function renderLive() {
  stopLivePolling();
  monitor ||= new HeartRateMonitor({ post: (samples) => api('/api/live/hr', { method: 'POST', body: { samples } }) });
  hookMonitorSightings();
  $view.innerHTML = `
    <h1>Live body load</h1>
    <section class="card" id="live-main"><div class="loading">Loading…</div></section>
    <section class="card" id="live-hrr" hidden></section>
    <section class="card" id="live-sets" hidden></section>
    <section class="card" id="live-ble"></section>
    <section class="card" id="live-curve-card"><h2>Last 90 minutes</h2><div id="live-curve"></div></section>
    <section class="card" id="live-history"></section>`;
  renderBlePanel();
  monitor.onhr ||= (e) => {
    const { ts, bpm, rmssd } = e.detail;
    liveBuf.push([ts, bpm]);
    while (liveBuf.length && ts - liveBuf[0][0] > 180000) liveBuf.shift();
    const n = document.getElementById('live-bpm');
    if (n) n.textContent = bpm;
    refreshZc(bpm);
    const r = document.getElementById('live-rmssd'); if (r) r.textContent = rmssd ? `live HRV ${Math.round(rmssd)} ms (experimental)` : '';
    const z = zoneFor(bpm, liveLast?.model);
    const zn = document.getElementById('live-zone'); if (zn && z) zn.textContent = `${z.name}${z.label ? ` · ${z.label}` : ''}`;
    const hero = document.querySelector('.wo-hero');
    if (hero && z) {
      hero.className = `wo-hero z${z.i + 1}`;
      hero.querySelectorAll('.zone-strip i').forEach((x, k) => x.classList.toggle('on', k === z.i));
      hero.querySelector('.heart')?.classList.add('beat');
      const src = document.getElementById('live-src'); if (src) src.textContent = 'Live from your band';
    }
    if (!monitor.sparkAt || ts - monitor.sparkAt > 2000) {
      monitor.sparkAt = ts; drawSpark();
      lastHrv = analyseRr(monitor.rr, ts); refreshSensors();
    }
  };
  monitor.addEventListener('hr', monitor.onhr);
  monitor.onstate ||= () => { if (location.hash.startsWith('#/live')) { renderBlePanel(); if (liveLast) drawLive(liveLast); } };
  monitor.addEventListener('state', monitor.onstate);
  await pollLive();
}

async function pollLive() {
  clearTimeout(liveTimer); // only one polling loop, however many places ask for a refresh
  try {
    const l = await api('/api/live');
    liveLast = l;
    drawLive(l);
  } catch (e) {
    if (e.message === 'login') return;
  }
  if (location.hash.startsWith('#/live')) liveTimer = setTimeout(pollLive, monitor?.state === 'connected' ? 5000 : 30000);
}

function zoneFor(bpm, model) {
  if (!model || bpm == null) return null;
  for (let i = 4; i >= 0; i--) if (bpm >= model.zones[i].from) return { i, ...model.zones[i] };
  return { i: -1, name: 'Warm-up', label: '' };
}

function liveHeroHtml(l) {
  const hr = l.hr;
  const ble = monitor?.state === 'connected' && monitor.last && Date.now() - monitor.last.ts < 10000;
  const bpm = ble ? monitor.last.bpm : hr?.bpm;
  const z = zoneFor(bpm, l.model);
  const src = ble ? 'Live from your band' : hr ? `Google · ${hr.ageSec < 120 ? 'just now' : `${Math.round(hr.ageSec / 60)} min ago`}` : 'No heart rate yet';
  return `<div class="wo-hero z${z ? z.i + 1 : 0}">
    <div class="wo-top"><span class="chip" id="wo-type-chip">${esc(l.session.type)}</span><span class="wo-elapsed" id="wo-elapsed">0:00</span></div>
    <div class="wo-bpm"><svg class="heart${ble ? ' beat' : ''}" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21s-7.5-4.6-9.6-9.3C.9 8.3 3 4.5 6.7 4.5c2.1 0 3.6 1.2 4.3 2.6h2c.7-1.4 2.2-2.6 4.3-2.6 3.7 0 5.8 3.8 4.3 7.2C19.5 16.4 12 21 12 21z"/></svg>
      <span id="live-bpm">${bpm ?? '–'}</span><small>bpm</small></div>
    <div id="zc-chip">${zcChipHtml()}</div>
    <div class="wo-zone" id="live-zone">${z ? `${esc(z.name)}${z.label ? ` · ${esc(z.label)}` : ''}` : ''}</div>
    <div class="zone-strip">${[1, 2, 3, 4, 5].map((k) => `<i class="zs${k}${z && z.i + 1 === k ? ' on' : ''}"></i>`).join('')}</div>
    <div class="wo-src small" id="live-src">${src}</div>
    <div id="live-spark"></div>
    <div class="sensor-status" id="sensor-status">${sensorStatusHtml()}</div>
  </div>
  <div class="sensor-grid" id="sensor-grid">${sensorGridHtml()}</div>`;
}

// ---- every sensor we can get during a workout ----
let sensors = null;
let lastHrv = null;
const fmtPace = (kmh) => (!kmh || kmh < 1 ? '–' : (() => { const m = 60 / kmh; return `${Math.floor(m)}:${String(Math.round((m % 1) * 60)).padStart(2, '0')}`; })());
function sensorStatusHtml() {
  const snap = sensors?.snapshot();
  const band = monitor?.state === 'connected';
  const dot = (on, label, title) => `<span class="ss${on ? ' on' : ''}" title="${esc(title || '')}">${label}</span>`;
  return [
    dot(band, 'Band HR', band ? 'Bluetooth heart rate + beat intervals' : 'not connected'),
    dot(snap?.gps.on && snap.gps.fixes > 0, 'GPS', snap?.gps.error || (snap?.gps.accuracy ? `±${snap.gps.accuracy} m` : 'waiting for fix')),
    dot(snap?.motion.on, 'Motion', snap?.motion.error || 'phone accelerometer'),
    dot(snap?.wake.on, 'Screen on', snap?.wake.error || 'wake lock'),
  ].join('');
}
function sensorGridHtml() {
  const snap = sensors?.snapshot();
  const h = lastHrv;
  const a1txt = h?.alpha1 == null ? (h && h.beats >= 64 ? `noisy (${h.artefactPct}% bad beats)` : 'collecting 2 min of beats') : { below: 'below aerobic threshold', between: 'between thresholds', above: 'above anaerobic threshold' }[h.zone];
  const cell = (k, v, unit, sub) => `<div class="sg"><div class="sg-k">${k}</div><div class="sg-v">${v}<small>${unit}</small></div><div class="sg-s">${sub}</div></div>`;
  return [
    cell('HRV', h?.rmssd != null ? Math.round(h.rmssd) : '–', 'ms', 'RMSSD, last minute'),
    cell('DFA α1', h?.alpha1 ?? '–', '', a1txt),
    cell('Distance', snap?.gps.on ? fmtN(snap.gps.distanceKm, 2) : '–', 'km', snap?.gps.error || (snap?.gps.on ? `GPS ±${snap.gps.accuracy ?? '?'} m` : 'GPS off')),
    cell('Pace', fmtPace(snap?.gps.speedKmh), '/km', snap?.gps.speedKmh ? `${fmtN(snap.gps.speedKmh, 1)} km/h` : ''),
    cell('Cadence', snap?.motion.on ? snap.motion.cadence ?? 0 : '–', 'spm', snap?.motion.error || (snap?.motion.on ? 'phone in pocket/armband' : 'motion off')),
    cell('Climb', snap?.gps.on ? snap.gps.climbM : '–', 'm', 'GPS altitude'),
  ].join('');
}
function refreshSensors() {
  const g = document.getElementById('sensor-grid'); if (g) g.innerHTML = sensorGridHtml();
  const st = document.getElementById('sensor-status'); if (st) st.innerHTML = sensorStatusHtml();
}

const liveBuf = []; // [ts, bpm] from Bluetooth, last 3 minutes
function drawSpark() {
  const n = document.getElementById('live-spark');
  if (!n) return;
  const now = Date.now();
  const pts = liveBuf.filter(([t]) => now - t < 120000).map(([t, b]) => [t, b]);
  if (pts.length < 3) { n.innerHTML = ''; return; }
  lineChart(n, { points: pts, xDomain: [Math.min(now - 30000, Math.max(now - 120000, pts[0][0])), now], height: 70, maxGap: 5000, xTicks: [], tipFmt: (x, y) => `<b>${y} bpm</b> · ${fmtTime(x)}` });
}

let woTimer = null;
function tickElapsed(start) {
  clearInterval(woTimer);
  const f = () => {
    const n = document.getElementById('wo-elapsed');
    if (!n) { clearInterval(woTimer); return; }
    const sec = Math.max(0, Math.floor((Date.now() - start) / 1000));
    n.textContent = `${sec >= 3600 ? `${Math.floor(sec / 3600)}:${String(Math.floor(sec / 60) % 60).padStart(2, '0')}` : Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
  };
  f();
  woTimer = setInterval(f, 1000);
}

// ---------- strength: log sets → estimated 1-rep max (src/strength.js) ----------
const lift = { exercise: null, weight: 60, reps: 5, rir: 2, summary: null, sessionId: null, restStart: null, restTimer: null };
try { Object.assign(lift, JSON.parse(localStorage.getItem('fp_lift') || '{}'), { summary: null, sessionId: null, restStart: null, restTimer: null }); } catch { /* ignore */ }
const saveLiftPrefs = () => { try { localStorage.setItem('fp_lift', JSON.stringify({ exercise: lift.exercise, weight: lift.weight, reps: lift.reps, rir: lift.rir })); } catch { /* ignore */ } };

function syncSetsCard(l) {
  const card = document.getElementById('live-sets');
  if (!card) return;
  card.hidden = !l.session;
  if (!l.session) { lift.sessionId = null; clearInterval(lift.restTimer); return; }
  if (lift.sessionId !== l.session.id) { lift.sessionId = l.session.id; renderSetsCard(); }
  else updateRest();
}

async function renderSetsCard() {
  const card = document.getElementById('live-sets');
  if (!card) return;
  const ov = lift.exercises ? null : await api('/api/strength').catch(() => null);
  if (ov) lift.exercises = ov.exercises;
  lift.exercise ||= lift.exercises?.[0] || 'Bench press';
  lift.summary = await api('/api/strength?exercise=' + encodeURIComponent(lift.exercise)).catch(() => null);
  const sm = lift.summary;
  // start from what you lifted last time on this exercise
  if (sm?.lastSet && lift.prefilledFor !== lift.exercise) { lift.weight = sm.lastSet.weightKg; lift.reps = sm.lastSet.reps; if (sm.lastSet.rir != null) lift.rir = sm.lastSet.rir; }
  lift.prefilledFor = lift.exercise;
  const t = sm?.today;
  card.innerHTML = `
    <h2><span>Log a set</span><span class="small muted">estimates your max</span></h2>
    <label class="ex-pick"><span class="sr-only">Exercise</span><select id="lift-ex">${(lift.exercises || []).map((e) => `<option${e === lift.exercise ? ' selected' : ''}>${esc(e)}</option>`).join('')}<option value="__new">+ Other exercise…</option></select></label>
    ${sm?.next ? `<div class="next-sess${sm.next.deload ? ' deload' : ''}"><div class="small muted">${sm.next.deload ? 'Deload today' : 'Next step'}</div>
      <div class="next-main"><b>${sm.next.sets} × ${sm.next.reps}${sm.next.deload ? '' : `–${sm.next.repRange[1]}`} @ ${fmtN(sm.next.weightKg, 1)} kg</b><button class="btn small-btn" id="use-next" type="button">Use</button></div>
      <div class="small muted">${esc(sm.next.reason)}</div></div>` : ''}
    <div class="steppers">
      ${stepper('Weight', 'w', lift.weight, 'kg')}
      ${stepper('Reps', 'r', lift.reps, '')}
    </div>
    <div class="rir"><div class="small muted">How many more reps could you have done?</div>
      <div class="seg rir-seg" role="radiogroup" aria-label="Reps in reserve">${[[0, '0 · failure'], [1, '1'], [2, '2'], [3, '3'], [4, '4+']].map(([v, n]) => `<button type="button" data-v="${v}" class="${lift.rir === v ? 'on' : ''}" aria-checked="${lift.rir === v}" role="radio">${n}</button>`).join('')}</div></div>
    <div class="e1rm-preview" id="e1rm-preview"></div>
    <button class="btn primary big" id="lift-log" type="button">Log set</button>
    <div id="lift-msg" class="small" role="status"></div>
    <div id="rest" class="rest" hidden></div>
    ${t ? `<div class="max-card">
      <div><div class="small muted">Your max today <span class="est">est.</span></div><div class="max-num">${fmtN(t.expectedMax, 1)}<small>kg</small></div><div class="small muted">${esc(t.label)}${t.recovery != null ? ` · recovery ${t.recovery}` : ''}</div></div>
      <div class="max-side"><div class="small muted">Best (6 weeks)</div><b>${fmtN(sm.current.e1rm, 1)} kg</b><div class="small muted">${fmtN(sm.current.weightKg, 1)} × ${sm.current.reps}${sm.current.rir != null ? ` @${sm.current.rir} RIR` : ''}</div></div>
    </div>
    <div class="suggest">${t.suggest.map((x) => `<span class="pill"><b>${fmtN(x.weightKg, 1)} kg</b> × ${x.reps} (${x.rir} left)</span>`).join('')}</div>` : '<p class="small muted">Log one hard set (for example 80 kg × 5) and FitPulse estimates your one-rep max.</p>'}
    ${sm?.sets?.length ? `<h3>Today</h3><div class="list">${sm.sets.slice().reverse().map((x) => `<div class="ex"><div><b>${fmtN(x.weightKg, 1)} kg × ${x.reps}</b>${x.rir != null ? ` <span class="muted">@${x.rir} RIR</span>` : ''}<div class="small muted">${fmtTime(x.ts)}${x.hrMax ? ` · HR max ${x.hrMax}` : ''}</div></div><div style="text-align:right"><b>${x.e1rm != null ? `${fmtN(x.e1rm, 1)} kg` : '–'}</b><div class="small muted">est. max</div><button class="linkbtn small" data-del="${x.id}" type="button">Delete</button></div></div>`).join('')}</div>` : ''}`;

  const useNext = document.getElementById('use-next');
  if (useNext) useNext.onclick = () => {
    lift.weight = sm.next.weightKg; lift.reps = sm.next.reps; lift.rir = sm.next.rir > 4 ? 4 : sm.next.rir;
    saveLiftPrefs(); lift.prefilledFor = lift.exercise; renderSetsCard();
  };
  const preview = () => {
    const n = document.getElementById('e1rm-preview');
    const est = e1rmClient(lift.weight, lift.reps, lift.rir);
    if (n) n.innerHTML = est ? `${fmtN(lift.weight, 1)} kg × ${lift.reps}${lift.rir != null ? ` with ${lift.rir} left` : ''} → max ≈ <b>${fmtN(est, 1)} kg</b>` : 'Too many reps to estimate a max (keep it to 12 or fewer, counting reps left).';
  };
  preview();
  const sel = document.getElementById('lift-ex');
  sel.onchange = () => {
    lift.prefilledFor = null;
    if (sel.value === '__new') { const name = prompt('Exercise name'); if (name && name.trim()) { lift.exercise = name.trim().slice(0, 60); lift.exercises = [lift.exercise, ...(lift.exercises || [])]; } }
    else lift.exercise = sel.value;
    saveLiftPrefs(); renderSetsCard();
  };
  for (const b of card.querySelectorAll('[data-step]')) b.onclick = () => {
    const [k, d] = b.dataset.step.split(':');
    if (k === 'w') lift.weight = Math.max(0, Math.round((lift.weight + Number(d)) * 10) / 10);
    else lift.reps = Math.max(1, Math.min(50, lift.reps + Number(d)));
    const inp = document.getElementById(`st-${k}`); if (inp) inp.value = k === 'w' ? lift.weight : lift.reps;
    saveLiftPrefs(); preview();
  };
  for (const inp of card.querySelectorAll('.stepper input')) inp.oninput = () => {
    const v = Number(inp.value);
    if (inp.id === 'st-w' && v >= 0) lift.weight = v; else if (inp.id === 'st-r' && v >= 1) lift.reps = Math.round(v);
    saveLiftPrefs(); preview();
  };
  for (const b of card.querySelectorAll('.rir-seg button')) b.onclick = () => {
    lift.rir = Number(b.dataset.v);
    for (const x of card.querySelectorAll('.rir-seg button')) { x.classList.toggle('on', x === b); x.setAttribute('aria-checked', x === b); }
    saveLiftPrefs(); preview();
  };
  document.getElementById('lift-log').onclick = async () => {
    const msg = document.getElementById('lift-msg');
    try {
      const r = await api('/api/lifts', { method: 'POST', body: { exercise: lift.exercise, weightKg: lift.weight, reps: lift.reps, rir: lift.rir } });
      const pr = r.best && r.e1rm != null && r.e1rm >= r.best.e1rm && r.history.length > 1;
      lift.restStart = Date.now();
      await renderSetsCard();
      const m2 = document.getElementById('lift-msg');
      if (m2) m2.innerHTML = r.e1rm != null ? `Logged. Estimated max <b>${fmtN(r.e1rm, 1)} kg</b>${pr ? ' · <b style="color:var(--good-text)">new best!</b>' : ''}${r.hr ? ` · HR ${r.hr.avg} avg / ${r.hr.max} max` : ''}` : 'Logged.';
      startRest();
    } catch (e) { if (msg) { msg.textContent = e.message; msg.style.color = 'var(--critical)'; } }
  };
  for (const b of card.querySelectorAll('[data-del]')) b.onclick = async () => { await api('/api/lifts/' + b.dataset.del, { method: 'DELETE' }); renderSetsCard(); };
  if (lift.restStart) startRest();
}

function stepper(label, k, v, unit) {
  const steps = k === 'w' ? [-2.5, 2.5] : [-1, 1];
  return `<div class="stepper"><div class="small muted">${label}</div><div class="st-row">
    <button type="button" class="st-btn" data-step="${k}:${steps[0]}" aria-label="${label} minus">−</button>
    <input id="st-${k}" type="number" inputmode="decimal" value="${v}" min="0" step="${k === 'w' ? 0.5 : 1}" aria-label="${label}"><span class="st-unit">${unit}</span>
    <button type="button" class="st-btn" data-step="${k}:${steps[1]}" aria-label="${label} plus">+</button></div></div>`;
}

// same formulas as the server (Epley + Brzycki with reps in reserve) for the instant preview
function e1rmClient(w, reps, rir) {
  if (!(w > 0) || !(reps >= 1)) return null;
  const r = reps + (rir ?? 0);
  if (r === 1) return w;
  if (r > 12) return null;
  const ep = w * (1 + r / 30);
  return r > 10 ? ep : (ep + (w * 36) / (37 - r)) / 2;
}

// Rest timer guided by heart rate: heavy sets need ~2–5 min (Schoenfeld et al. 2016). "Ready" once you've
// rested at least 2 min AND your HR is back under Zone 1, or after 3 min whatever your HR says.
function startRest() {
  clearInterval(lift.restTimer);
  updateRest();
  lift.restTimer = setInterval(updateRest, 1000);
}
function updateRest() {
  const n = document.getElementById('rest');
  if (!n || !lift.restStart) return;
  const sec = Math.floor((Date.now() - lift.restStart) / 1000);
  if (sec > 15 * 60) { lift.restStart = null; n.hidden = true; clearInterval(lift.restTimer); return; }
  const ble = monitor?.state === 'connected' && monitor.last && Date.now() - monitor.last.ts < 10000;
  const bpm = ble ? monitor.last.bpm : liveLast?.hr?.bpm;
  const readyHr = liveLast?.model?.zones?.[0]?.from;
  const hrOk = bpm != null && readyHr != null && bpm < readyHr;
  const ready = (sec >= 120 && hrOk) || sec >= 180;
  n.hidden = false;
  n.className = `rest${ready ? ' ready' : ''}`;
  n.innerHTML = `<div><div class="small muted">Rest</div><div class="rest-time">${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}</div></div>
    <div class="rest-hr"><div class="small muted">Heart rate${ble ? '' : ' (Google)'}</div><b>${bpm ?? '–'}</b>${readyHr ? `<span class="small muted"> → under ${readyHr}</span>` : ''}</div>
    <div class="rest-state">${ready ? 'Ready for the next set' : sec < 120 ? 'Recovering…' : 'Almost: let HR drop a bit'}</div>`;
}

// ---------- heart-rate recovery after Stop (src/live.js hrRecovery) ----------
let hrrTimer = null;
function startHrrMeasure(stopAt) {
  const card = document.getElementById('live-hrr');
  if (!card) return;
  clearInterval(hrrTimer);
  const ble = monitor?.state === 'connected';
  const peak = ble ? Math.max(0, ...liveBuf.filter(([t]) => stopAt - t <= 30000).map((x) => x[1])) : null;
  card.hidden = false;
  const tick = async () => {
    const sec = Math.floor((Date.now() - stopAt) / 1000);
    const now = ble && monitor.last ? monitor.last.bpm : liveLast?.hr?.bpm;
    if (sec < 76) {
      card.innerHTML = `<h2><span>Heart-rate recovery</span><span class="small muted">${sec < 60 ? 'measuring' : 'calculating…'}</span></h2>
        <div class="hrr"><div class="hrr-ring" style="--p:${Math.min(100, (sec / 60) * 100)}"><b>${Math.max(0, 60 - sec)}</b><span>s</span></div>
        <div><div class="small muted">${ble ? 'Keep the band on. Stand or walk slowly.' : 'Band not connected over Bluetooth: Google’s minute data gives a rough value later.'}</div>
        ${peak ? `<div class="hrr-nums">${peak} <span class="muted">→</span> <b>${now ?? '–'}</b> bpm</div><div class="small muted">drop so far: <b>${now != null ? peak - now : '–'}</b> bpm</div>` : ''}</div></div>`;
      return;
    }
    clearInterval(hrrTimer);
    await monitor?.flush?.(); // send the last Bluetooth readings before asking the server
    await pollLive();
    const w = liveLast?.recentWorkouts?.[0];
    const r = w?.summary?.hrr;
    card.innerHTML = `<h2><span>Heart-rate recovery</span><button class="linkbtn small" id="hrr-close" type="button">Close</button></h2>
      ${r ? `<div class="hrr"><div class="hrr-big hrr-${r.level}"><b>${r.drop}</b><span>bpm in 1 min</span></div>
        <div><b>${esc(r.text)}</b>${r.approx ? ' <span class="small muted">(approximate, from Google minutes)</span>' : ''}<div class="small muted">${r.peak} → ${r.after} bpm. Over 12 is normal, 20+ good, 30+ excellent. A higher number over the weeks means your fitness is improving.</div></div></div>`
        : '<p class="small muted">Not enough heart-rate data right after Stop. Keep the band connected over Bluetooth for a minute after your next workout.</p>'}`;
    const c = document.getElementById('hrr-close'); if (c) c.onclick = () => { card.hidden = true; };
  };
  tick();
  hrrTimer = setInterval(tick, 1000);
}

// ---------- zone coaching ----------
const ZC_OPTIONS = [['off', 'Off'], ['2', 'Zone 2'], ['3', 'Zone 3'], ['4', 'Zone 4'], ['2-3', 'Z2–3']];
let zcPref = { zone: 'off', voice: true };
try { zcPref = { ...zcPref, ...JSON.parse(localStorage.getItem('fp_zc') || '{}') }; } catch { /* ignore */ }
let zoneCoach = null;
function zoneBand(model, pref) {
  if (!model || pref === 'off') return null;
  const [a, b] = pref.split('-').map(Number);
  const z1 = model.zones[a - 1], z2 = model.zones[(b || a) - 1];
  return { low: z1.from, high: z2.to, label: b ? `Zones ${a} to ${b}` : `Zone ${a}` };
}
function startZoneCoach() {
  zoneCoach?.stop(); zoneCoach = null;
  const band = zoneBand(liveLast?.model, zcPref.zone);
  if (band) zoneCoach = new ZoneCoach({ ...band, voice: zcPref.voice });
}
function zcChipHtml() {
  if (!zoneCoach) return '';
  const st = zoneCoach.state;
  return `<span class="zc-chip zc-${st}">${esc(zoneCoach.label)} · ${zoneCoach.low}–${zoneCoach.high}${st === 'in' ? ' · in zone' : st === 'high' ? ' · too high' : st === 'low' ? ' · too low' : ''}</span>`;
}
function refreshZc(bpm) {
  if (!zoneCoach) return;
  zoneCoach.onHr(bpm);
  const n = document.getElementById('zc-chip'); if (n) n.innerHTML = zcChipHtml();
}

// gym (strength): body-load details start folded so the set logger is near the top; the choice is remembered
let loadOpenPref = null;
const loadOpen = (s) => (loadOpenPref ?? s.type !== 'strength');

function drawLive(l) {
  const main = document.getElementById('live-main');
  if (!main) return;
  const ld = l.load, hr = l.hr, s = l.session;
  const lvl = { critical: 'critical', serious: 'serious', good: 'good', info: 'info' }[l.coaching.level];
  const eta = (m) => (m == null ? '–' : m === 0 ? 'reached' : m > 600 ? '> 10 h' : `≈ ${m} min`);
  const hrAge = hr ? (hr.source === 'bluetooth' ? 'Bluetooth live' : `Google, ${hr.ageSec < 120 ? 'just now' : `${Math.round(hr.ageSec / 60)} min old`}`) : '';
  const coachLine = `<div class="coach-line c-${lvl}"><span class="status ${lvl === 'critical' ? 'low' : lvl === 'serious' ? 'moderate' : lvl === 'good' ? 'good' : ''}">${{ critical: 'stop', serious: 'ease off', good: 'on target', info: 'keep going' }[lvl]}</span> ${esc(l.coaching.text)}</div>`;
  main.classList.toggle('wo-mode', !!s);
  main.innerHTML = s ? `
    ${liveHeroHtml(l)}
    ${!bleSupported() ? '<div class="banner warn small">This browser can’t read the band over Bluetooth (iPhone). Heart rate comes from Google every few minutes instead.</div>' : ''}
    ${(bleSupported() && monitor?.state !== 'connected') || !sensors ? `<div class="row" style="justify-content:center;margin:10px 0"><button class="btn primary" id="wo-ble" type="button">${!sensors ? (bleSupported() ? 'Turn on band + phone sensors' : 'Turn on phone sensors') : 'Connect band for live heart rate'}</button></div><div id="wo-ble-err" class="small" style="color:var(--critical);text-align:center"></div>` : ''}
    <details class="load-details" id="load-details"${loadOpen(s) ? ' open' : ''}><summary>Body load · ${fmtN(ld.value, 1)} of max ${ld.max}</summary>
    ${gauge(ld.value, { low: ld.low, high: ld.high, max: ld.max, level: lvl, sub: `target ${ld.low}–${ld.high} · max ${ld.max}` })}
    ${coachLine}
    <div class="tiles" style="margin-top:12px">
      ${tile('Load gained', fmtN(s.loadGained, 1), '', 'this session', true)}
      ${tile('Room before max', fmtN(ld.headroom, 1), '', ld.value > ld.max ? 'over the max' : `to max ${eta(ld.etaMaxMin)}`, true)}
      ${tile('Avg / max HR', `${s.avgHr ?? '–'} / ${s.maxHr ?? '–'}`, 'bpm')}
      ${tile('Hard minutes', fmtN((s.zoneMinutes[3] || 0) + (s.zoneMinutes[4] || 0)), 'min', 'Zone 4–5')}
    </div></details>
    <button class="btn danger wide" id="wo-stop" type="button" style="margin-top:14px">Stop workout</button>`
    : `
    ${gauge(ld.value, { low: ld.low, high: ld.high, max: ld.max, level: lvl, sub: `target ${ld.low}–${ld.high} · max ${ld.max}` })}
    ${coachLine}
    <div class="tiles" style="margin-top:12px">
      <div class="tile hr-tile"><div class="k"><span>Heart rate</span><span class="small muted">${hrAge}</span></div>
        <div class="v"><span id="live-bpm">${hr ? hr.bpm : '–'}</span><small>bpm</small></div>
        <div class="d">${hr ? `${esc(hr.zone.name)}${hr.zone.label ? ` · ${esc(hr.zone.label)}` : ''} · ${hr.reservePct}% of reserve` : 'no reading yet'}</div>
        <div class="d" id="live-rmssd"></div></div>
      ${l.stress?.value != null ? tile('Stress now', fmtN(l.stress.value), '', `${stressWord(l.stress.level)}${l.stress.rmssd != null ? ` · HRV ${fmtN(l.stress.rmssd, 1)} ms (1 min)` : ''}<br>only valid while sitting still`, true) : ''}
      ${tile('Room before max', fmtN(ld.headroom, 1), '', ld.value > ld.max ? 'over the max' : 'body load left today', true)}
      ${tile('To target', eta(ld.etaTargetMin), '', 'at your current intensity', true)}
      ${tile('To max', eta(ld.etaMaxMin), '', 'at your current intensity', true)}
    </div>
    <div class="wo-start">
      <div class="seg wo-types" id="wo-type" role="radiogroup" aria-label="Workout type">${[['strength', 'Strength'], ['cardio', 'Cardio'], ['hiit', 'HIIT'], ['sport', 'Sport'], ['other', 'Other']].map(([v, n], i) => `<button type="button" role="radio" aria-checked="${i === 0}" data-v="${v}" class="${i === 0 ? 'on' : ''}">${n}</button>`).join('')}</div>
      <div class="zone-pick"><div class="small muted">Coach me in a heart-rate zone (beeps, vibration, voice)</div>
        <div class="seg zc-seg" id="zc-zone" role="radiogroup" aria-label="Target zone">${ZC_OPTIONS.map(([v, n]) => `<button type="button" role="radio" data-v="${v}" class="${zcPref.zone === v ? 'on' : ''}" aria-checked="${zcPref.zone === v}">${n}</button>`).join('')}</div>
        <label class="tg" style="margin-top:6px"><input type="checkbox" id="zc-voice" ${zcPref.voice ? 'checked' : ''}> Spoken cues <span class="muted">“too high”, “pick it up”</span></label></div>
      <div class="sensor-toggles"><label class="tg"><input type="checkbox" id="use-gps" checked> Phone GPS <span class="muted">distance, pace, climb</span></label>
        <label class="tg"><input type="checkbox" id="use-motion" checked> Phone motion <span class="muted">cadence, movement</span></label></div>
      <button class="btn primary big" id="wo-start" type="button">Start workout</button>
      <p class="small muted" style="text-align:center;margin:8px 0 0">${bleSupported() ? 'Start connects the band (heart rate + every beat interval), switches on the phone sensors and keeps the screen on. Uses more battery on purpose.' : 'On this browser heart rate comes from Google every few minutes; phone sensors still work.'}</p>
    </div>`;
  const on = (id, fn) => { const n = document.getElementById(id); if (n) n.onclick = fn; };
  try { const pref = JSON.parse(localStorage.getItem('fp_sensors') || 'null'); if (pref) { const g = document.getElementById('use-gps'), m2 = document.getElementById('use-motion'); if (g) g.checked = pref.gps; if (m2) m2.checked = pref.motion; } } catch { /* ignore */ }
  for (const b of main.querySelectorAll('#zc-zone button')) b.onclick = () => {
    zcPref.zone = b.dataset.v;
    for (const x of main.querySelectorAll('#zc-zone button')) { x.classList.toggle('on', x === b); x.setAttribute('aria-checked', x === b); }
    try { localStorage.setItem('fp_zc', JSON.stringify(zcPref)); } catch { /* ignore */ }
  };
  const zv = document.getElementById('zc-voice');
  if (zv) zv.onchange = () => { zcPref.voice = zv.checked; try { localStorage.setItem('fp_zc', JSON.stringify(zcPref)); } catch { /* ignore */ } };
  for (const b of main.querySelectorAll('#wo-type button')) b.onclick = () => { for (const x of main.querySelectorAll('#wo-type button')) { x.classList.toggle('on', x === b); x.setAttribute('aria-checked', x === b); } };
  const connectBand = () => {
    // must start inside the click (browsers only open the Bluetooth picker on a user gesture)
    if (!bleSupported() || monitor.state === 'connected') return null;
    if (state.status?.demo) { monitor.simulate(); return Promise.resolve(); }
    return monitor.connect().catch((e) => { monitor.setState('idle'); return e; });
  };
  const startSensors = () => {
    sensors?.stop();
    sensors = new WorkoutSensors();
    sensors.addEventListener('update', refreshSensors);
    const gps = document.getElementById('use-gps')?.checked ?? true, motion = document.getElementById('use-motion')?.checked ?? true;
    try { localStorage.setItem('fp_sensors', JSON.stringify({ gps, motion })); } catch { /* ignore */ }
    if (state.status?.demo) { sensors.keepAwake(); sensors.simulate({ gps, motion }); return; }
    sensors.start({ gps, motion });
  };
  on('wo-start', async () => {
    const type = main.querySelector('#wo-type button.on')?.dataset.v || 'other';
    startSensors(); // inside the tap: GPS/motion/wake-lock permissions need a user gesture
    startZoneCoach(); // audio must be unlocked by a tap too
    const bt = connectBand();
    await api('/api/workout/start', { method: 'POST', body: { type } });
    await pollLive();
    const r = await bt;
    if (r instanceof Error) { const e = document.getElementById('wo-ble-err'); if (e) e.textContent = r.name === 'NotFoundError' ? 'No band picked. Is “Share heart rate” on in Google Health?' : r.message; }
  });
  on('wo-ble', async () => {
    if (!sensors) { startSensors(); startZoneCoach(); }
    const r = await connectBand();
    if (r instanceof Error) { const e = document.getElementById('wo-ble-err'); if (e) e.textContent = r.name === 'NotFoundError' ? 'No band picked. Is “Share heart rate” on in Google Health?' : r.message; } else pollLive();
  });
  on('wo-stop', async () => {
    const snap = sensors?.stop() || null;
    sensors = null;
    const hrv = lastHrv;
    await api('/api/workout/stop', { method: 'POST', body: { sensors: snap && {
      distanceKm: snap.gps.fixes ? snap.gps.distanceKm : null, climbM: snap.gps.fixes ? snap.gps.climbM : null,
      steps: snap.motion.on ? snap.motion.steps : null, lastAlpha1: hrv?.alpha1 ?? null, lastRmssd: hrv?.rmssd != null ? Math.round(hrv.rmssd) : null,
    } } });
    clearInterval(woTimer);
    zoneCoach?.stop(); zoneCoach = null;
    startHrrMeasure(Date.now());
    pollLive();
  });
  if (s) { tickElapsed(s.start); drawSpark(); if (!(monitor?.state === 'connected') && l.hr && l.hr.ageSec < 180) refreshZc(l.hr.bpm); }
  const ldEl = document.getElementById('load-details');
  if (ldEl) ldEl.ontoggle = () => { loadOpenPref = ldEl.open; };
  syncSetsCard(l);

  lineChart(document.getElementById('live-curve'), {
    points: l.curve, height: 150, maxGap: 3 * 60000,
    xTicks: hourTicks(Date.now() - 90 * 60000, Date.now()), xFmt: fmtTime,
    bands: [{ from: l.model.zones[3].from, to: l.model.zones[4].to }],
    tipFmt: (x, y) => `<b>${y} bpm</b> · ${fmtTime(x)}`, emptyText: 'No heart rate in the last 90 minutes',
  });
  const h = document.getElementById('live-history');
  h.innerHTML = `<h2>Recent workouts</h2>${l.recentWorkouts.length ? `<div class="list">${l.recentWorkouts.map((w) => `<div class="ex"><div><b>${esc(w.type)}</b><div class="small muted">${fmtDay(w.date)} · ${fmtTime(w.start_ts)}–${fmtTime(w.end_ts)}</div></div>
    <div class="small" style="text-align:right">${w.summary ? `+${fmtN(w.summary.loadGained, 1)} load<br>${w.summary.avgHr ?? '–'} bpm avg${w.summary.sensors?.distanceKm ? `<br>${fmtN(w.summary.sensors.distanceKm, 2)} km` : ''}${w.summary.hrr ? `<br>HRR ${w.summary.hrr.drop} bpm (${esc(w.summary.hrr.text)})` : ''}` : ''}</div></div>`).join('')}</div>` : '<p class="small muted">None yet. Press “Start workout” when you begin.</p>'}`;
}

function renderBlePanel() {
  const n = document.getElementById('live-ble');
  if (!n) return;
  const st = monitor?.state || 'idle';
  const label = { idle: 'Not connected', connecting: 'Connecting…', connected: 'Connected', reconnecting: 'Reconnecting…', error: 'Connection lost' }[st];
  n.innerHTML = `<h2>Live heart rate from the band <span class="status ${st === 'connected' ? 'good' : st === 'error' ? 'low' : ''}">${label}</span></h2>
    ${!bleSupported() ? `<div class="banner warn">This browser can’t use Bluetooth (iPhone/Safari can’t). Use Chrome on Android or a computer for second-by-second heart rate. Until then you get the near-live Google data above.</div>` : `
    <ol class="small steps">
      <li>On your phone open the <b>Google Health</b> app → <b>Connections</b> → your Fitbit Air.</li>
      <li>Tap <b>Share heart rate</b> → <b>Get started</b>.</li>
      <li>Tap <b>Connect band</b> below and pick your Fitbit from the list.</li>
    </ol>
    <p class="small muted">This reads the band’s standard Bluetooth heart-rate signal directly, without the Fitbit cloud. Sharing uses more battery. Only heart rate is broadcast; SpO₂, HRV and sleep are not.</p>
    <p class="small"><a href="#/band">Lost your band? Find it →</a></p>`}
    <div class="row">
      ${bleSupported() && st !== 'connected' ? '<button class="btn primary" id="ble-connect" type="button">Connect band</button>' : ''}
      ${st === 'connected' || st === 'reconnecting' ? '<button class="btn" id="ble-disconnect" type="button">Disconnect</button>' : ''}
      ${liveLast?.demo !== false && st !== 'connected' && state.status?.demo ? '<button class="btn" id="ble-sim" type="button">Simulate live HR (demo)</button>' : ''}
    </div><div id="ble-err" class="small" style="color:var(--critical)"></div>`;
  const on = (id, fn) => { const x = document.getElementById(id); if (x) x.onclick = fn; };
  on('ble-connect', async () => {
    try { await monitor.connect(); setTimeout(pollLive, 2000); } catch (e) {
      const err = document.getElementById('ble-err');
      if (err) err.textContent = e.name === 'NotFoundError' ? 'No band picked. Is “Share heart rate” turned on in Google Health?' : e.message;
      monitor.setState('idle');
    }
  });
  on('ble-disconnect', () => monitor.disconnect());
  on('ble-sim', () => { monitor.simulate(); setTimeout(pollLive, 6000); });
}

// ---------- v2: settings (coach + notifications) ----------
function coachSettingsHtml(set) {
  const st = set.settings;
  const n = st.notify || {};
  const ct = st.checkinTimes || ['09:00', '14:00', '20:00'];
  const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  return `<section class="card">
    <h2>Coach <span class="small muted">used for the plan and reminders</span></h2>
    <form class="form" id="coach-form">
      <label>Wake-up time <input name="wakeTime" type="time" value="${esc(st.wakeTime || '')}"><span class="muted">empty = learn from your sleep</span></label>
      <label>Main goal <select name="goal">${[['general', 'General health'], ['muscle', 'Build muscle / strength'], ['endurance', 'Endurance']].map(([v, l]) => `<option value="${v}" ${st.goal === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <label>Morning check-in <input name="ci0" type="time" value="${ct[0]}"></label>
      <label>Midday check-in <input name="ci1" type="time" value="${ct[1]}"></label>
      <label>Evening check-in <input name="ci2" type="time" value="${ct[2]}"></label>
      <label class="toggle"><input type="checkbox" name="coldShowers" ${st.coldShowers ? 'checked' : ''}> Suggest cold showers</label>
    </form>
    <div class="row" style="margin-top:12px"><button class="btn primary" id="save-coach" type="button">Save</button><span id="coach-saved" class="small muted"></span></div>
  </section>
  <section class="card">
    <h2>Reminders <span class="small muted">push notifications on this device</span></h2>
    ${!pushSupported ? '<div class="banner warn">This browser can’t receive push notifications. On iPhone, install FitPulse to the Home Screen first (iOS 16.4+), then open it from there.</div>' : `
    <p class="small">${st.pushEnabled ? '<span class="status good">On</span>' : '<span class="status">Off</span>'} · ${set.subscriptions || 0} device(s) subscribed</p>
    <div class="form">
      ${[['checkin', 'Check-in (how do you feel?)'], ['recovery', 'Morning recovery'], ['training', 'Training window'], ['shower', 'Warm shower before bed'], ['winddown', 'Wind-down / bedtime'], ['caffeine', 'Last coffee'], ['illness', 'Early illness warning']].map(([k, l]) => `<label class="toggle"><input type="checkbox" data-notify="${k}" ${n[k] ? 'checked' : ''}> ${l}</label>`).join('')}
    </div>
    <div class="row" style="margin-top:12px">
      <button class="btn primary" id="push-on" type="button">${st.pushEnabled ? 'Save reminders' : 'Turn on reminders'}</button>
      ${st.pushEnabled ? '<button class="btn" id="push-test" type="button">Send test</button><button class="btn danger" id="push-off" type="button">Turn off</button>' : ''}
      <span id="push-msg" class="small muted"></span>
    </div>
    <p class="small muted">No reminders between your bedtime and wake-up time.</p>`}
  </section>`;
}

function bindCoachSettings() {
  const on = (id, fn) => { const x = document.getElementById(id); if (x) x.onclick = fn; };
  on('save-coach', async () => {
    const f = new FormData(document.getElementById('coach-form'));
    await api('/api/settings', { method: 'PUT', body: {
      wakeTime: f.get('wakeTime') || null, goal: f.get('goal'),
      checkinTimes: [f.get('ci0'), f.get('ci1'), f.get('ci2')], coldShowers: f.get('coldShowers') === 'on',
    } });
    document.getElementById('coach-saved').textContent = 'Saved';
  });
  const notifyVals = () => Object.fromEntries([...document.querySelectorAll('[data-notify]')].map((c) => [c.dataset.notify, c.checked]));
  const msg = (t) => { const x = document.getElementById('push-msg'); if (x) x.textContent = t; };
  on('push-on', async () => {
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') return msg('Notifications are blocked for this site in the browser settings.');
      const { publicKey } = await api('/api/push/key');
      const reg = await navigator.serviceWorker.ready;
      const sub = (await reg.pushManager.getSubscription()) || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64urlToBytes(publicKey) });
      await api('/api/push/subscribe', { method: 'POST', body: sub.toJSON() });
      await api('/api/settings', { method: 'PUT', body: { pushEnabled: true, notify: notifyVals() } });
      route();
    } catch (e) { msg(e.message); }
  });
  on('push-test', async () => { const r = await api('/api/push/test', { method: 'POST' }); msg(r.sent ? 'Sent. It should appear in a few seconds.' : 'No device subscribed.'); });
  on('push-off', async () => {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) { await api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }); await sub.unsubscribe(); }
    await api('/api/settings', { method: 'PUT', body: { pushEnabled: false } });
    route();
  });
}

function b64urlToBytes(s) {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}


// ---------- find my band ----------
let finder = null, guard = null, bandSeenHooked = false, bleSeenTimer = null, bandMap = null;
const SRC_LABEL = { ble: 'Connected over Bluetooth', 'ble-lost': 'Bluetooth link dropped', finder: 'Found by the search', sync: 'Synced through your phone' };
const postSeen = (events) => api('/api/band/seen', { method: 'POST', body: { events } }).catch(() => null);
async function sighting(source, extra = {}) {
  const pos = await where({ maxAgeMs: 30000 });
  return postSeen([{ ...(pos || {}), ...extra, ts: Date.now(), source }]);
}
const fmtWhen = (ms) => { const d = new Date(ms); return d.toDateString() === new Date().toDateString() ? fmtTime(ms) : `${d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })} ${fmtTime(ms)}`; };
const fmtDist = (m) => (m == null ? '' : m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} km`);
function geoDist(a, b) {
  const r = (x) => (x * Math.PI) / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lon - a.lon) / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

/** Every workout connection doubles as a sighting; a dropped link marks the spot. */
function hookMonitorSightings() {
  if (bandSeenHooked || !monitor) return;
  bandSeenHooked = true;
  let prev = monitor.state;
  monitor.addEventListener('state', (e) => {
    const st = e.detail.state;
    if (st === 'connected' && monitor.device) {
      sighting('ble');
      clearInterval(bleSeenTimer);
      bleSeenTimer = setInterval(() => monitor.state === 'connected' && sighting('ble'), 5 * 60000);
    }
    if (st === 'reconnecting' && prev === 'connected') sighting('ble-lost');
    if (st !== 'connected') clearInterval(bleSeenTimer);
    prev = st;
  });
}

/** While FitPulse is open, remember where the phone is (only if location was already allowed; never prompts). */
function startPhoneFixes() {
  let last = null;
  const go = async () => {
    try { if (localStorage.getItem('fp_track') === '0') return; } catch { /* default on */ }
    if (document.visibilityState !== 'visible') return;
    const pos = await where({ maxAgeMs: 120000 });
    if (!pos || pos.acc > 300) return;
    if (last && Date.now() - last.ts < 10 * 60000 && geoDist(last, pos) < 50) return;
    last = { ...pos, ts: Date.now() };
    postSeen([{ ...pos, ts: Date.now(), source: 'phone' }]);
  };
  go();
  setInterval(go, 3 * 60000);
  document.addEventListener('visibilitychange', go);
}

function stopFinder() { if (finder) { finder.stop({ keepLink: guard?.state === 'armed' || monitor?.state === 'connected' }); finder = null; } }

async function renderBand() {
  const [b, set] = await Promise.all([api('/api/band'), api('/api/settings')]);
  const fb = set.settings.findBand || {};
  let track = true; try { track = localStorage.getItem('fp_track') !== '0'; } catch { /* ignore */ }
  if (fb.track === false) track = false;
  const dev = b.device;
  const status = b.lostLink ? `Bluetooth lost it ${ago(b.last?.ts || b.lastContact)}`
    : b.missing ? `Not seen for ${fmtHM(b.silentMin)}`
    : b.lastContact ? `Seen ${ago(b.lastContact)}` : 'Not seen yet';
  const tone = b.lostLink || b.missing ? 'warn' : b.lastContact ? 'good' : '';
  const quality = { exact: 'FitPulse was connected to the band here, so it was within about 20 m of this spot.',
    good: b.last?.source === 'ble-lost' ? 'The Bluetooth link dropped here. A band is usually within 10–30 m of the spot where the link dropped.' : 'The band synced through your phone while the phone was here.',
    rough: `The phone’s position is ${Math.abs(b.last?.offsetMin || 0)} min away from the band’s sync, so treat this as approximate.` }[b.quality] || '';
  bandMap = b.last;
  $view.innerHTML = `
    <h1>Find my band</h1>
    <section class="card band-hero ${tone}">
      <div class="bh-top">
        <div><div class="small muted">${esc(dev?.version || 'Fitbit')}</div><div class="bh-status">${esc(status)}</div></div>
        ${dev?.battery != null ? `<div class="bh-batt ${dev.battery <= 15 ? 'low' : ''}"><b>${dev.battery}%</b><span class="small muted">battery</span></div>` : ''}
      </div>
      <p class="small muted" style="margin:8px 0 0">${dev?.lastSyncTime ? `Last sync to Google ${ago(dev.lastSyncTime)}. ` : ''}${b.likelyFlat ? 'The battery was almost empty, so it may simply be flat. ' : ''}${b.missing ? 'It normally syncs every 15–60 min while it is near your phone.' : ''}</p>
    </section>

    <section class="card">
      <h2>Last known place ${b.last ? `<span class="small muted">${fmtWhen(b.last.ts)}</span>` : ''}</h2>
      <div id="band-map">${b.last ? '' : `<p class="small muted">No place yet. Allow location below. From then on, every time FitPulse sees the band (Bluetooth or a sync while the app is open), it remembers where your phone was.</p>`}</div>
      ${b.last ? `<p class="small muted" style="margin:8px 0">${esc(quality)}${b.last.acc ? ` GPS accuracy ±${b.last.acc} m.` : ''}</p>
      <div class="row">
        <a class="btn primary" id="band-directions" target="_blank" rel="noopener">Directions</a>
        <button class="btn" id="band-howfar" type="button">How far am I?</button>
      </div><div id="band-dist" class="small" style="margin-top:8px"></div>` : ''}
    </section>

    <section class="card" id="finder-card"></section>
    <section class="card" id="guard-card"></section>

    <section class="card">
      <h2>Where it has been <span class="small muted">last 30 days</span></h2>
      ${b.trail.length ? `<div class="trail">${b.trail.map((t, i) => `<button class="trail-row ${i === 0 ? 'on' : ''}" data-i="${i}" type="button">
        <span class="tr-dot ${t.source}"></span>
        <span class="tr-main"><b>${fmtWhen(t.ts)}</b>${t.count > 1 ? ` <span class="muted">· here since ${fmtWhen(t.firstTs)}</span>` : ''}<br><span class="small muted">${esc(SRC_LABEL[t.source] || t.source)}${t.acc ? ` · ±${t.acc} m` : ''}</span></span>
        <span class="tr-dist small muted" data-lat="${t.lat}" data-lon="${t.lon}"></span></button>`).join('')}</div>` : '<p class="small muted">Nothing yet.</p>'}
    </section>

    <section class="card">
      <h2>Settings</h2>
      <label class="check"><input type="checkbox" id="fb-track" ${track ? 'checked' : ''}> Remember where my phone is while FitPulse is open</label>
      <p class="small muted" style="margin:4px 0 10px">Needed to put Google syncs on the map. Stays on your own server, kept 30 days.</p>
      <button class="btn" id="fb-geo" type="button">Allow location</button> <span id="fb-geo-msg" class="small muted"></span>
      <div class="form" style="margin-top:12px">
        <label>Warn me when it hasn’t synced for
          <select id="fb-hours">${[1, 2, 3, 4, 6, 8, 12].map((h) => `<option value="${h}" ${h === (fb.alertHours || 3) ? 'selected' : ''}>${h} h</option>`).join('')}</select></label>
      </div>
      <label class="check"><input type="checkbox" id="fb-push" ${set.settings.notify.band !== false ? 'checked' : ''}> Push notification when it goes quiet ${set.settings.pushEnabled ? '' : '<span class="small muted">(turn on notifications in Settings first)</span>'}</label>
      <span id="fb-saved" class="small muted"></span>
    </section>

    <section class="card">
      <h2>How this works</h2>
      <ul class="small muted steps">
        <li>We can’t run our own code on the band, so it can’t call for help by itself. Strangers’ phones won’t relay it either. Only Google’s Find Hub network can do that, so check if your band shows up in the <b>Find Hub</b> app.</li>
        <li>FitPulse remembers every moment it <i>knows</i> the band was near your phone: a Bluetooth connection, the spot where a connection dropped, and Google syncs placed with your phone’s position.</li>
        <li>The search and the left-behind alarm need the band discoverable: Google Health → your Fitbit Air → <b>Share heart rate</b> → <b>Always visible</b> on.</li>
        <li>On iPhone use the <b>Bluefy</b> browser for anything Bluetooth. iPhone pauses web apps in the background, so keep FitPulse on screen for the alarm.</li>
      </ul>
    </section>`;

  drawBandMap(b.last);
  if (b.last) {
    document.getElementById('band-howfar').onclick = async () => {
      const out = document.getElementById('band-dist');
      out.textContent = 'Getting your position…';
      const me = await where({ ask: true, maxAgeMs: 10000 });
      if (!me) { out.textContent = 'Location is off or blocked for this site.'; return; }
      out.innerHTML = `You are <b>${fmtDist(geoDist(me, bandMap))}</b> from this spot (±${me.acc} m).`;
      for (const n of document.querySelectorAll('.tr-dist')) n.textContent = fmtDist(geoDist(me, { lat: +n.dataset.lat, lon: +n.dataset.lon }));
    };
  }
  for (const r of document.querySelectorAll('.trail-row')) r.onclick = () => {
    document.querySelectorAll('.trail-row').forEach((x) => x.classList.toggle('on', x === r));
    drawBandMap(b.trail[+r.dataset.i]);
    document.getElementById('band-map').scrollIntoView({ behavior: 'smooth', block: 'center' });
  };
  renderFinderCard();
  renderGuardCard();

  const saveFb = async (body) => { await api('/api/settings', { method: 'PUT', body }); const n = document.getElementById('fb-saved'); if (n) n.textContent = 'Saved'; };
  document.getElementById('fb-track').onchange = (e) => { try { localStorage.setItem('fp_track', e.target.checked ? '1' : '0'); } catch { /* ignore */ } saveFb({ findBand: { track: e.target.checked } }); };
  document.getElementById('fb-hours').onchange = (e) => saveFb({ findBand: { alertHours: +e.target.value } });
  document.getElementById('fb-push').onchange = (e) => saveFb({ notify: { band: e.target.checked } });
  document.getElementById('fb-geo').onclick = async () => {
    const m = document.getElementById('fb-geo-msg');
    m.textContent = 'Asking…';
    const pos = await where({ ask: true, maxAgeMs: 0 });
    m.textContent = pos ? `OK, ±${pos.acc} m` : 'Blocked. Allow location for this site in the browser settings.';
    if (pos) postSeen([{ ...pos, ts: Date.now(), source: 'phone' }]);
  };
}

function drawBandMap(p) {
  const box = document.getElementById('band-map');
  if (!box || !p) return;
  bandMap = p;
  const d = Math.max(0.0025, ((p.acc || 30) / 111000) * 3);
  const bbox = [p.lon - d * 1.4, p.lat - d, p.lon + d * 1.4, p.lat + d].map((x) => x.toFixed(6)).join(',');
  box.innerHTML = `<iframe class="band-map" title="Map" loading="lazy" referrerpolicy="no-referrer"
    src="https://www.openstreetmap.org/export/embed.html?bbox=${bbox}&layer=mapnik&marker=${p.lat},${p.lon}"></iframe>
    <div class="small muted" style="margin-top:6px">${esc(SRC_LABEL[p.source] || '')} · ${fmtWhen(p.ts)} · <a href="https://www.openstreetmap.org/?mlat=${p.lat}&mlon=${p.lon}#map=18/${p.lat}/${p.lon}" target="_blank" rel="noopener">bigger map</a></div>`;
  const dir = document.getElementById('band-directions');
  if (dir) dir.href = /iPhone|iPad|Mac/.test(navigator.userAgent) ? `https://maps.apple.com/?daddr=${p.lat},${p.lon}&dirflg=w` : `https://www.google.com/maps/dir/?api=1&destination=${p.lat},${p.lon}&travelmode=walking`;
}

function renderFinderCard() {
  const n = document.getElementById('finder-card');
  if (!n) return;
  if (!finder) {
    n.innerHTML = `<h2>Search nearby <span class="small muted">hot / cold</span></h2>
      <p class="small muted">Walk around where you think it is. The closer you get, the faster it clicks, like a Geiger counter. It works up to about 10–30 m, so first walk to the last known place.</p>
      <div class="row"><button class="btn primary" id="finder-start" type="button">Start searching</button>
      <label class="check"><input type="checkbox" id="finder-sound" checked> Sound</label></div>
      <div id="finder-err" class="small" style="color:var(--critical);margin-top:6px"></div>`;
    document.getElementById('finder-start').onclick = async () => {
      const err = document.getElementById('finder-err');
      try {
        const dev = await pickBand({ ask: true });
        finder = new BandFinder({ sound: document.getElementById('finder-sound').checked });
        let lastLog = 0;
        finder.addEventListener('update', (e) => drawFinder(e.detail));
        finder.addEventListener('hit', (e) => { if (e.detail.ts - lastLog > 30000) { lastLog = e.detail.ts; sighting('finder', { rssi: e.detail.rssi ?? undefined }); } });
        renderFinderCard();
        await finder.start(dev);
      } catch (e) {
        stopFinder(); renderFinderCard();
        const x = document.getElementById('finder-err');
        if (x) x.textContent = e.name === 'NotFoundError' ? 'No band picked. Is “Share heart rate” → “Always visible” on in Google Health?' : e.message;
      }
    };
    return;
  }
  n.innerHTML = `<h2>Searching… <span class="small muted" id="finder-mode"></span></h2>
    <div class="finder">
      <div class="finder-ring" id="finder-ring"><div class="finder-in"><div class="finder-big" id="finder-big">…</div><div class="small muted" id="finder-sub">listening</div></div></div>
      <div class="finder-label" id="finder-label">Looking for the signal</div>
      <div class="small muted" id="finder-extra"></div>
    </div>
    <div class="row" style="justify-content:center;margin-top:12px"><button class="btn" id="finder-stop" type="button">Stop</button></div>`;
  document.getElementById('finder-stop').onclick = () => { stopFinder(); renderFinderCard(); };
}

function drawFinder(s) {
  const ring = document.getElementById('finder-ring');
  if (!ring) return;
  ring.style.setProperty('--w', s.warmth);
  ring.classList.toggle('hit', s.inRange);
  document.getElementById('finder-mode').textContent = s.mode === 'rssi' ? 'signal strength' : 'in range / out of range';
  const big = document.getElementById('finder-big'), sub = document.getElementById('finder-sub'), label = document.getElementById('finder-label');
  if (!s.inRange) {
    big.textContent = '–'; sub.textContent = s.lastHit ? `last heard ${ago(s.lastHit)}` : 'no signal yet';
    label.textContent = s.lastHit ? 'Lost the signal. Go back the way you came.' : 'Not in range yet. Keep walking.';
  } else if (s.mode === 'rssi') {
    big.textContent = s.meters == null ? '…' : `~${s.meters} m`; sub.textContent = `${s.rssi} dBm`;
    label.textContent = `${warmthLabel(s.warmth)}${s.trend > 0 ? ' · warmer ↑' : s.trend < 0 ? ' · colder ↓' : ''}`;
  } else {
    big.textContent = 'In range'; sub.textContent = 'within ~10–30 m';
    label.textContent = 'It’s close. Look around, and check bags, pockets, under seats.';
  }
  document.getElementById('finder-extra').textContent = s.inRange && s.bpm ? `It reads a pulse of ${s.bpm} bpm, so someone is wearing it.` : s.inRange && s.mode === 'range' ? 'This browser doesn’t give signal strength. On Android Chrome, turn on chrome://flags → “Experimental Web Platform features” for the distance meter.' : '';
}

function renderGuardCard() {
  const n = document.getElementById('guard-card');
  if (!n) return;
  const st = guard?.state || 'off';
  const text = {
    off: 'FitPulse keeps a Bluetooth link to the band. If the link is gone for 25 seconds (you walked away from it), the phone sounds a siren and vibrates, and the spot is saved on the map.',
    connecting: 'Connecting to the band…',
    armed: `Watching since ${guard?.since ? fmtTime(guard.since) : '–'}. Keep FitPulse open; the phone can lie on the table.`,
    searching: 'The link dropped. Trying to reach the band again…',
    alarm: 'The band is out of range.',
  }[st];
  n.innerHTML = `<h2>Left-behind alarm <span class="status ${st === 'armed' ? 'good' : st === 'alarm' ? 'low' : st === 'searching' ? 'moderate' : ''}">${{ off: 'Off', connecting: 'Connecting', armed: 'On', searching: 'Checking', alarm: 'Alarm' }[st]}</span></h2>
    <p class="small muted">${esc(text)}</p>
    <div class="row">${st === 'off' ? '<button class="btn primary" id="guard-on" type="button">Turn on</button>' : '<button class="btn" id="guard-off" type="button">Turn off</button>'}</div>
    <div id="guard-err" class="small" style="color:var(--critical);margin-top:6px"></div>`;
  const on = document.getElementById('guard-on');
  if (on) on.onclick = async () => {
    try {
      if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
      where({ ask: true }); // so the alarm can save the spot
      const dev = await pickBand({ ask: true });
      armGuard(dev);
    } catch (e) {
      const x = document.getElementById('guard-err');
      if (x) x.textContent = e.name === 'NotFoundError' ? 'No band picked. Is “Share heart rate” → “Always visible” on in Google Health?' : e.message;
    }
  };
  const off = document.getElementById('guard-off');
  if (off) off.onclick = () => { guard.disarm({ keepLink: monitor?.state === 'connected' }); hideAlarm(); renderGuardCard(); };
}

async function armGuard(dev) {
  if (!guard) {
    guard = new BandGuard();
    guard.addEventListener('state', (e) => {
      renderGuardCard();
      if (e.detail.state === 'alarm') showAlarm(e.detail.droppedAt);
      if (e.detail.state === 'armed' && e.detail.back) { hideAlarm(); sighting('ble'); }
    });
    guard.addEventListener('contact', () => sighting('ble'));
    guard.addEventListener('drop', () => sighting('ble-lost'));
  }
  try { await guard.arm(dev); } catch (e) {
    guard.disarm({ keepLink: true });
    const x = document.getElementById('guard-err');
    if (x) x.textContent = e.message === 'timeout' ? 'The band didn’t answer. Is it near and is “Always visible” on?' : e.message;
  }
}

function showAlarm(droppedAt) {
  hideAlarm();
  const d = document.createElement('div');
  d.id = 'band-alarm';
  d.innerHTML = `<div class="ba-box">
    <div class="ba-icon">!</div>
    <h2>Your Fitbit is out of range</h2>
    <p>The Bluetooth link dropped at <b>${fmtTime(droppedAt)}</b>. It is probably near where you were then.</p>
    <div class="row" style="justify-content:center">
      <button class="btn primary" id="ba-find" type="button">Find it</button>
      <button class="btn" id="ba-quiet" type="button">Silence</button>
      <button class="btn" id="ba-ok" type="button">I have it</button>
    </div></div>`;
  document.body.appendChild(d);
  d.querySelector('#ba-quiet').onclick = () => guard?.silence();
  d.querySelector('#ba-ok').onclick = () => { guard?.disarm({ keepLink: monitor?.state === 'connected' }); hideAlarm(); renderGuardCard(); };
  d.querySelector('#ba-find').onclick = async () => {
    guard?.silence(); hideAlarm();
    if (!location.hash.startsWith('#/band')) location.hash = '#/band';
    setTimeout(() => document.getElementById('finder-start')?.click(), 400);
  };
  if ('Notification' in window && Notification.permission === 'granted') {
    navigator.serviceWorker?.ready.then((r) => r.showNotification('Your Fitbit is out of range', { body: `Lost the Bluetooth link at ${fmtTime(droppedAt)}.`, tag: 'band-left', requireInteraction: true, data: { url: '/#/band' } })).catch(() => {});
  }
}
function hideAlarm() { document.getElementById('band-alarm')?.remove(); }

// ---------- PWA ----------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

boot();
