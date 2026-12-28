/* ============================================================================
   AMZEICHNEN.CH — SERVICE WORKER (PWA + OFFLINE ARCHIV)
   ============================================================================ */
const SHELL_CACHE = 'amz-shell-v17';
const CDN_CACHE = 'amz-cdn-v1';
const MEDIA_CACHE = 'amz-media-v2';
const ACTIVE_CACHES = new Set([SHELL_CACHE, CDN_CACHE, MEDIA_CACHE]);

const SHELL_URLS = [
  './',
  './index.html',
  './folien-planer/',
  './folien-planer/index.html',
  './admin/',
  './admin/index.html',
  './manifest.webmanifest',
  './favicon.ico',
  './assets/logo-si.png',
  './assets/coa-generator.js',
  './assets/icon-192.png',
  './assets/icon-512.png',
  './assets/icon-maskable-512.png',
  './assets/apple-touch-icon.png',
  './assets/favicon-32x32.png',
  './assets/favicon-16x16.png'
];

const CDN_URLS = [
  { url: 'https://cdn.tailwindcss.com/3.4.17', mode: 'no-cors' },
  { url: 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/dist/umd/supabase.min.js', mode: 'cors' },
  { url: 'https://fonts.googleapis.com/css2?family=Courier+Prime:ital,wght@0,400;0,700;1,400&family=JetBrains+Mono:ital,wght@0,400;0,600;0,700;1,400&family=Space+Mono:ital,wght@0,400;0,700;1,400&family=VT323&display=swap', mode: 'cors' },
  { url: 'https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;600;700&family=VT323&display=swap', mode: 'cors' }
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const shellCache = await caches.open(SHELL_CACHE);
    await Promise.allSettled(
      SHELL_URLS.map((u) => shellCache.add(new Request(u, { cache: 'reload' })))
    );

    const cdnCache = await caches.open(CDN_CACHE);
    await Promise.allSettled(
      CDN_URLS.map(async ({ url, mode }) => {
        const res = await fetch(new Request(url, { mode }));
        if (res && (res.ok || res.type === 'opaque')) {
          await cdnCache.put(url, res);
        }
      })
    );

    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys.filter((k) => k.startsWith('amz-') && !ACTIVE_CACHES.has(k)).map((k) => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

function isCdnHost(hostname) {
  return (
    hostname === 'cdn.tailwindcss.com' ||
    hostname === 'cdn.jsdelivr.net' ||
    hostname === 'fonts.googleapis.com' ||
    hostname === 'fonts.gstatic.com'
  );
}

function isPublicArtworkMedia(url) {
  return url.pathname.includes('/storage/v1/object/public/public-artworks/');
}

async function fetchWithTimeout(request, timeoutMs = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(request, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Range-Anfragen (Video-Streaming) und eigenständige Canva-Kopie /zwischen nicht abfangen
  if (
    request.headers.has('range') ||
    url.pathname === '/zwischen' ||
    url.pathname.startsWith('/zwischen/')
  ) {
    return;
  }

  // Nie Supabase REST-API, Auth oder private Storage-Buckets cachen
  if (
    url.pathname.startsWith('/rest/') ||
    url.pathname.startsWith('/auth/') ||
    url.pathname.startsWith('/functions/') ||
    url.pathname.includes('/storage/v1/object/authenticated/') ||
    url.pathname.includes('/git-backups/')
  ) {
    return;
  }

  // 1. Öffentliche Werk- & Produktbilder aus Supabase Storage (Cache-First + CORS-sicher)
  if (isPublicArtworkMedia(url)) {
    event.respondWith((async () => {
      const cache = await caches.open(MEDIA_CACHE);
      const cached = await cache.match(request);
      // Nie eine opake (no-cors) Cache-Antwort an einen CORS-Request (Admin-Canvas / PDF) liefern
      const usableCached = (cached && (request.mode !== 'cors' || cached.type !== 'opaque')) ? cached : null;
      const networkPromise = fetch(request).then((res) => {
        if (res && (res.ok || (res.type === 'opaque' && request.mode !== 'cors'))) {
          cache.put(request, res.clone());
        }
        return res;
      }).catch(() => null);

      if (usableCached) {
        return usableCached;
      }
      return (await networkPromise) || cached || Response.error();
    })());
    return;
  }

  // 2. Externe CDN-Skripte & Google Fonts (Stale-While-Revalidate)
  if (isCdnHost(url.hostname)) {
    event.respondWith((async () => {
      const cache = await caches.open(CDN_CACHE);
      const cached = await cache.match(request);
      const networkPromise = fetch(request).then((res) => {
        if (res && (res.ok || res.type === 'opaque')) {
          cache.put(request, res.clone());
        }
        return res;
      }).catch(() => null);

      return cached || (await networkPromise) || Response.error();
    })());
    return;
  }

  // Nur Same-Origin-Anfragen ab hier behandeln
  if (url.origin !== self.location.origin) return;

  // 3. Seiten-Navigation (Network-First mit schnellem Offline-Fallback)
  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      const cache = await caches.open(SHELL_CACHE);
      try {
        const netRes = await fetchWithTimeout(request, 4500);
        if (netRes && netRes.ok) {
          cache.put(request, netRes.clone());
          return netRes;
        }
      } catch (_err) {}

      const exactCached = await cache.match(request, { ignoreSearch: true });
      if (exactCached) return exactCached;

      if (url.pathname.includes('folien-planer')) {
        const fpCached = await cache.match('./folien-planer/index.html');
        if (fpCached) return fpCached;
      }
      return (await cache.match('./index.html')) || (await cache.match('./')) || Response.error();
    })());
    return;
  }

  // 4. Lokale statische Assets (Stale-While-Revalidate)
  event.respondWith((async () => {
    const cache = await caches.open(SHELL_CACHE);
    const cached = await cache.match(request, { ignoreSearch: true });
    const networkPromise = fetch(request).then((res) => {
      if (res && res.ok) {
        cache.put(request, res.clone());
      }
      return res;
    }).catch(() => null);

    return cached || (await networkPromise) || Response.error();
  })());
});

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }

  if (data.type === 'CACHE_IMAGE_URLS' && Array.isArray(data.urls)) {
    event.waitUntil((async () => {
      const cache = await caches.open(MEDIA_CACHE);
      const uniqueUrls = [...new Set(data.urls.filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u)))];
      let cachedCount = 0;

      for (const imgUrl of uniqueUrls) {
        try {
          const existing = await cache.match(imgUrl);
          if (existing) {
            cachedCount += 1;
            continue;
          }
          const res = await fetch(new Request(imgUrl, { mode: 'cors' })).catch(() => fetch(new Request(imgUrl, { mode: 'no-cors' })));
          if (res && (res.ok || res.type === 'opaque')) {
            await cache.put(imgUrl, res);
            cachedCount += 1;
          }
        } catch (_err) {}
      }

      const clients = await self.clients.matchAll({ includeUncontrolled: true });
      clients.forEach((client) => {
        client.postMessage({
          type: 'OFFLINE_PACK_DONE',
          cached: cachedCount,
          total: uniqueUrls.length
        });
      });
    })());
  }
});
