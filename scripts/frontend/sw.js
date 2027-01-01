// The shell is one public HTML file. Never intercept API calls or cache a URL
// containing a book ID, an account action, a query, or any other user input.
const root = new URL('./', self.registration.scope);
const shellCache = 'touxian-home-v1';
let updating, lastVerifiedHome=0;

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
    await cache.put(root.href, response.clone());
    if(html.includes('intro-text'))lastVerifiedHome=Date.now();
    return response;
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
  const fresh=refreshHome().catch(() => null);
  const stored=caches.open(shellCache).then(cache => cache.match(root.href)).catch(() => null);
  event.waitUntil(fresh);
  // WebView can retain an older shell for many launches. Give the network a
  // short chance while preserving the previous shell when offline or slow.
  const agent=request.headers.get('user-agent')||'';
  const webView=agent.includes('; wv')||/TouxianTaApp/i.test(agent);
  // A just-verified WebView shell can start immediately. Still refresh in
  // the background; old pre-migration shells do not qualify for this path.
  const response=webView&&Date.now()-lastVerifiedHome>60000
    ?Promise.race([fresh,new Promise(resolve=>setTimeout(()=>resolve(null),750))]).then(hit=>hit||stored)
    :stored;
  event.respondWith(response.then(hit=>hit||fresh).then(hit=>hit||fetch(request)));
});
