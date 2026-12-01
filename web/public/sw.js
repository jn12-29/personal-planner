const name = "xu-private-shell-v1";
self.addEventListener("install", (event) =>
  event.waitUntil(self.skipWaiting()),
);
self.addEventListener("activate", (event) =>
  event.waitUntil(self.clients.claim()),
);

self.addEventListener("message", (event) => {
  if (event.data?.type !== "cache-shell" || !Array.isArray(event.data.assets))
    return;
  const assets = event.data.assets
    .map((value) => new URL(value, self.location.origin))
    .filter(
      (url) =>
        url.origin === self.location.origin &&
        /^\/assets\/.+\.(m?js|css)$/.test(url.pathname),
    );
  event.waitUntil(
    (async () => {
      const cache = await caches.open(name);
      await cache.addAll([
        "/",
        "/manifest.webmanifest",
        "/planner.svg",
        ...assets.map((asset) => asset.href),
      ]);
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  const navigation = event.request.mode === "navigate";
  if (
    url.origin !== self.location.origin ||
    url.pathname.startsWith("/api/") ||
    event.request.method !== "GET" ||
    (!navigation && !url.pathname.startsWith("/assets/"))
  )
    return;
  event.respondWith(
    fetch(event.request).catch(async () => {
      const cache = await caches.open(name);
      return (
        (await cache.match(navigation ? "/" : event.request)) ??
        Response.error()
      );
    }),
  );
});
