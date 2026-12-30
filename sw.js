// Offline support. Online, every request goes to the network as usual; the
// caches are only read when the network fails. The app copy is written by the
// app itself when the reader turns offline mode on, and kept fresh here.
const APP = 'rakatain-shell';
const AUDIO = 'rakatain-verse-audio';
// Stamped per deploy so browsers notice the worker changed.
const BUILD = '143e9be95288';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim().then(refreshApp)));

// A new version replaces the whole offline copy at once, so a reader who goes
// offline later never gets old and new files mixed.
async function refreshApp() {
  try {
    if (!(await caches.has(APP))) return;
    const cache = await caches.open(APP);
    const marker = await cache.match('__build__');
    if (marker && (await marker.text()) === BUILD) return;
    const listing = await fetch('offline-manifest.json', { cache: 'no-store' });
    if (!listing.ok) return;
    const base = self.registration.scope;
    for (const path of await listing.json()) {
      const url = new URL(path, base).href;
      const response = await fetch(url, { cache: 'reload' });
      if (!response.ok) return;
      await cache.put(url, response);
    }
    await cache.put('__build__', new Response(BUILD));
  } catch (_) {}
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  // Verse recordings fetched ahead through the site are not part of the app.
  if (url.origin === self.location.origin && url.pathname.startsWith('/verse-audio/')) return;
  if (url.origin === self.location.origin) {
    event.respondWith(fromNetworkThenApp(request));
  } else if (url.hostname === 'cdn.islamic.network') {
    event.respondWith(fromSavedAudio(request));
  }
});

// Offline, a connection that answers slowly or not at all is treated like no
// connection once a saved copy exists, so a page never hangs waiting. Online,
// the network always answers, however slow: a saved copy from an older build
// next to fresh files would open the app half old and half new.
const PATIENCE = 6000;

async function fromNetworkThenApp(request) {
  const hasApp = await caches.has(APP);
  const network = fetch(request).then((response) => {
    if (response.ok && response.type === 'basic' && !request.headers.has('range') && hasApp) {
      const copy = response.clone();
      caches.open(APP).then((cache) => cache.put(request, copy));
    }
    return response;
  });
  if (!hasApp) return network;
  if (self.navigator.onLine) {
    try {
      return await network;
    } catch (error) {
      const copy = await savedCopy(request);
      if (copy) return copy;
      throw error;
    }
  }
  network.catch(() => {});
  const saved = savedCopy(request);
  const late = new Promise((resolve) => setTimeout(resolve, PATIENCE)).then(async () => (await saved) || network);
  try {
    return await Promise.race([network, late]);
  } catch (error) {
    const copy = await saved;
    if (copy) return copy;
    throw error;
  }
}

async function savedCopy(request) {
  const cache = await caches.open(APP);
  const saved = (await cache.match(request, { ignoreSearch: true })) ||
    (request.mode === 'navigate' ? await cache.match(new URL('./', self.registration.scope).href) : undefined);
  return saved ? withRange(request, saved) : undefined;
}

async function fromSavedAudio(request) {
  const saved = await (await caches.open(AUDIO)).match(request.url);
  if (!saved) return fetch(request);
  return withRange(request, saved);
}

// Media elements ask for byte ranges, and Safari will not play without a
// partial answer. Opaque copies cannot be sliced and are returned whole.
async function withRange(request, response) {
  const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.get('range') || '');
  if (!range || response.type === 'opaque') return response;
  const body = await response.arrayBuffer();
  const start = Number(range[1]);
  const end = range[2] ? Math.min(Number(range[2]), body.byteLength - 1) : body.byteLength - 1;
  if (start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${body.byteLength}` } });
  return new Response(body.slice(start, end + 1), {
    status: 206,
    headers: {
      'Content-Type': response.headers.get('Content-Type') || 'audio/mpeg',
      'Content-Range': `bytes ${start}-${end}/${body.byteLength}`,
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
    },
  });
}

// Gentle reminders sent by the server. The payload carries the text and the
// in-app route to open; nothing else about the reader is in it.
self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (_) {}
  if (!data.title) return;
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body || '',
      icon: 'icons/Icon-192.png',
      badge: 'icons/Icon-maskable-192.png',
      tag: data.tag || 'rakatain',
      lang: 'ar',
      dir: 'rtl',
      data: { route: data.route || '' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const route = (event.notification.data && event.notification.data.route) || '';
  const target = new URL('./' + (route ? '#' + route : ''), self.registration.scope).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      for (const client of windows) {
        if ('focus' in client) {
          client.navigate(target);
          return client.focus();
        }
      }
      return self.clients.openWindow(target);
    }),
  );
});
