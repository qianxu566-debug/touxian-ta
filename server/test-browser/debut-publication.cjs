// Serve two successive debut publications to the same mobile tab.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { gunzipSync, gzipSync } = require('node:zlib');
const { chromium } = require('playwright-core');

const site = path.resolve(process.argv[2]);
const origin = 'https://reader.test';
const read = name => fs.readFileSync(path.join(site, 'data', name));
const boot = JSON.parse(gunzipSync(read('boot.json.gz')));
const freshPool = JSON.parse(gunzipSync(read('debut-pool.json.gz')));
const freshStatus = JSON.parse(read('reader-status.json'));
const freshPublication = freshStatus.debutPublication;
const versions = {...freshPublication.versions, debutPool: 'previous-pool'};
delete versions.debutToday;
const oldPublication = {
  publishedAt: new Date(Date.parse(freshPublication.publishedAt) - 30 * 60_000).toISOString(),
  scan: {...freshPublication.scan, primary: 'pending', recent: 'pending'},
  todayCount: freshPool.counts.today + 1,
  versions,
};
const oldPool = {...freshPool, counts: {...freshPool.counts, today: freshPool.counts.today + 1}};
const oldBoot = {...boot, debutPublication: oldPublication, subVers: {...boot.subVers, ...versions}};
const beforeStatus = {...freshStatus, debutPublication: oldPublication};
const marker = /(<script type="application\/json" id="firstPage">).*?(<\/script>)/s;
const oldHTML = fs.readFileSync(path.join(site, 'index.html'), 'utf8').replace(marker,
  (_, head, tail) => head + JSON.stringify({...oldBoot, books: oldBoot.books.slice(0, 30)}).replace(/</g, '\\u003c') + tail);

async function checkTodayWithoutFullPool(browser) {
  const daily = JSON.parse(gunzipSync(read('debut-today.json.gz')));
  const rows = freshPool.books.filter(row => row[13] === freshPool.latestDate);
  assert.deepEqual(daily.books, rows);
  assert.equal(rows.length, freshPublication.todayCount);
  const page = await browser.newPage({viewport: {width: 390, height: 844},
    isMobile: true, hasTouch: true, serviceWorkers: 'block'});
  const dailyGate = Promise.withResolvers();
  try {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/data/debut-pool.json.gz') return route.fulfill({status: 404});
      if (url.pathname === '/data/debut-today.json.gz') await dailyGate.promise;
      const file = path.join(site, url.pathname === '/' ? 'index.html' : url.pathname);
      return fs.existsSync(file) && fs.statSync(file).isFile()
        ? route.fulfill({path: file}) : route.fulfill({status: 404});
    });
    await page.goto(origin + '/?view=debut', {waitUntil: 'domcontentloaded'});
    await page.locator('#debutWin button').first().evaluate(button => button.click());
    await page.waitForFunction(() => document.querySelector('#count .syncRetryBtn'), null, {timeout: 10000});
    assert.doesNotMatch(await page.locator('#count').innerText(), /共/);
    dailyGate.resolve();
    await page.waitForFunction(total => {
      const count = document.querySelector('#count .cntNum');
      return count && Number(count.textContent.replace(/\D/g, '')) === total;
    }, rows.length, {timeout: 10000});
    const onPage = await page.locator('#list article[data-id]').evaluateAll(nodes => nodes.map(n => n.dataset.id));
    const ids = new Set(rows.map(row => String(row[0])));
    assert.equal(onPage.length, Math.min(rows.length, 30));
    assert.ok(onPage.every(id => ids.has(id)));
    assert.deepEqual(errors, []);
    console.log('PASS latest day without full pool', rows.length, 'books');
  } finally {
    dailyGate.resolve();
    await page.close();
  }
}

(async () => {
  const catalogGate = Promise.withResolvers();
  const browser = await chromium.launch({
    channel: process.env.BROWSER_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome'),
    headless: true,
  });
  try {
    const page = await browser.newPage({viewport: {width: 390, height: 844},
      isMobile: true, hasTouch: true, serviceWorkers: 'block'});
    page.setDefaultTimeout(15000);
    await page.clock.install({time: new Date(freshPublication.publishedAt)});
    let released = false, unavailable = true, freshRequests = 0;
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      const name = url.pathname;
      if (name === '/') return route.fulfill({contentType: 'text/html; charset=utf-8', body: oldHTML});
      if (name === '/data/reader-status.json') return route.fulfill({json: released ? freshStatus : beforeStatus});
      if (name === '/data/boot.json.gz') return route.fulfill({body: gzipSync(JSON.stringify(oldBoot))});
      if (name === '/data/debut-today.json.gz' && unavailable) return route.fulfill({status: 404});
      if (name === '/data/catalog-core.json.gz' || name === '/data/radar.json.gz') await catalogGate.promise;
      if (name === '/data/debut-pool.json.gz') {
        if (!released || url.searchParams.get('v') === oldPublication.versions.debutPool) {
          return route.fulfill({body: gzipSync(JSON.stringify(oldPool))});
        }
        freshRequests++;
        if (unavailable) return route.fulfill({status: 503});
      }
      const file = path.join(site, name);
      return fs.existsSync(file) && fs.statSync(file).isFile()
        ? route.fulfill({path: file}) : route.fulfill({status: 404});
    });
    await page.goto(origin + '/?view=debut');
    const countText = amount => '新晋 ' + amount.toLocaleString('zh-CN') + ' 本';
    const visibleCount = text => page.waitForFunction(text =>
      document.querySelector('#debutInsightSum')?.textContent.includes(text), text);
    await visibleCount(countText(oldPool.counts.today));
    catalogGate.resolve();

    released = true;
    await page.clock.fastForward(61_000);
    await page.waitForFunction(() => document.querySelector('#debutState').textContent.includes('显示上一版'));
    assert.match(await page.locator('#debutInsightSum').textContent(), new RegExp(countText(oldPool.counts.today)));
    assert.ok(freshRequests > 0);

    unavailable = false;
    await page.clock.fastForward(61_000);
    await visibleCount(countText(freshPool.counts.today));
    await page.waitForFunction(() => !/显示上一版|正在同步新版/.test(document.querySelector('#debutState').textContent));
    assert.doesNotMatch(await page.locator('#debutState').textContent(), /显示上一版|正在同步新版/);
    assert.deepEqual(errors, []);
    console.log('PASS open mobile radar picks up an evening publication and retains the last count during HTTP 503');
    await checkTodayWithoutFullPool(browser);
  } finally {
    catalogGate.resolve();
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
