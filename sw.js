// ✅ 客戶端頁面 (index / fleet / booking) 及 CSS / JS：Stale-While-Revalidate（秒開快取，背景自動更新）
// ✅ 司機／後台頁面 (driver / database)：網絡優先
// ✅ 圖片 / 字體 / 鈴聲：緩存優先
const CACHE_NAME = 'taxi-service-20261225-v2';
const urlsToCache = [
  '/',
  '/index.html',
  '/fleet.html',
  '/tailwind-compiled.css',
  '/theme.css',
  '/theme.js',
  '/logo.jpeg',
  '/icon.jpeg',
  '/icon192.jpeg',
  '/icon512.jpeg',
  '/comf.jpeg',
  '/m7.jpeg',
  '/e9.jpeg',
  '/bee.jpeg',
  '/NOAH.jpeg',
  '/wecomcode.jpeg',
  '/hotline.jpeg'
];

// =========================================================
// 安裝：預緩存核心檔案 + 即刻接管
// =========================================================
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache =>
        Promise.allSettled(
          urlsToCache.map(url =>
            cache.add(url).catch(err => {
              console.warn('[SW] Precache skipped:', url, err && err.message);
            })
          )
        )
      )
      .then(() => self.skipWaiting())
  );
});

// =========================================================
// 啟動：清舊 cache + 接管所有 client
// =========================================================
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(cacheNames => {
      return Promise.all(
        cacheNames.map(cacheName => {
          if (cacheName !== CACHE_NAME) {
            return caches.delete(cacheName);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

// =========================================================
// 判斷請求類型
// =========================================================
function isHTML(request) {
  return request.mode === 'navigate' ||
         (request.headers.get('accept') || '').includes('text/html');
}

function isCSSorJS(url) {
  return /\.(css|js)(\?.*)?$/i.test(url.pathname);
}

function isStaticAsset(url) {
  return /\.(jpe?g|png|gif|webp|svg|ico|woff2?|ttf|otf|mp3)(\?.*)?$/i.test(url.pathname);
}

function isPortalPage(url) {
  return url.pathname === '/driver.html' || url.pathname === '/database.html';
}

// ⭐ 用 reload 模式繞過瀏覽器 HTTP 緩存
function fetchFresh(request) {
  try {
    return fetch(request, { cache: 'reload' });
  } catch (e) {
    return fetch(request);
  }
}

// ⭐ Stale-While-Revalidate：即時回傳快取秒開畫面，同時背景更新快取
function staleWhileRevalidate(event, fallbackUrl) {
  const req = event.request;
  const networkUpdate = fetchFresh(req)
    .then(response => {
      if (response && response.ok) {
        const copy = response.clone();
        caches.open(CACHE_NAME).then(cache => cache.put(req, copy));
      }
      return response;
    })
    .catch(() => null);

  event.waitUntil(networkUpdate);

  return caches.match(req, { ignoreSearch: false }).then(cached => {
    if (cached) return cached;
    if (fallbackUrl) {
      return caches.match(fallbackUrl).then(fb => fb || networkUpdate);
    }
    return networkUpdate;
  }).then(res => {
    if (res) return res;
    if (fallbackUrl) return caches.match(fallbackUrl);
    return new Response('Offline', { status: 503, statusText: 'Service Unavailable' });
  });
}

// =========================================================
// Fetch 攔截
// =========================================================
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);

  // 只處理同源請求
  if (url.origin !== self.location.origin) return;

  // 永不攔截或快取 Netlify Functions API 請求
  if (url.pathname.startsWith('/.netlify/functions/')) return;

  // 只處理 GET
  if (event.request.method !== 'GET') return;

  // ── 1) HTML ──
  if (isHTML(event.request)) {
    // 司機／後台頁面維持網絡優先
    if (isPortalPage(url)) {
      event.respondWith(
        fetchFresh(event.request)
          .then(response => {
            if (response && response.ok) {
              const copy = response.clone();
              caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy));
            }
            return response;
          })
          .catch(() => caches.match(event.request))
      );
      return;
    }

    // 客戶頁面（index / fleet / booking 等）：秒開快取＋背景自動更新
    const fallback = (url.pathname === '/' || url.pathname === '/index.html') ? '/index.html' : null;
    event.respondWith(staleWhileRevalidate(event, fallback));
    return;
  }

  // ── 2) CSS / JS：秒開快取＋背景自動更新 ──
  if (isCSSorJS(url)) {
    event.respondWith(staleWhileRevalidate(event, null));
    return;
  }

  // ── 3) 圖片 / 字體 / 鈴聲：緩存優先 ──
  if (isStaticAsset(url)) {
    event.respondWith(
      caches.match(event.request).then(cached => {
        if (cached) return cached;
        return fetch(event.request).then(response => {
          if (!response || response.status !== 200 || response.type !== 'basic') {
            return response;
          }
          const copy = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy));
          return response;
        });
      })
    );
    return;
  }

  // ── 4) 其他同源請求：網絡優先 fallback cache ──
  event.respondWith(
    fetch(event.request)
      .then(response => {
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy));
        }
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});

// =========================================================
// 背景推播通知：接收 Web Push 並彈出系統通知（支援即時單及預約單）
// =========================================================
self.addEventListener('push', event => {
  event.waitUntil((async () => {
    let payload = {
      title: '🚨 新的士訂單',
      body: '有新訂單待接，請盡快查看',
      url: '/driver.html?tab=open',
      tag: 'new-taxi-order',
      orderType: 'instant',
      tab: 'open'
    };

    if (event.data) {
      try {
        const parsed = event.data.json();
        if (parsed && typeof parsed === 'object') {
          payload = { ...payload, ...parsed };
        }
      } catch (e) {
        try {
          const text = await event.data.text();
          if (text) payload.body = text;
        } catch (_) {}
      }
    }

    const title = String(payload.title || '🚨 新的士訂單');
    const options = {
      body: String(payload.body || '有新訂單待接，請盡快查看'),
      icon: payload.icon || '/icon192.jpeg',
      badge: payload.badge || '/icon.jpeg',
      tag: payload.tag || 'new-taxi-order',
      renotify: true,
      requireInteraction: payload.requireInteraction !== false,
      silent: false,
      vibrate: Array.isArray(payload.vibrate) ? payload.vibrate : [200, 100, 200, 100, 300],
      data: {
        url: payload.url || '/driver.html',
        tab: payload.tab || (payload.orderType === 'booking' ? 'bookings' : 'open'),
        orderType: payload.orderType || 'instant',
        bookingId: payload.bookingId || ''
      }
    };

    // iOS PWA 修復：顯示新通知前先關閉同 tag 嘅舊通知，避免系統重複疊加提示
    try {
      if (options.tag && self.registration.getNotifications) {
        const existing = await self.registration.getNotifications({ tag: options.tag });
        existing.forEach(n => {
          try { n.close(); } catch (_) {}
        });
      }
    } catch (_) {}

    try {
      await self.registration.showNotification(title, options);
    } catch (showErr) {
      console.warn('[SW] showNotification fallback:', showErr && showErr.message);
      await self.registration.showNotification(title, {
        body: options.body,
        icon: options.icon,
        data: options.data
      });
    }

    // 若接單頁面已開啟於前景，即時通知佢 refreshOrders()（唔會重複響聲）
    const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clientList) {
      try {
        if (new URL(client.url).pathname === '/driver.html') {
          client.postMessage({
            type: 'PUSH_RECEIVED',
            orderType: options.data.orderType,
            bookingId: options.data.bookingId,
            tab: options.data.tab
          });
        }
      } catch (_) {}
    }
  })());
});

// =========================================================
// 點擊系統通知：開啟或聚焦接單頁面並切換至對應分頁（唔強制重載）
// =========================================================
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const data = event.notification.data || {};
  const targetUrl = data.url || '/driver.html';
  let targetTab = data.tab || '';
  if (!targetTab) {
    try {
      targetTab = new URL(targetUrl, self.location.origin).searchParams.get('tab') || '';
    } catch (_) {}
  }

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async clientList => {
      for (const client of clientList) {
        try {
          if (new URL(client.url).pathname === '/driver.html') {
            if ('focus' in client) {
              await client.focus();
            }
            if (targetTab) {
              client.postMessage({ type: 'OPEN_TAB', tab: targetTab });
            }
            return client;
          }
        } catch (_) {}
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return null;
    })
  );
});

// =========================================================
// 手動更新
// =========================================================
self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});
