// node server/test-browser/intro-regression.cjs [built site directory]
// Node 22+, Playwright Core + installed Edge or Chrome. No external HTTP traffic.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { gunzipSync, gzipSync } = require('node:zlib');
const { createHash } = require('node:crypto');
const { chromium } = require('playwright-core');

const site = path.resolve(process.argv[2] || path.join(__dirname, '../../_site'));
const read = name => JSON.parse(gunzipSync(fs.readFileSync(path.join(site, 'data', name + '.json.gz'))));
const boot = read('boot');
const excluded = new Set([
  ...Object.keys(read('intros-hot')),
  ...boot.books.map(book => String(book.id)),
  ...Object.keys(boot.discovery?.books || {}),
]);
// Compare against the independent full-text search corpus, not the card response.
const full = {};
for (let i = 0; i < boot.introChunks; i++) Object.assign(full, read('intros-' + i));
const covers = read('catalog-covers');
const bucketPath = id => '/data/card-intros/b' + id.slice(-2) + '.json.gz';
const coreRows = read('catalog-core').books;
const trendRows = read('trends').books;
assert.equal(coreRows.filter(b=>b.readers>=8000).length,boot.stats.totalBooks,'search cutoff before trend hydration');
assert.ok(coreRows.every(b=>!Number.isFinite(trendRows[b.id]?.[0]) || b.readers===trendRows[b.id][0]),
  'background trend hydration must not reorder the catalog');
const pageIndex = new Map(coreRows.map((book, i) => [String(book.id), Math.floor(i / 90)]));
const pagePath = id => '/data/intro-pages/b' + pageIndex.get(id) + '.json.gz';
const introPaths = ids => ids.flatMap(id => [pagePath(id), bucketPath(id)]);
const validCover = id => {
  if (!covers[id]) return false;
  const expiry = new URL(covers[id]).searchParams.get('x-expires');
  return !expiry || Number(expiry) * 1000 > Date.parse(boot.updated);
};
const origin = 'https://reader.test';
const core = '/data/catalog-core.json.gz';
const hot = '/data/intros-hot.json.gz';
const mockCover = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="60"><rect width="40" height="60"/></svg>';

async function verifyCover(page, selector) {
  await page.locator(selector).evaluate(card => card.scrollIntoView({block: 'center', behavior: 'instant'}));
  // The covers and trend tables can repaint the list while the image is decoding.
  await page.waitForFunction(async selector => {
    const img = document.querySelector(selector + ' img.coverImg');
    if (!img?.getClientRects().length || img.naturalWidth !== 40) return false;
    try { await img.decode(); return img.isConnected; } catch { return false; }
  }, selector);
}

async function jump(page, number) {
  const input = page.locator('#pageInput');
  // Commit in one event-loop turn so background repaints cannot reset the input mid-entry.
  await input.evaluate((node, n) => {
    node.value = String(n);
    node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  }, number);
  assert.equal(await input.inputValue(), String(number));
  return page.locator('#list article[data-id]').evaluateAll(cards => cards.map(c => c.dataset.id));
}

async function checkDeepPage(page, number, {expectedId, skip = new Set()} = {}) {
  const ids = await jump(page, number);
  const id = expectedId || ids.find(id =>
    !excluded.has(id) && full[id]?.trim().length > 150 && validCover(id) &&
    !skip.has('/data/books/b' + id.slice(-2) + '.json.gz') &&
    !skip.has(bucketPath(id)) && !skip.has(pagePath(id)));
  assert.ok(id && ids.includes(id), 'Need a long non-hot introduction on page ' + number);
  const selector = '#list article[data-id="' + id + '"]';
  const card = page.locator(selector);
  console.log('Checking page', number, id);
  await verifyCover(page, selector);
  // Touching the title or moving the pointer can mask broken automatic loading.
  const preview = card.locator('.blurb');
  await page.waitForFunction(({ selector, prefix }) => {
    const node = document.querySelector(selector + ' .blurb');
    return node?.getClientRects().length && node.textContent.trim().startsWith(prefix);
  }, { selector, prefix: full[id].trim().slice(0, 20) }, { timeout: 5000 });
  const paragraphs = full[id].split(/\n+/).map(line => line.trim()).filter(Boolean);
  await preview.tap();
  await page.waitForFunction(({ selector, paragraphs }) => {
    const lines = Array.from(document.querySelectorAll(selector + ' .blurbParas p'), p => p.textContent);
    return JSON.stringify(lines) === JSON.stringify(paragraphs);
  }, { selector, paragraphs }, { timeout: 5000 });
  await card.locator('.blurbFold').tap();
  await card.locator('.nameLink').tap();
  const detail = page.locator('#detailIntroBody');
  await detail.waitFor({ state: 'visible' });
  const copy = page.locator('#detailCopyTitle');
  const title = await page.locator('.dTitle').textContent();
  const before = page.url();
  await page.evaluate(() => {
    window.lastCopied = null;
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{window.lastCopied=text;}}});
  });
  await copy.tap();
  assert.equal(await page.evaluate(()=>window.lastCopied),title);
  assert.equal(page.url(),before);
  assert.equal((await copy.textContent()).trim(),'已复制');
  assert.ok(await copy.evaluate(b=>b.getBoundingClientRect().right<=innerWidth));
  if(number===421){
    await page.evaluate(()=>{
      navigator.clipboard.writeText=async()=>{throw Error('denied')};
      document.execCommand=cmd=>{window.fallbackCopy=document.activeElement.value;return cmd==='copy'};
    });
    await copy.tap();
    assert.equal(await page.evaluate(()=>window.fallbackCopy),title);
    await page.evaluate(()=>{document.execCommand=()=>{throw Error('blocked')}});
    await copy.tap();
    assert.match(await page.locator('#detailCopyHint').textContent(),/长按/);
    assert.equal(await page.locator('body > textarea').count(),0);
  }
  await page.locator('#detailIntroToggle[aria-expanded="false"]').tap();
  assert.deepEqual(await detail.locator('p').allTextContents(), paragraphs);
  await page.locator('#detailBackBtn').tap();
  await card.waitFor({ state: 'visible' });
  console.log('Page', number, id, 'cover, card, expanded paragraphs and detail OK');
  return id;
}


async function checkMediaRecovery(browser) {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block',
  });
  let outage = true;
  let coverFailures = 0;
  const errors = [];
  const coverPath = '/data/catalog-covers.json.gz';
  try {
    await page.clock.install({time: new Date(boot.updated)});
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.request().resourceType() === 'image'
        ? route.fulfill({contentType: 'image/svg+xml', body: mockCover}) : route.abort();
      const name = url.pathname;
      if (outage && (name === coverPath || /^\/data\/(intro-pages|card-intros|books)\//.test(name))) {
        if (name === coverPath) coverFailures++;
        return route.fulfill({status: 503});
      }
      const file = path.join(site, name === '/' ? 'index.html' : name);
      return fs.existsSync(file) && fs.statSync(file).isFile()
        ? route.fulfill({path: file}) : route.fulfill({status: 404});
    });
    await page.goto(origin, {waitUntil: 'commit'});
    await page.waitForFunction(() => Number(document.querySelector('#pageInput').max) > 900);
    const ids = await jump(page, 650);
    const previews = await page.locator('#list article[data-id]').evaluateAll(cards =>
      cards.map(c => [c.dataset.id, c.querySelector('.blurb:not([hidden])')?.textContent]));
    assert.equal(previews.length,30);
    for(const [bid,text] of previews)assert.ok(text?.startsWith(full[bid].trim().slice(0,20)),bid+' missing offline preview');
    const id = ids.find(id => !excluded.has(id) && full[id]?.trim().length > 150 && validCover(id));
    assert.ok(id, 'Need a deep book served by both unavailable resources');
    const selector = '#list article[data-id="' + id + '"]';
    const card = page.locator(selector);
    await page.waitForFunction(selector => {
      const node = document.querySelector(selector);
      if (!node) return false;
      const rect = node.getBoundingClientRect();
      if (rect.bottom <= 0 || rect.top >= innerHeight) node.scrollIntoView({block: 'center', behavior: 'instant'});
      return node.dataset.introUnavailable === '1';
    }, selector);
    assert.equal(await card.locator('img.coverImg').count(), 0);
    assert.ok(coverFailures >= 3, 'Cover table should have exhausted initial retries');
    outage = false;
    await page.clock.fastForward(61_000);
    await page.waitForFunction(({selector, prefix}) => {
      const card = document.querySelector(selector);
      return card?.querySelector('.blurb')?.textContent===prefix
        && !card.querySelector('.blurb').dataset.retry
        && card.querySelector('img.coverImg')?.naturalWidth === 40;
    }, {selector, prefix: full[id]}, {timeout: 12000});
    assert.deepEqual(errors, []);
    console.log('PASS mobile cover table and introduction recover after simultaneous HTTP 503');
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await chromium.launch({
    channel: process.env.BROWSER_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome'), headless: true,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  const dataGate = Promise.withResolvers(), hotGate = Promise.withResolvers(), oldGate = Promise.withResolvers();
  let holdOld = false, failPages = false, holdCovers = false, slowPages = false;
  const lateMedia=Promise.withResolvers();
  const blocked = new Set(), missing = new Set(), oldPaths = new Set();
  const errors = [], requests = [];
  try {
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block',
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/149.0.0.0 Mobile Safari/537.36',
    });
    page.setDefaultTimeout(10000);
    // Use the publication clock so replaying older signed-cover fixtures stays deterministic.
    await page.clock.setFixedTime(new Date(boot.updated));
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) {
        if (route.request().resourceType() === 'image' && /\.(byteimg\.com|fqnovelpic\.com|bytecdn\.cn|toutiaoimg\.com)$/.test(url.hostname)) {
          return route.fulfill({ contentType: 'image/svg+xml', body: mockCover });
        }
        return route.abort();
      }
      const name = url.pathname;
      if (name.startsWith('/data/') || name === '/catalog.gz') {
        requests.push(name);
        await dataGate.promise;
        if (name === hot) await hotGate.promise;
        if ((holdCovers && name === '/data/catalog-covers.json.gz') || (slowPages && name.startsWith('/data/intro-pages/'))) {
          blocked.add(name);
          await lateMedia.promise;
        }
        if (failPages && name.startsWith('/data/intro-pages/')) {
          missing.add(name);
          return route.fulfill({status: 404});
        }
        if ((holdOld && /^\/data\/(intro-pages|card-intros)\//.test(name)) || oldPaths.has(name)) {
          blocked.add(name);
          await oldGate.promise;
        }
      }
      const file = path.join(site, name === '/' ? 'index.html' : name);
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return route.fulfill({ status: 404 });
      return route.fulfill({ path: file });
    });
    const ready = () => page.waitForFunction(() => Number(document.querySelector('#pageInput').max) > 900);
    await page.goto(origin, { waitUntil: 'commit' });
    const first = page.locator('#list article[data-id]:has(img.coverImg):has(.blurb:not([hidden]))').first();
    await first.waitFor({ state: 'visible' });
    assert.equal(await page.locator('#list article[data-id]').count(), 30);
    await verifyCover(page, '#list article[data-id="' + await first.getAttribute('data-id') + '"]');
    await first.locator('.blurb').waitFor({ state: 'visible' });
    console.log('Embedded first page, cover and intro visible with all data blocked');
    dataGate.resolve();
    await ready();
    if (!requests.includes(hot)) await page.waitForRequest(r => new URL(r.url()).pathname === hot);
    // A slow popular pack must not serialize every unrelated card behind it.
    const firstId = await checkDeepPage(page, 153);
    assert.ok(requests.includes(pagePath(firstId)), 'Expected a page introduction request');
    hotGate.resolve();
    failPages = true;
    const fallbackId = await checkDeepPage(page, 421, { skip: new Set(requests) });
    failPages = false;
    assert.ok(missing.has(pagePath(fallbackId)), 'Fixture must exercise an actual missing page');
    assert.ok(requests.includes(bucketPath(fallbackId)), 'Missing page must use the book-ID bucket');
    await checkDeepPage(page, 900);
    // Leave before old page requests finish. Keep even its late fallbacks blocked.
    holdOld = true;
    const oldIds = await jump(page, 265);
    for (const name of introPaths(oldIds)) oldPaths.add(name);
    for (const id of oldIds) {
      if ([...blocked].some(key => oldPaths.has(key))) break;
      await page.locator('#list article[data-id="' + id + '"]').evaluate(card => card.scrollIntoView({block:'center', behavior:'instant'}));
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    }
    holdOld = false;
    assert.ok([...blocked].some(key => oldPaths.has(key)), 'No old page request was withheld');
    console.log('Old page withheld, switching to an unseen book');
    await checkDeepPage(page, 650, { skip: new Set([...requests, ...oldPaths]) });
    oldGate.resolve();
    assert.equal(requests.filter(name => name === core).length, 1);
    // WebView may reopen from an older cover cache while both live media
    // endpoints stall. Keep the pack unavailable until the tap test completes.
    const oldCoverBytes=gzipSync(JSON.stringify({[firstId]:covers[firstId]}));
    const oldCoverVer=createHash('sha1').update(oldCoverBytes).digest('hex').slice(0,10);
    await page.evaluate(async ({bytes,ver})=>{
      const cache=await caches.open('touxian-data-v1');
      await cache.put('/data/catalog-covers.json.gz',new Response(new Uint8Array(bytes),{headers:{'X-Touxian-Ver':ver}}));
    },{bytes:[...oldCoverBytes],ver:oldCoverVer});
    holdCovers=true;
    const warmStart = requests.length;
    await page.reload({ waitUntil: 'commit' });
    await ready();
    await checkDeepPage(page, 153, { expectedId: firstId });
    assert.ok(!requests.slice(warmStart).includes(core), 'Reopening downloaded unchanged catalog');
    assert.ok(!requests.slice(warmStart).includes(pagePath(firstId)), 'Reopening downloaded unchanged intro page');
    assert.ok(!requests.some(name => /^\/data\/intros-\d/.test(name)), 'Browsing fetched full-text search chunks');
    assert.ok(blocked.has('/data/catalog-covers.json.gz'),'new covers should still be blocked');
    slowPages=true;
    const slowIds=await jump(page,182);
    const slowId=slowIds.find(id=>!excluded.has(id)&&full[id]?.length>150&&!requests.includes(bucketPath(id)));
    assert.ok(slowId);
    const slowPage=pagePath(slowId);
    {
      const selector='#list article[data-id="'+slowId+'"]';
      await page.locator(selector+' .blurb').tap();
      await page.waitForFunction(({selector,text})=>
        document.querySelector(selector+' .blurb')?.textContent===text,{selector,text:full[slowId]},{timeout:3500});
      assert.ok(blocked.has(slowPage)&&requests.includes(bucketPath(slowId)));
    }
    lateMedia.resolve();
    assert.deepEqual(errors, []);
    console.log('PASS mobile cold and cached introductions outside the popular pack');
    await checkMediaRecovery(browser);
  } finally {
    lateMedia.resolve();
    dataGate.resolve();
    hotGate.resolve();
    oldGate.resolve();
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
