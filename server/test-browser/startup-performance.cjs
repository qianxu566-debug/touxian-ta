// Node 24. Example: node server/test-browser/startup-performance.cjs _site --browser msedge
// Use --browser chromium for Playwright Chromium, or --executable <path> for a local build.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { setTimeout: pause } = require('node:timers/promises');
const { parseArgs } = require('node:util');
const { gunzipSync } = require('node:zlib');
const { chromium } = require('playwright-core');

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { browser: { type: 'string' }, executable: { type: 'string' } },
});
assert.equal(positionals.length, 1, 'Pass a built site directory');
const site = path.resolve(positionals[0]);
const browserName = values.browser || (process.platform === 'win32' ? 'msedge' : 'chromium');
assert(['edge', 'msedge', 'chromium'].includes(browserName), 'Expected Edge or Chromium');
const launchOptions = values.executable ? { executablePath: path.resolve(values.executable) }
  : browserName === 'chromium' ? {} : { channel: 'msedge' };
const budgetMs = 5000;
const delayMs = 20000;

function readData(name) {
  const file = path.join(site, 'data', name + '.json.gz');
  return JSON.parse(gunzipSync(fs.readFileSync(file)));
}
const boot = readData('boot');
const previewIds = new Set([...boot.books.map(b => String(b.id)), ...Object.keys(boot.discovery?.books || {})]);
const target = readData('catalog-core').books.find(b =>
  !previewIds.has(String(b.id)) && b.readers >= 8000 && /^\d+$/.test(b.id) && /^[\p{L}\p{N}]{4,}$/u.test(b.title || ''));
assert(target, 'Build needs at least one searchable title outside the preview');
assert(fs.existsSync(path.join(site, 'sw.js')), 'Expected the bundled build with sw.js');

// Real localhost responses keep worker navigation and Cache Storage active. Do not
// let browser HTTP caching or third-party network traffic mask missed dependencies.
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.gz': 'application/gzip',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.webp': 'image/webp',
};
let phase = 'cold';
const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
  const file = path.resolve(site, '.' + (pathname === '/' ? '/index.html' : pathname));
  function send() {
    if (res.destroyed) return;
    if (!file.startsWith(site + path.sep) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': types[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'self' 'unsafe-inline' blob: data:; worker-src 'self'; connect-src 'self'",
    });
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  }
  // Cold: only the initial HTML arrives. Warm: delay even the document.
  if (phase === 'seed' || (phase === 'cold' && pathname === '/')) return send();
  const timer = setTimeout(send, delayMs);
  res.on('close', () => clearTimeout(timer));
});

function waitForCatalog(page) {
  return page.waitForFunction(total => {
    const n = document.querySelector('#count .cntNum');
    const header = document.querySelector('#size');
    return n && Number(n.textContent.replace(/\D/g, '')) === total
      && Number(header?.textContent.replace(/\D/g, '')) === total && !document.querySelector('#count .syncBadge');
  }, Number(boot.stats.totalBooks));
}

async function seedCache(context, root) {
  const page = await context.newPage();
  await page.goto(root, { waitUntil: 'commit' });
  await waitForCatalog(page);
  const deadline = performance.now() + 30000;
  while (performance.now() < deadline) {
    const ready = await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg?.active?.state !== 'activated') return false;
      const required = ['/', '/data/catalog-core.json.gz', '/data/hot.json'];
      return (await Promise.all(required.map(url => caches.match(url)))).every(Boolean);
    });
    if (ready) {
      await page.close();
      return;
    }
    await pause(100);
  }
  throw Error('First visit did not activate the worker and cache the page, catalog and hot list');
}

async function tapBook(page, stamp) {
  const link = page.locator('#list article[data-id] a.nameLink[data-open-book]').first();
  await link.waitFor({ state: 'visible' });
  stamp('firstCardMs');
  const id = await link.getAttribute('data-open-book');
  assert(/^\d+$/.test(id));
  await link.tap();
  stamp('tapMs');
  await page.locator('#bookDetailView #detailReadPrimary[data-book-id="' + id + '"]').waitFor({ state: 'visible' });
  assert.equal(new URL(page.url()).searchParams.get('book'), id);
  stamp('detailMs');
}

async function home(page, stamp, search) {
  await page.locator('#list article[data-id]').first().waitFor({ state: 'visible' });
  stamp('firstCardMs');
  await waitForCatalog(page);
  stamp('catalogMs');
  assert(!new URL(page.url()).searchParams.has('book'));
  assert(!await page.locator('#bookDetailView').isVisible());
  if (!search) return;
  await page.locator('#q').fill(target.title);
  await page.locator('#q').press('Enter');
  await page.locator('#list article[data-id="' + target.id + '"]').first().waitFor({ state: 'visible' });
  stamp('searchResultMs');
}

async function detail(page, stamp, book) {
  const title = page.locator('body.detailMode #bookDetailView h1.dTitle');
  await title.waitFor({ state: 'visible' });
  assert.equal(new URL(page.url()).searchParams.get('book'), String(book.id));
  assert.equal((await title.innerText()).trim(), book.title.trim());
  assert.equal(await page.locator('#detailReadPrimary').getAttribute('data-book-id'), String(book.id));
  stamp('detailMs');
}

// Each navigation gets one wall-clock budget including the tap or search, not
// a separate five-second timeout per locator. Start after creating the empty tab.
async function visit(context, url, test, check) {
  const page = await context.newPage();
  const result = { test };
  const start = performance.now();
  const stamp = key => { result[key] = Math.round(performance.now() - start); };
  const timeout = Error(test + ' exceeded ' + budgetMs + ' ms');
  let timer;
  try {
    const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(timeout), budgetMs); });
    const run = async () => {
      const response = await page.goto(url, { waitUntil: 'commit' });
      stamp('navigationMs');
      assert.equal(response.status(), 200);
      result.worker = response.fromServiceWorker();
      assert.equal(result.worker, phase !== 'cold');
      await page.waitForFunction(() => performance.getEntriesByName('first-contentful-paint').length > 0);
      result.paintMs = await page.evaluate(() =>
        Math.round(performance.getEntriesByName('first-contentful-paint')[0].startTime));
      await page.locator('#startupStatus').waitFor({ state: 'hidden' });
      await check(page, stamp);
      if (performance.now() - start > budgetMs) throw timeout;
    };
    await Promise.race([run(), deadline]);
  } finally {
    clearTimeout(timer);
    console.log(JSON.stringify(result));
    await page.close();
  }
}

async function main() {
  const browser = await chromium.launch({ ...launchOptions, headless: true });
  const errors = [];
  async function mobile() {
    const ctx = await browser.newContext({
      isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 }, serviceWorkers: 'allow',
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Mobile; wv) AppleWebKit/537.36 Version/4.0 Chrome/130.0.0.0 Mobile Safari/537.36',
    });
    ctx.on('page', page => page.on('pageerror', e => errors.push(e.message)));
    return ctx;
  }
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const root = 'http://127.0.0.1:' + server.address().port + '/';
    console.log(JSON.stringify({ books: boot.stats.totalBooks, browser: browser.version(), delayMs, budgetMs }));
    const cold = await mobile();
    await visit(cold, root, 'cold-html-only', tapBook);
    await cold.close();

    phase = 'seed';
    const warm = await mobile();
    await seedCache(warm, root);
    phase = 'slow';
    const search = (page, stamp) => home(page, stamp, true);
    await visit(warm, root, 'slow-network-search', search);
    for (const [label, book] of [['popular', boot.books[0]], ['outside-preview', target]]) {
      await visit(warm, root + '?book=' + book.id, 'detail-' + label, (page, stamp) => detail(page, stamp, book));
    }
    await visit(warm, root, 'home-after-detail', home);
    await warm.setOffline(true);
    await visit(warm, root, 'offline-search', search);
    await warm.close();
    assert.deepEqual(errors, []);
  } finally {
    server.close();
    server.closeAllConnections();
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
