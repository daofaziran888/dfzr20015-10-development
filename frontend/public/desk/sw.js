const prefix = `field-notebook:${self.registration.scope}:`;
const cacheName = prefix + "daiban-20261203-v3";
const assets = [
  "./index.html",
  "./desk.css",
  "./main.js",
  "./client.js",
  "./desk-app.js",
  "./desk-store.js",
  "./delegation-core.js",
  "./manifest.webmanifest",
  "./icon-192.png",
  "./icon-512.png",
];
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(cacheName)
      .then((cache) => cache.addAll(assets))
      .then(() => self.skipWaiting()),
  );
});
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(prefix) && key !== cacheName)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});
const urls = new Set(
  assets.map((p) => new URL(p, self.registration.scope).href),
);
self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  url.search = "";
  if (url.href === self.registration.scope) url.pathname += "index.html";
  if (!urls.has(url.href)) return;

  // 页面文档网络优先：发版后立即拿到最新 index.html，离线时回退缓存。
  const isDocument =
    event.request.mode === "navigate" || url.pathname.endsWith("/index.html");
  if (isDocument) {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          const copy = response.clone();
          caches
            .open(cacheName)
            .then((cache) => cache.put(url.href, copy))
            .catch(() => {});
          return response;
        })
        .catch(async () => {
          const cache = await caches.open(cacheName);
          return (
            (await cache.match(url.href)) ||
            Response.error()
          );
        }),
    );
    return;
  }

  // 静态资源缓存优先，缺失时回源并写入缓存。
  event.respondWith(
    caches
      .open(cacheName)
      .then(async (cache) => {
        const cached = await cache.match(url.href);
        if (cached) return cached;
        const response = await fetch(event.request);
        if (response.ok) cache.put(url.href, response.clone()).catch(() => {});
        return response;
      }),
  );
});
