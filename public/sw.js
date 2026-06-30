// Service Worker:接收 push 弹通知 + 点击通知聚焦/打开页面。
// PWA / 推送的前提(尤其 iOS:必须"添加到主屏幕"后此 SW 才能收到 push)。
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: 'Claude 状态站', body: event.data ? event.data.text() : '' };
  }
  const title = data.title || 'Claude 状态站';
  const options = {
    body: data.body || '',
    tag: data.tag || undefined,
    renotify: !!data.renotify,
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    lang: 'zh',
    data: { url: data.url || '/' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  // 纵深防御:无论 payload 里 url 是什么,都规范化为本站同源路径,跨源一律退回 '/'
  let url = '/';
  try {
    const u = new URL((event.notification.data && event.notification.data.url) || '/', self.location.origin);
    if (u.origin === self.location.origin) url = u.pathname + u.search;
  } catch {
    url = '/';
  }
  event.waitUntil(
    (async () => {
      const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const c of all) {
        // 已开着本站的窗口 → 聚焦它
        if ('focus' in c) {
          try {
            await c.navigate(url);
          } catch {
            /* 跨源或不支持 navigate 时忽略 */
          }
          return c.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(url);
    })()
  );
});
