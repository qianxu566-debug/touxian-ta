// The shell is one public HTML file. Never intercept API calls or cache a URL
// containing a book ID, an account action, a query, or any other user input.
const root = new URL('./', self.registration.scope);
const shellCache = 'touxian-home-v1';
let updating;

function refreshHome() {
  if (updating) return updating;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  updating = (async () => {
    const response = await fetch(root.href, {
      cache:'no-cache', credentials:'omit', redirect:'error', signal:controller.signal,
    });
    if (response.status !== 200 || !response.headers.get('content-type')?.startsWith('text/html')) return;
    const html = await response.clone().text();
    if (!html.includes('</html>')) return;
    const cache = await caches.open(shellCache);
    if (!html.includes('<meta name="touxian-shell" content="1">')) {
      // A rollback can remove sw.js, but an installed worker keeps running.
      // Retire only when the server returns the site's full unbundled page.
      if (html.includes('<title>偷闲獭') && html.includes('id="bookDetailView"')) {
        await cache.delete(root.href);
        await self.registration.unregister();
      }
      return;
    }
    await cache.put(root.href, response);
  })().finally(() => { clearTimeout(timer); updating = null; });
  return updating;
}

self.addEventListener('install', event => {
  event.waitUntil(refreshHome().then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || request.mode !== 'navigate') return;
  const url = new URL(request.url);
  if (url.origin !== root.origin || ![root.pathname, root.pathname+'index.html'].includes(url.pathname)) return;
  if (url.searchParams.has('refresh') || url.searchParams.has('v')) return;
  // Serve the last working page immediately. A background check prepares the
  // next navigation, without replacing a page the reader is already using.
  event.waitUntil(refreshHome().catch(() => {}));
  event.respondWith(caches.open(shellCache).then(cache => cache.match(root.href))
    .catch(() => null).then(hit => hit || fetch(request)));
});
