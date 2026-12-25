// Web push reminders (check-ins, recovery, training window, showers, wind-down).
import webpush from 'web-push';
import { config } from './config.js';
import { getDb, kvGet, kvSet } from './db.js';
import { userSettings } from './metrics.js';
import { plan } from './coach.js';
import { userTz } from './sync.js';
import { today } from './time.js';
import { bandStatus, bandAlert } from './findband.js';

let ready = false;
export function initPush() {
  let keys = kvGet('vapid');
  if (!keys) { keys = webpush.generateVAPIDKeys(); kvSet('vapid', keys); }
  // subject must be a mailto: or https: URL; use the app's own URL (no e-mail needed)
  const subject = config.publicUrl.startsWith('https://') ? config.publicUrl : 'https://localhost.invalid';
  webpush.setVapidDetails(subject, keys.publicKey, keys.privateKey);
  ready = true;
  return keys.publicKey;
}

export const publicKey = () => kvGet('vapid')?.publicKey;

export function subscribe(sub) {
  if (!sub?.endpoint || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) throw Object.assign(new Error('bad subscription'), { status: 400 });
  getDb().prepare('INSERT OR REPLACE INTO push_subs (endpoint, p256dh, auth, created) VALUES (?, ?, ?, ?)')
    .run(sub.endpoint, sub.keys.p256dh, sub.keys.auth, Date.now());
}

export function unsubscribe(endpoint) {
  getDb().prepare('DELETE FROM push_subs WHERE endpoint = ?').run(endpoint);
}

export const subscriptionCount = () => getDb().prepare('SELECT COUNT(*) n FROM push_subs').get().n;

export async function sendAll(payload) {
  if (!ready) initPush();
  const subs = getDb().prepare('SELECT * FROM push_subs').all();
  let sent = 0;
  for (const s of subs) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload), { TTL: 1800 });
      sent++;
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) unsubscribe(s.endpoint); // subscription expired
      else console.warn('push failed:', e.statusCode || e.message);
    }
  }
  return sent;
}

/** Reminders due at `nowMs` (pure, so it can be tested). Each has a unique per-day key. */
export function dueReminders(p, settings, nowMs) {
  const n = settings.notify || {};
  const out = [];
  const within = (t) => t && nowMs >= t && nowMs < t + 30 * 60000; // fire once in a 30-min window
  const quiet = nowMs >= p.sleep.bedtime || nowMs < p.sleep.wake - 24 * 3600e3; // between bedtime and today's wake time
  if (quiet) return out;
  for (const it of p.timeline) {
    if (it.kind === 'checkin' && n.checkin && !it.done && within(it.from)) {
      out.push({ key: `checkin-${it.slot}`, title: 'How do you feel?', body: `Your ${it.slot} check-in takes 10 seconds.`, url: '/#/?checkin=1' });
    }
    if (it.id === 'train' && n.training && within(it.from)) out.push({ key: 'train', title: it.title, body: it.detail, url: '/#/plan' });
    if (it.id === 'caffeine' && n.caffeine && within(it.from)) out.push({ key: 'caffeine', title: it.title, body: 'Switch to decaf or water from now on.', url: '/#/plan' });
    if (it.id === 'shower-pm' && n.shower && within(it.from)) out.push({ key: 'shower-pm', title: 'Time for a warm shower', body: it.detail, url: '/#/plan' });
    if (it.id === 'winddown' && n.winddown && within(it.from)) out.push({ key: 'winddown', title: it.title, body: `${it.detail} In bed by ${new Date(p.sleep.bedtime).toTimeString().slice(0, 5)}.`, url: '/#/plan' });
  }
  const recoveryAt = p.sleep.wake - 24 * 3600e3 + 30 * 60000; // 30 min after this morning's wake time
  // illness early warning: any time during the day once the night's data is in (one per day via notif_log)
  if (n.illness !== false && p.illness?.warn && nowMs >= recoveryAt) {
    out.push({ key: 'illness', title: p.illness.level === 'high' ? 'Your body may be getting sick' : 'Possible early sign of illness', body: `${p.illness.signals.map((x) => x.text).join(' · ')}. Take it easy today.`, url: '/#/' });
  }
  if (n.recovery && within(recoveryAt) && p.recovery != null) out.push({ key: 'recovery', title: `Recovery ${p.recovery}`, body: p.headline, url: '/#/plan' });
  return out;
}

export async function tick(nowMs = Date.now()) {
  const settings = userSettings();
  if (!settings.pushEnabled || !subscriptionCount()) return [];
  const tz = userTz();
  const date = today(tz);
  const p = plan(date, nowMs);
  const sent = [];
  const due = dueReminders(p, settings, nowMs);
  const quiet = nowMs >= p.sleep.bedtime || nowMs < p.sleep.wake - 24 * 3600e3;
  const lost = bandAlert(bandStatus(kvGet('devices') || [], { now: nowMs, alertHours: settings.findBand?.alertHours }), { enabled: settings.notify.band !== false, quiet });
  if (lost) due.push(lost);
  for (const r of due) {
    const key = `${date}:${r.key}`;
    if (getDb().prepare('SELECT 1 FROM notif_log WHERE key = ?').get(key)) continue;
    getDb().prepare('INSERT INTO notif_log (key, ts) VALUES (?, ?)').run(key, nowMs);
    await sendAll({ title: r.title, body: r.body, url: r.url, tag: r.key });
    sent.push(r.key);
  }
  getDb().prepare('DELETE FROM notif_log WHERE ts < ?').run(nowMs - 7 * 86400e3);
  return sent;
}

