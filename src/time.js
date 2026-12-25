// Small date helpers. Civil dates are 'YYYY-MM-DD' strings in the user's time zone.
const fmtCache = new Map();
function fmt(tz) {
  if (!fmtCache.has(tz)) {
    fmtCache.set(tz, new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }));
  }
  return fmtCache.get(tz);
}

function parts(ms, tz) {
  const p = {};
  for (const { type, value } of fmt(tz).formatToParts(new Date(ms))) p[type] = value;
  return p;
}

/** civil date of an instant (ms) in time zone tz */
export function localDate(ms, tz = 'UTC') {
  const p = parts(ms, tz);
  return `${p.year}-${p.month}-${p.day}`;
}

/** minutes since local midnight */
export function localMinuteOfDay(ms, tz = 'UTC') {
  const p = parts(ms, tz);
  return Number(p.hour) * 60 + Number(p.minute);
}

/** offset of tz from UTC at instant ms, in minutes */
export function tzOffsetMin(ms, tz = 'UTC') {
  const p = parts(ms, tz);
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60000);
}

/** instant (ms) of local midnight at the start of civil date d */
export function dayStart(d, tz = 'UTC') {
  const [y, m, dd] = d.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, dd);
  let ms = guess - tzOffsetMin(guess, tz) * 60000;
  ms = guess - tzOffsetMin(ms, tz) * 60000; // second pass handles DST edges
  return ms;
}

export function addDays(d, n) {
  const [y, m, dd] = d.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, dd + n)).toISOString().slice(0, 10);
}

export function daysBetween(a, b) {
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400e3);
}

export const today = (tz = 'UTC') => localDate(Date.now(), tz);

/** Google `Date` {year, month, day} or CivilDateTime → 'YYYY-MM-DD' */
export function gDate(d) {
  const x = d?.date || d;
  if (!x?.year) return null;
  return `${x.year}-${String(x.month).padStart(2, '0')}-${String(x.day).padStart(2, '0')}`;
}

export function isValidTz(tz) {
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; }
}
