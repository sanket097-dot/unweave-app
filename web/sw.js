// Lets the page use several processor cores (browsers ask for these two headers),
// and keeps it working offline. Only this folder's own files pass through here.
const SHELF = "unweave-page";
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET" || new URL(request.url).origin !== location.origin) return;
  event.respondWith((async () => {
    const shelf = await caches.open(SHELF);
    let reply;
    try {
      reply = await fetch(request);
      if (reply.ok) event.waitUntil(shelf.put(request, reply.clone()).catch(() => {}));
    } catch (error) {
      reply = await shelf.match(request, { ignoreSearch: true });
      if (!reply) throw error;
    }
    const headers = new Headers(reply.headers);
    headers.set("Cross-Origin-Opener-Policy", "same-origin");
    headers.set("Cross-Origin-Embedder-Policy", "require-corp");
    return new Response(reply.body, { status: reply.status, statusText: reply.statusText, headers });
  })());
});
