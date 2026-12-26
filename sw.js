const CACHE_NAME = 'green-traders-pwa-v1.28';
const APP_VERSION = CACHE_NAME.replace(/^green-traders-pwa-/, '');
const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './pwa-192x192.png',
  './pwa-512x512.png',
  './pwa-maskable-512x512.png',
  './apple-touch-icon.png'
];
const JSPDF_FALLBACK_URL = 'https://cdn.jsdelivr.net/npm/jspdf@4.2.1/dist/jspdf.umd.min.js';

function fetchWithTimeout(input, init = {}, timeoutMs = 8000) {
  if (typeof AbortController === 'undefined') {
    return fetch(input, init);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  return fetch(input, { ...init, signal: ctrl.signal })
    .finally(() => clearTimeout(timer));
}

async function cacheAssetSafely(cache, url, timeoutMs = 8000) {
  try {
    const isShell = url === './index.html' || url === './';
    const fetchUrl = isShell ? `./index.html?_swcb=${Date.now()}` : url;
    const res = await fetchWithTimeout(fetchUrl, { cache: isShell ? 'no-store' : 'reload' }, timeoutMs);
    if (res && res.ok) {
      await cache.put(url, res.clone());
      if (isShell) {
        await cache.put('./index.html', res.clone());
        await cache.put('./', res.clone());
      }
      return true;
    }
  } catch (_) {}
  return false;
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(CACHE_NAME);
      await Promise.allSettled(
        CORE_ASSETS.map((asset) => cacheAssetSafely(cache, asset, 9000))
      );
      // Best-effort prefetch of PDF library so PDF export also works offline
      cacheAssetSafely(cache, JSPDF_FALLBACK_URL, 6000).catch(() => {});
    } catch (_) {}
  })());
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
      .then(() => self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
      .then((clients) => clients.forEach((c) => {
        try { c.postMessage({ type: 'APP_VERSION', version: APP_VERSION }); } catch (_) {}
      }))
  );
});

self.addEventListener('message', (event) => {
  if (event?.data?.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }
  if (event?.data?.type === 'GET_APP_VERSION') {
    const msg = { type: 'APP_VERSION', version: APP_VERSION };
    if (event.source && event.source.postMessage) {
      try { event.source.postMessage(msg); } catch (_) {}
    } else if (event.ports && event.ports[0]) {
      try { event.ports[0].postMessage(msg); } catch (_) {}
    }
  }
});

async function matchShellFromCache(req) {
  const cache = await caches.open(CACHE_NAME);
  return (
    (await cache.match(req, { ignoreSearch: true })) ||
    (await cache.match('./index.html', { ignoreSearch: true })) ||
    (await cache.match('./', { ignoreSearch: true }))
  );
}

function isJsPdfCdnUrl(url) {
  return (
    (url.hostname === 'cdn.jsdelivr.net' || url.hostname === 'cdnjs.cloudflare.com') &&
    url.pathname.includes('jspdf.umd.min.js')
  );
}

function headersSignature(res) {
  if (!res || !res.headers) return '';
  return [
    res.headers.get('etag') || '',
    res.headers.get('last-modified') || '',
    res.headers.get('content-length') || ''
  ].join('|');
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Cache jsPDF library across offline sessions once loaded; never cache Firebase/external APIs
  if (url.origin !== self.location.origin) {
    if (!isJsPdfCdnUrl(url)) return;
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(req, { ignoreSearch: true });
      if (cached) {
        event.waitUntil(
          fetchWithTimeout(req, { cache: 'no-cache' }, 8000)
            .then((res) => (res && res.ok) ? cache.put(req, res.clone()) : null)
            .catch(() => {})
        );
        return cached;
      }
      const netRes = await fetchWithTimeout(req, {}, 10000);
      if (netRes && netRes.ok) {
        cache.put(req, netRes.clone()).catch(() => {});
      }
      return netRes;
    })());
    return;
  }

  // Bypass Service Worker completely for explicit update/version-check probes
  if (url.searchParams.has('_vchk') || url.searchParams.has('_swcb')) {
    return;
  }

  // App Shell (Navigation / HTML): Network-First (4.0s timeout, no-store, cache-busted) so GitHub updates show immediately; falls back to cached shell offline
  if (req.mode === 'navigate' || url.pathname.endsWith('.html') || url.pathname.endsWith('/')) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await matchShellFromCache(req);
      const baseTarget = (url.pathname.endsWith('.html') && !url.pathname.endsWith('/index.html'))
        ? url.pathname
        : './index.html';
      const sep = baseTarget.includes('?') ? '&' : '?';
      try {
        const netRes = await fetchWithTimeout(`${baseTarget}${sep}_swcb=${Date.now()}`, { cache: 'no-store' }, 4000);
        if (netRes && netRes.ok) {
          const ctype = (netRes.headers.get('content-type') || '').toLowerCase();
          if (!ctype || ctype.includes('text/html')) {
            const prevSig = headersSignature(cached);
            const nextSig = headersSignature(netRes);
            await cache.put('./index.html', netRes.clone());
            await cache.put('./', netRes.clone());
            if (req.url && !req.url.includes('?')) {
              await cache.put(req, netRes.clone()).catch(() => {});
            }
            if (cached && prevSig && nextSig && prevSig !== nextSig) {
              self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientsList) => {
                clientsList.forEach((client) => {
                  try { client.postMessage({ type: 'APP_HTML_UPDATED', sig: nextSig }); } catch (_) {}
                });
              }).catch(() => {});
            }
            return netRes;
          }
        }
      } catch (_) {}

      if (cached) return cached;

      const direct = await fetchWithTimeout(req, { cache: 'no-store' }, 8000);
      if (direct && direct.ok) {
        cache.put('./index.html', direct.clone()).catch(() => {});
        cache.put('./', direct.clone()).catch(() => {});
      }
      return direct;
    })());
    return;
  }

  // Other same-origin static files (manifest, icons): Cache-First with network fallback
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(req, { ignoreSearch: true });
    if (cached) return cached;
    const res = await fetchWithTimeout(req, {}, 8000);
    if (res && res.status === 200) {
      cache.put(req, res.clone()).catch(() => {});
    }
    return res;
  })());
});
