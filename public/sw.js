// Service worker: app shell cached for offline use; API is network-first with the last response as a fallback.
const VERSION = 'fitpulse-v10';
const SHELL = ['/', '/index.html', '/styles.css', '/app.js', '/charts.js', '/ble-hr.js', '/oximeter.js', '/hrv.js', '/sensors.js', '/zonecoach.js', '/findband.js', '/manifest.webmanifest', '/icons/icon.svg', '/icons/icon-192.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.startsWith('/auth/') || url.pathname.startsWith('/webhook/')) return;

  if (url.pathname.startsWith('/api/')) {
    // Only cache read-only data endpoints
    const cacheable = /^\/api\/(dashboard|trends|heart|sleep)$/.test(url.pathname);
    e.respondWith(
      fetch(e.request).then((res) => {
        if (cacheable && res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(e.request, copy)); }
        return res;
      }).catch(async () => {
        const hit = cacheable && await caches.match(e.request);
        if (!hit) return new Response(JSON.stringify({ error: 'Offline' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
        const body = await hit.text();
        return new Response(body, { headers: { 'Content-Type': 'application/json', 'X-From-Cache': '1' } });
      }),
    );
    return;
  }

  // Shell: network-first (a deploy shows up immediately), cache when offline
  e.respondWith(
    fetch(e.request).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(e.request, copy)); }
      return res;
    }).catch(async () => (await caches.match(e.request, { ignoreSearch: true })) || caches.match('/index.html')),
  );
});

// ---- push reminders (v2) ----
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'FitPulse', {
    body: d.body || '', tag: d.tag || 'fitpulse', icon: '/icons/icon-192.png', badge: '/icons/icon-192.png',
    data: { url: d.url || '/' },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = e.notification.data?.url || '/';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) if (new URL(c.url).origin === location.origin) { c.navigate(url); return c.focus(); }
    return self.clients.openWindow(url);
  }));
});
