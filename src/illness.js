// Early illness warning: several overnight signals moving the "sick" way at once.
// Wearable studies saw resting HR rise, HRV fall, breathing rate and skin temperature rise a day or more
// before symptoms of infections such as flu/COVID-19:
//   Mishra T et al. 2020, Nat Biomed Eng 4:1208 · Radin JM et al. 2020, Lancet Digit Health 2:e85 ·
//   Smarr BL et al. 2020, Sci Rep 10:21640 (skin temperature) · Miller DJ et al. 2020, PNAS (respiratory rate).
// Not a diagnosis: alcohol, a late hard workout, travel or a hot room can do the same.
import { getDailyRange } from './db.js';
import { baseline } from './metrics.js';
import { addDays, today } from './time.js';
import { userTz } from './sync.js';

const r1 = (x) => Math.round(x * 10) / 10;

export function illnessCheck(date = today(userTz())) {
  const daily = getDailyRange(addDays(date, -35), date);
  const d = daily[date] || {};
  const signals = [];
  const z = (key) => { const b = baseline(daily, key, date); return d[key] != null && b ? { v: d[key], b, z: (d[key] - b.mean) / Math.max(b.sd, key === 'resp' ? 0.3 : key === 'rhr' ? 1 : 0.5) } : null; };
  const rhr = z('rhr');
  if (rhr && rhr.z >= 1.5 && rhr.v - rhr.b.mean >= 3) signals.push({ key: 'rhr', text: `Resting HR ${Math.round(rhr.v)} bpm (normal ${r1(rhr.b.mean)})` });
  const hrv = z('hrv');
  if (hrv && hrv.z <= -1.5) signals.push({ key: 'hrv', text: `HRV ${r1(hrv.v)} ms (normal ${r1(hrv.b.mean)})` });
  const resp = z('resp');
  if (resp && resp.v - resp.b.mean >= 1) signals.push({ key: 'resp', text: `Breathing rate ${r1(resp.v)}/min (normal ${r1(resp.b.mean)})` });
  if (d.temp_dev != null && d.temp_dev >= 0.4) signals.push({ key: 'temp', text: `Skin temperature +${r1(d.temp_dev)} °C above your baseline` });
  // two or more at once, at least one of them not HRV (HRV alone swings a lot)
  const warn = signals.length >= 2 && signals.some((s) => s.key !== 'hrv');
  const strong = signals.length >= 3;
  return {
    date, warn, level: strong ? 'high' : warn ? 'possible' : 'none', signals,
    advice: warn ? 'Your body may be fighting something. Take it easy today: no hard training, extra sleep, fluids. If you feel ill, log it in a check-in.' : null,
  };
}
