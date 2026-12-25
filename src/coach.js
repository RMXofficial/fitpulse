// The coach: turns today's data + check-ins into a timed plan (train / sleep / showers / caffeine / check-ins).
// Every item carries "why" (inputs used) and a source where one exists.
import { getDb } from './db.js';
import { dashboard, userSettings, checkinsBetween, morningCheckin } from './metrics.js';
import { userTz } from './sync.js';
import { addDays, dayStart, localMinuteOfDay, today } from './time.js';

import { stressDay, STRESS_SOURCES } from './stress.js';
import { illnessCheck } from './illness.js';

export const SOURCES = {
  haghayegh2019: { short: 'Haghayegh et al. 2019, Sleep Med Rev', text: 'Warm shower/bath (40–42.5 °C, ~10 min) 1–2 h before bed shortened time to fall asleep (meta-analysis of 13 studies).' },
  roberts2015: { short: 'Roberts et al. 2015, J Physiol', text: 'Regular cold-water immersion right after strength training blunted long-term gains in muscle mass and strength.' },
  buijze2016: { short: 'Buijze et al. 2016, PLoS ONE', text: 'Ending showers with 30–90 s of cold water reduced sickness-absence days in a randomised trial of 3,018 adults.' },
  stutz2019: { short: 'Stutz et al. 2019, Sports Med', text: 'Evening exercise generally does not harm sleep, but vigorous exercise ending ~1 h before bed can.' },
  gardiner2023: { short: 'Gardiner et al. 2023, Sleep Med Rev', text: 'Coffee should be avoided for at least ~8.8 h before bed to protect total sleep time.' },
  lehrer2014: STRESS_SOURCES.lehrer2014,
  googleHrShare: { short: 'Google Health help: Share heart rate', text: 'Fitbit Air can broadcast live heart rate over the Bluetooth Heart Rate Profile.' },
};

export const CHECKIN_SLOTS = ['morning', 'midday', 'evening'];
const hm = (s) => { const m = /^(\d{1,2}):(\d{2})$/.exec(s || ''); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
const fmt = (min) => { const m = ((Math.round(min) % 1440) + 1440) % 1440; return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; };
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const r5 = (x) => Math.round(x / 5) * 5;
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), i = s.length >> 1; return s.length % 2 ? s[i] : (s[i - 1] + s[i]) / 2; };

/** §2.1 — today's body-load target band and maximum. */
export function strainTarget({ recovery, acwr, checkin, flags = [] }) {
  const reasons = [];
  let t;
  if (recovery == null) { t = { low: 8, high: 14, max: 14 }; reasons.push('No recovery score yet: using a middle target'); }
  else if (recovery >= 67) { t = { low: 14, high: 18, max: 18 }; reasons.push(`Recovery ${recovery} (green)`); }
  else if (recovery >= 34) { t = { low: 10, high: 14, max: 14 }; reasons.push(`Recovery ${recovery} (yellow)`); }
  else { t = { low: 4, high: 9, max: 9 }; reasons.push(`Recovery ${recovery} (red)`); }

  const shift = (n, why) => { t = { low: Math.max(0, t.low - n), high: Math.max(6, t.high - n), max: Math.max(6, t.max - n) }; reasons.push(why); };
  if (acwr != null && acwr > 1.5) shift(3, `Training load spike (${acwr}× your usual): −3`);
  else if (acwr != null && acwr > 1.3) shift(2, `Training load higher than usual (${acwr}×): −2`);
  if (checkin && (checkin.soreness >= 4 || checkin.energy <= 2)) {
    shift(2, checkin.soreness >= 4 ? `You reported soreness ${checkin.soreness}/5: −2` : `You reported low energy (${checkin.energy}/5): −2`);
  }
  const sick = checkin?.ill || flags.includes('ill') || flags.includes('resp') || flags.includes('temp') || flags.includes('illness');
  if (sick) {
    t = { low: 0, high: 6, max: 6 };
    reasons.push(checkin?.ill || flags.includes('ill') ? 'You said you feel ill: rest day'
      : flags.includes('illness') ? 'Early illness warning (several night signals are off): rest day'
        : flags.includes('temp') ? 'Skin temperature is up: possible illness, rest day' : 'Breathing rate is up: possible illness, rest day');
  }
  return { ...t, rest: !!sick, reasons };
}

/** Typical wake-up time (minutes after midnight) = median end of main sleep over the last 14 nights. */
export function typicalWakeMin(date, tz) {
  const rows = getDb().prepare('SELECT end_ts FROM sleep WHERE main = 1 AND date > ? AND date <= ?').all(addDays(date, -14), date);
  const mins = rows.map((r) => localMinuteOfDay(r.end_ts, tz)).filter((m) => m > 180 && m < 840);
  return median(mins);
}

/** Typical bedtime, as minutes after the *previous* midnight (e.g. 23:10 → 1390, 00:30 → 1470). */
export function typicalBedMin(date, tz) {
  const rows = getDb().prepare('SELECT start_ts FROM sleep WHERE main = 1 AND date > ? AND date <= ?').all(addDays(date, -14), date);
  const mins = rows.map((r) => { const m = localMinuteOfDay(r.start_ts, tz); return m < 12 * 60 ? m + 1440 : m; });
  return median(mins);
}

function strengthToday(date, tz, nowMs) {
  // Live-view workouts tagged strength, or Fitbit-logged weight sessions; returns end time of the latest one.
  const live = getDb().prepare("SELECT start_ts, end_ts FROM workouts WHERE date = ? AND type = 'strength'").all(date)
    .map((w) => w.end_ts || nowMs);
  const STRENGTH = /WEIGHT|STRENGTH|CROSSFIT|CALISTHENICS|BODY_WEIGHT|FREE_WEIGHTS|CIRCUIT/;
  const fit = getDb().prepare('SELECT end_ts, data FROM exercise WHERE date = ?').all(date)
    .filter((e) => STRENGTH.test(JSON.parse(e.data).type || '')).map((e) => e.end_ts);
  const all = [...live, ...fit].filter(Boolean);
  return all.length ? Math.max(...all) : null;
}

/** Which check-in slot is due right now (if any). */
export function dueCheckinSlot(settings, checkins, nowMin) {
  const times = (settings.checkinTimes || []).map(hm);
  for (let i = CHECKIN_SLOTS.length - 1; i >= 0; i--) {
    const start = times[i];
    if (start == null || nowMin < start) continue;
    const next = times[i + 1] ?? 24 * 60;
    if (nowMin >= next) return null;
    return checkins.some((c) => c.slot === CHECKIN_SLOTS[i]) ? null : CHECKIN_SLOTS[i];
  }
  return null;
}

export function plan(date, nowMs = Date.now()) {
  const tz = userTz();
  const realToday = today(tz);
  date ||= realToday;
  const isToday = date === realToday;
  const settings = userSettings();
  const d = dashboard(date);
  const midnight = dayStart(date, tz);
  const at = (min) => midnight + Math.round(min) * 60000;
  const nowMin = isToday ? Math.round((nowMs - midnight) / 60000) : 0;

  const checkins = checkinsBetween(date);
  const morning = morningCheckin(checkins);
  const latest = checkins.at(-1) || null;
  const illness = illnessCheck(date);
  const flags = [...(d.recovery?.flags || []), ...(illness.warn ? ['illness'] : [])];
  const rec = d.recovery?.score ?? null;
  const target = strainTarget({ recovery: rec, acwr: d.load.acwr, checkin: latest, flags });
  const load = d.hr?.strain ?? 0;
  const missing = [];
  if (rec == null) missing.push('recovery (needs a few nights of HRV/resting HR)');
  if (!morning && isToday) missing.push('morning check-in');

  // ---- sleep plan (§4.1) ----
  const wakeFromSettings = hm(settings.wakeTime);
  const typical = typicalWakeMin(date, tz);
  const wake = wakeFromSettings ?? typical ?? 7 * 60;
  const dayType = target.rest ? 'rest' : rec == null ? 'unknown' : rec >= 67 ? 'green' : rec >= 34 ? 'yellow' : 'red';
  const strainForNeed = Math.max(load, d.load.strain7 ?? 0);
  const extras = {
    debt: Math.min((d.sleepDebtMin || 0) * 0.25, 60),
    load: clamp((strainForNeed - 14) * 6, 0, 45),
    low: dayType === 'red' || dayType === 'rest' ? 20 : 0,
  };
  const extra = Math.min(60, extras.debt + extras.load + extras.low); // never ask for more than +1 h at once
  const need = r5(settings.sleepGoalH * 60 + extra);
  let bed = 24 * 60 + wake - need - 15; // minutes after today's midnight (can exceed 1440)
  // Going to bed much earlier than usual rarely works (you just lie awake): move at most 45 min earlier.
  const usualBed = typicalBedMin(date, tz);
  let shifted = false;
  if (usualBed != null && bed < usualBed - 45) { bed = usualBed - 45; shifted = true; }
  bed = r5(bed);
  const sleep = {
    wakeMin: wake, wakeSource: wakeFromSettings != null ? 'settings' : typical != null ? 'your last 14 nights' : 'default',
    needMin: need, bedtimeMin: bed, bedtime: at(bed), wake: at(24 * 60 + wake),
    reasons: [
      `Goal ${settings.sleepGoalH} h`,
      extras.debt ? `Sleep debt ${Math.round(d.sleepDebtMin / 60 * 10) / 10} h over 7 nights: pay back a little each night` : null,
      extras.load ? 'High body load: extra sleep for repair' : null,
      extras.low ? 'Low recovery: extra sleep' : null,
      extra ? `+${Math.round(extra)} min in total (capped at +1 h per night)` : null,
      shifted ? `Capped at 45 min earlier than your usual bedtime (${fmt(usualBed)}); going to bed much earlier rarely works` : null,
    ].filter(Boolean),
  };

  const items = [];
  const add = (it) => items.push({ priority: 2, why: [], ...it });

  // ---- training (§4.2) ----
  const z = d.model.zones;
  const winStart = Math.max(nowMin, wake + 120);
  const winEnd = bed - 150;
  let from = winStart;
  if (winStart <= 16 * 60 && 16 * 60 + 45 <= winEnd) from = 16 * 60;
  const reached = load >= target.low && !target.rest;
  const why = [...target.reasons, `Body load so far ${load.toFixed(1)} (target ${target.low}–${target.high}, max ${target.max})`];
  if (target.rest) {
    add({ id: 'rest', kind: 'rest', priority: 1, title: 'Rest day: no training', detail: 'Your body is showing signs of fighting something off. Gentle walking is fine; skip workouts and sauna/cold plunges.', why });
  } else if (reached) {
    add({ id: 'train-done', kind: 'train', priority: 2, title: 'Target reached: you are done training today',
      detail: `Body load ${load.toFixed(1)} is inside your target. More hard work now mostly adds fatigue; an easy walk is fine.`, why });
  } else if (isToday && winStart + 30 > winEnd) {
    add({ id: 'train-late', kind: 'train', title: 'Too late for a hard session today',
      detail: 'Training now would end close to bedtime. A 15–20 min easy walk is fine; hard sessions tomorrow.', why: [...why, `Bedtime ${fmt(bed)}`], source: 'stutz2019' });
  } else {
    const sore = latest?.soreness >= 4, tired = latest?.energy != null && latest.energy <= 2;
    const kind = dayType === 'green' && !tired ? 'hard' : dayType === 'red' ? 'recovery' : 'moderate';
    const spec = {
      hard: { title: 'Hard session', detail: `Intervals, heavy strength or a long run, 45–75 min. Work blocks in Zone 4–5 (${z[3].from}–${z[4].to} bpm).` },
      moderate: { title: 'Moderate session', detail: `Zone 2 cardio (${z[1].from}–${z[1].to} bpm) or normal strength, 30–60 min. Skip max-effort sets.` },
      recovery: { title: 'Recovery movement', detail: `20–30 min easy walk or mobility, heart rate under ${z[0].to} bpm.` },
    }[kind];
    add({
      id: 'train', kind: 'train', priority: 1, from: at(from), to: at(Math.min(winEnd, Math.max(from + 60, 19 * 60 + 30))),
      title: `${spec.title} · ${fmt(from)}–${fmt(Math.min(winEnd, Math.max(from + 60, 19 * 60 + 30)))}`,
      detail: spec.detail + (sore ? ` You reported soreness ${latest.soreness}/5: avoid loading the sore muscles; do mobility for them instead.` : ''),
      why: [...why, 'Late afternoon is when strength and power usually peak', `Finish by ${fmt(bed - 150)} so it doesn't disturb sleep`],
      source: 'stutz2019',
    });
  }

  // ---- showers (§4.3) ----
  const sick = target.rest;
  if (settings.coldShowers && !sick && (!isToday || nowMin < wake + 90)) {
    add({ id: 'shower-am', kind: 'shower', temp: 'cold', from: at(wake), to: at(wake + 60), title: 'Optional: end your morning shower cold (30–90 s)',
      detail: 'Normal shower, then 30–90 s of cold water at the end. A quick alertness boost.', why: ['Morning, after waking'], source: 'buijze2016' });
  }
  const strengthEnd = strengthToday(date, tz, nowMs);
  if (strengthEnd && settings.goal !== 'endurance') {
    const until = strengthEnd + 4 * 3600e3;
    add({ id: 'shower-post', kind: 'shower', temp: 'warm', from: strengthEnd, to: until, priority: 1,
      title: `After strength: warm shower, no cold until ${fmt((until - midnight) / 60000)}`,
      detail: 'Cold water right after lifting can blunt muscle and strength gains. Use a normal/warm shower; the 4-hour gap is a FitPulse rule of thumb.',
      why: ['You did a strength session today'], source: 'roberts2015' });
  } else if (!sick && (d.exercises.length || load >= 10)) {
    add({ id: 'shower-cardio', kind: 'shower', temp: 'cool', title: 'After cardio: a cool shower is fine',
      detail: 'After cardio, HIIT or sport, cool/cold water is fine if it helps you feel recovered.', why: ['Cardio-type load today, no strength session'] });
  }
  add({ id: 'shower-pm', kind: 'shower', temp: 'warm', priority: 1, from: at(bed - 120), to: at(bed - 60),
    title: `Warm shower or bath · ${fmt(bed - 120)}–${fmt(bed - 60)}`,
    detail: 'About 10 min at 40–42.5 °C, 1–2 h before bed. Afterwards your body cools down faster, which helps you fall asleep.',
    why: [`Bedtime ${fmt(bed)}`], source: 'haghayegh2019' });

  // ---- other timed items (§4.4) ----
  add({ id: 'caffeine', kind: 'caffeine', from: at(bed - 530), title: `Last coffee by ${fmt(bed - 530)}`,
    detail: 'Caffeine stays in your system for hours and shortens sleep even when you fall asleep fine.', why: [`Bedtime ${fmt(bed)}`], source: 'gardiner2023' });
  add({ id: 'winddown', kind: 'winddown', from: at(bed - 60), title: `Wind down · ${fmt(bed - 60)}`,
    detail: 'Dim the lights, put screens away, keep the bedroom cool and dark.', why: [`Bedtime ${fmt(bed)}`] });
  add({ id: 'bed', kind: 'sleep', priority: 1, from: at(bed), title: `In bed by ${fmt(bed)}`,
    detail: (() => { const get = 24 * 60 + wake - bed - 15; return `Gives you about ${Math.floor(get / 60)} h ${String(get % 60).padStart(2, '0')} min of sleep before waking at ${fmt(wake)}${get < need ? ` (you need ~${Math.floor(need / 60)} h ${String(need % 60).padStart(2, '0')}; catch up over the next nights)` : ''}.`; })(), why: sleep.reasons });
  if (dayType === 'red' || dayType === 'rest') {
    add({ id: 'recover', kind: 'recover', from: at(13 * 60), to: at(15 * 60), title: 'Recovery: short nap and fluids',
      detail: 'If you can, nap 10–20 min before 15:00 (longer or later naps hurt tonight\'s sleep). Drink water regularly.', why: [`Recovery ${rec ?? '–'}`] });
  }

  // ---- stress: a breathing break when today runs hot (docs/STRESS.md) ----
  const st = stressDay(date, { detail: false });
  if (isToday && st.day.avg != null && (st.day.avg > 50 || st.day.longestHighMin >= 20)) {
    const when = Math.max(nowMin, wake + 60);
    add({ id: 'breathe', kind: 'breathe', priority: 1, from: at(when), to: at(when + 15),
      title: 'Take 5 minutes of slow breathing',
      detail: 'Breathe in for 4 s and out for 6 s (6 breaths a minute), sitting or lying, for 5 minutes. Do it again whenever the stress line on Today climbs into orange.',
      why: [`Stress today ${st.day.avg} (${st.level ?? 'n/a'})${st.day.longestHighMin ? `, longest high stretch ${st.day.longestHighMin} min` : ''}`], source: 'lehrer2014' });
  }

  // ---- check-ins (§3) ----
  const times = (settings.checkinTimes || []).map(hm);
  CHECKIN_SLOTS.forEach((slot, i) => {
    if (times[i] == null) return;
    const done = checkins.find((c) => c.slot === slot);
    const missed = !done && isToday && nowMin >= (times[i + 1] ?? 24 * 60);
    add({ id: `checkin-${slot}`, kind: 'checkin', slot, done: !!done || missed, missed, from: at(times[i]),
      title: done ? `Check-in (${slot}) done` : missed ? `Check-in (${slot}) skipped` : `How do you feel? (${slot} check-in)`,
      detail: missed ? 'No problem: the next one counts too.' : done ? `Energy ${done.energy}/5 · mood ${done.mood}/5 · stress ${done.stress}/5 · soreness ${done.soreness}/5` : 'Takes 10 seconds and makes your recovery score and suggestions personal.', why: [] });
  });

  const timeline = items.filter((i) => i.from).sort((a, b) => a.from - b.from);
  const untimed = items.filter((i) => !i.from);
  const headline = {
    green: `Green day (recovery ${rec}). Go hard${winStart + 30 <= winEnd ? ` from ${fmt(from)}` : ''}, in bed by ${fmt(bed)}.`,
    yellow: `Yellow day (recovery ${rec}). Train moderately, in bed by ${fmt(bed)}.`,
    red: `Red day (recovery ${rec}). Easy movement only, early night: in bed by ${fmt(bed)}.`,
    rest: `Rest day. ${target.reasons.at(-1)}. In bed by ${fmt(bed)}.`,
    unknown: `Not enough data for a recovery score yet. Moderate training, in bed by ${fmt(bed)}.`,
  }[dayType];
  const topNote = d.recovery?.notes?.find((n) => Math.abs(n.z) >= 1);

  return {
    date, now: nowMs, isToday, headline, sub: topNote?.text || null, dayType,
    recovery: rec, load, strainTarget: target, sleep,
    items: [...untimed, ...timeline], timeline,
    checkins, checkinDue: isToday ? dueCheckinSlot(settings, checkins, nowMin) : null,
    missing, sources: SOURCES, illness,
  };
}
