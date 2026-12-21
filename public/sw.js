// sw.js — Basic service worker for PWA installability
//
// __BUILD__ is substituted by the server with a hash of the client files, so
// every build gets its own cache and the activate handler below deletes the
// previous one. That's what stops an installed PWA booting yesterday's code.
// If this file is ever served unsubstituted the name is simply constant.
const CACHE_NAME = 'bomberman-__BUILD__';

// Offline fallback only (everything but images is network-first below). game.js
// and style.css are cached under the exact ?v=<build> URLs index.html asks for,
// so the copy can only ever be this build's — and the app still boots when it
// is launched while the server is down, instead of a bare unstyled page.
const ASSETS = ['/', '/index.html', '/manifest.json', '/game.js?v=__BUILD__', '/style.css?v=__BUILD__'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(ASSETS)));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then(keys =>
    Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))
  ));
  self.clients.claim();
});

self.addEventListener('fetch', (e) => {
  // Network-first for WebSocket upgrade and dynamic content
  if (e.request.url.includes('ws') || e.request.method !== 'GET') return;

  const url = new URL(e.request.url);
  const isImage = /\.(png|jpg|jpeg|gif|webp)$/i.test(url.pathname);

  if (isImage) {
    // Stale-while-revalidate for images: answer from the cache at once (sprites
    // and icons don't change between rounds), but check the server behind the
    // scenes so a picture replaced under the same name shows up on the next
    // load instead of never. no-cache = a cheap ETag revalidation, not a refetch.
    const cacheP = caches.open(CACHE_NAME);
    let stored = null;
    const fresh = fetch(e.request, { cache: 'no-cache' }).then(response => {
      if (response.ok) {
        const clone = response.clone();
        stored = cacheP.then(cache => cache.put(e.request, clone));
      }
      return response;
    });
    e.respondWith(cacheP.then(cache => cache.match(e.request)).then(cached => cached || fresh));
    e.waitUntil(fresh.then(() => stored).catch(() => {}));
  } else {
    // Network-first for everything else. Same-origin answers are kept as the
    // offline fallback (e.g. the character list), one copy per URL.
    e.respondWith(
      fetch(e.request).then(response => {
        if (response.ok && url.origin === self.location.origin) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(e.request, clone));
        }
        return response;
      }).catch(() => caches.match(e.request))
    );
  }
});
