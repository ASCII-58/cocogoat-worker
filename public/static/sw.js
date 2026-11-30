// 本地离线部署：禁用上游 workbox SW 的预缓存// （它会预缓存 https://gi.cocogoat.cn 的绝对地址，导致浏览器继续用远端 bundle）
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(
  caches.keys().then((ks) => Promise.all(ks.map((k) => caches.delete(k)))).then(() => self.clients.claim())
));
