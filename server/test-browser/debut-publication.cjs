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
const freshCore = JSON.parse(gunzipSync(read('catalog-core.json.gz')));
const oldCore = {...freshCore, dataVer:'previous', coreVersion:'previous-core', books:freshCore.books.slice(30)};
const trendCounts=JSON.parse(gunzipSync(read('trends.json.gz'))).books;
const oldSearchCount=oldCore.books.filter(b=> {
  const readers=trendCounts[b.id]?.[0];
  return (Number.isFinite(readers)?readers:b.readers)>=8000;
}).length;
const shelfId=String(oldCore.books[0].id);
const oldBookRows = freshPool.books.filter(row => row[13] !== freshPool.latestDate).concat(
  freshPool.books.filter(row => row[13] === freshPool.latestDate).slice(0, Math.floor(freshPublication.todayCount/2)),
);
const oldTodayRows = oldBookRows.filter(row => row[13] === freshPool.latestDate);
const oldCounts = {
  total:oldBookRows.length, today:oldTodayRows.length,
  todayMale:oldTodayRows.filter(row=>row[3]===1).length, todayFemale:oldTodayRows.filter(row=>row[3]===0).length,
};
const oldPool = {
  ...freshPool, books:oldBookRows, counts:oldCounts,
  main:freshPool.main?.day===freshPool.latestDate?{...freshPool.main, counts:oldCounts}:freshPool.main,
};
const versions = {...freshPublication.versions, debutPool:'previous-pool'};
delete versions.debutToday;
const oldPublication = {
  ...freshPublication,
  publishedAt: new Date(Date.parse(freshPublication.publishedAt) - 30 * 60_000).toISOString(),
  todayCount:oldCounts.today,
  mainCount:oldPool.main.counts.today,
  versions,
};
const oldBoot = {
  ...boot, dataVer:oldCore.dataVer, debutPublication:oldPublication,
  subVers:{...boot.subVers,...versions,core:oldCore.coreVersion},
  coreBookCount:oldCore.books.length,
  stats:{...boot.stats,totalBooks:oldSearchCount,debutTodayCount:oldCounts.today},
};
const beforeStatus = {...freshStatus, revision:oldBoot.dataVer,
  publishedBuild:oldPublication.publishedAt, debutPublication:oldPublication};
const marker = /(<script type="application\/json" id="firstPage">).*?(<\/script>)/s;
const oldHTML = fs.readFileSync(path.join(site, 'index.html'), 'utf8').replace(marker,
  (_, head, tail) => head + JSON.stringify({...oldBoot, books: oldBoot.books.slice(0, 30)}).replace(/</g, '\\u003c') + tail);

async function checkTodayWithoutFullPool(browser) {
  const daily = JSON.parse(gunzipSync(read('debut-today.json.gz')));
  const rows = freshPool.books.filter(row => row[13] === freshPool.latestDate);
  assert.deepEqual(daily.books, rows);
  assert.equal(rows.length, freshPublication.todayCount);
  const mainRows = freshPool.books.filter(row => row[13] === freshPublication.mainDate);
  assert.equal(mainRows.length, freshPublication.mainCount);
  assert.deepEqual(daily.mainBooks, freshPublication.mainDate === freshPool.latestDate ? [] : mainRows);
  const page = await browser.newPage({viewport: {width: 390, height: 844},
    isMobile: true, hasTouch: true, serviceWorkers: 'block'});
  const dailyGate = Promise.withResolvers();
  let eveningPublished = false;
  const evening = {
    ...freshPublication,
    publishedAt: new Date(Date.parse(freshPublication.publishedAt) + 1000).toISOString(),
    mainDate: freshPool.latestDate,
    mainCount: freshPublication.todayCount,
    versions: {...freshPublication.versions, debutToday:'published-evening'},
  };
  const eveningDaily = {
    ...daily, mainBooks: [],
    main: {day:evening.mainDate, counts:daily.counts, catStats:daily.catStats.latest},
  };
  try {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/data/debut-pool.json.gz') return route.fulfill({status: 404});
      if (url.pathname === '/data/reader-status.json' && eveningPublished) {
        return route.fulfill({json: {...freshStatus, debutPublication:evening}});
      }
      if (url.pathname === '/data/debut-today.json.gz') {
        await dailyGate.promise;
        if(url.searchParams.get('v')===evening.versions.debutToday){
          return route.fulfill({body:gzipSync(JSON.stringify(eveningDaily))});
        }
      }
      const file = path.join(site, url.pathname === '/' ? 'index.html' : url.pathname);
      return fs.existsSync(file) && fs.statSync(file).isFile()
        ? route.fulfill({path: file}) : route.fulfill({status: 404});
    });
    await page.clock.install({time: new Date(freshPool.latestDate + 'T16:00:00+08:00')});
    await page.goto(origin + '/?view=debut', {waitUntil: 'domcontentloaded'});
    await page.waitForFunction(() => document.querySelector('#count .syncRetryBtn'), null, {timeout: 10000});
    assert.doesNotMatch(await page.locator('#count').innerText(), /共/);
    dailyGate.resolve();
    async function verifyCohort(cohort, day) {
      await page.waitForFunction(({total, day}) => {
        const count = document.querySelector('#count .cntNum');
        return count && Number(count.textContent.replace(/\D/g, '')) === total
          && document.querySelector('#debutState').textContent.includes(day);
      }, {total: cohort.length, day}, {timeout: 10000});
      const onPage = await page.locator('#list article[data-id]').evaluateAll(nodes => nodes.map(n => n.dataset.id));
      const ids = new Set(cohort.map(row => String(row[0])));
      assert.equal(onPage.length, Math.min(cohort.length, 30));
      assert.ok(onPage.every(id => ids.has(id)));
    }
    await verifyCohort(mainRows, freshPublication.mainDate);
    await page.getByRole('button', {name:'今天', exact:true}).click();
    await verifyCohort(rows, freshPool.latestDate);
    await page.getByRole('button', {name:'最新主采', exact:true}).click();
    const followingDay = new Date(Date.parse(freshPool.latestDate) + 86400000).toISOString().slice(0,10);
    await page.clock.fastForward(8 * 3600000 + 60000);
    await verifyCohort(mainRows, freshPublication.mainDate);
    assert.match(await page.locator('#debutState').textContent(), /今日暂计 0 本/);
    await page.getByRole('button', {name:'今天', exact:true}).click();
    await page.waitForFunction(day => document.querySelector('#debutState').textContent.includes(day), followingDay);
    assert.equal(await page.locator('#list article[data-id]').count(), 0);
    await page.getByRole('button', {name:'最新主采', exact:true}).click();
    eveningPublished=true;
    await page.clock.fastForward(61000);
    await verifyCohort(rows, freshPool.latestDate);
    assert.deepEqual(errors, []);
    console.log('PASS latest main cohort remains available after midnight without full pool', mainRows.length, 'books');
  } finally {
    dailyGate.resolve();
    await page.close();
  }
}

(async () => {
  const headerGate = Promise.withResolvers();
  const secondCore = Promise.withResolvers();
  const browser = await chromium.launch({
    channel: process.env.BROWSER_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome'),
    headless: true,
  });
  try {
    const page = await browser.newPage({viewport: {width: 390, height: 844},
      isMobile:true, hasTouch:true, serviceWorkers:'block',
      userAgent:'Mozilla/5.0 (Linux; Android 14; wv) Chrome/130.0.0.0 Mobile Safari/537.36'});
    page.setDefaultTimeout(15000);
    await page.clock.install({time: new Date(freshPool.latestDate+'T23:57:00+08:00')});
    let released=false, unavailable=true, coreAttempts=0;
    const errors=[];
    await page.addInitScript(()=>window.addEventListener('touxian:sync-error',e=>(window.syncErrors??=[]).push(e.detail)));
    page.on('pageerror', error=>errors.push(error.message));
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      const name = url.pathname;
      if(name==='/seed')return route.fulfill({contentType:'text/html',body:'<!doctype html><title>Cache fixture</title>'});
      if(name==='/')return route.fulfill({contentType:'text/html; charset=utf-8',body:oldHTML});
      if(name==='/data/reader-status.json')return route.fulfill({json:released?freshStatus:beforeStatus});
      if(name==='/data/boot.json.gz'&&!released)return route.fulfill({body:gzipSync(JSON.stringify(oldBoot))});
      if(name==='/data/catalog-core.json.gz'){
        if(!released||url.searchParams.get('v')===oldCore.coreVersion){
          return route.fulfill({body:gzipSync(JSON.stringify(oldCore))});
        }
        if(unavailable){
          coreAttempts++;
          if(coreAttempts===1)return route.fulfill({body:gzipSync(JSON.stringify(oldCore))});
          secondCore.resolve();
          await headerGate.promise;
          return route.abort().catch(()=>{});
        }
      }
      if(name==='/data/debut-today.json.gz'&&unavailable)return route.fulfill({status:503});
      if(name==='/data/debut-pool.json.gz'){
        if(!released||url.searchParams.get('v')===oldPublication.versions.debutPool){
          return route.fulfill({body:gzipSync(JSON.stringify(oldPool))});
        }
        if(unavailable)return route.fulfill({status:503});
      }
      if(name==='/seed-core.gz')return route.fulfill({body:gzipSync(JSON.stringify(oldCore))});
      if(name==='/seed-pool.gz')return route.fulfill({body:gzipSync(JSON.stringify(oldPool))});
      const file = path.join(site, name);
      return fs.existsSync(file) && fs.statSync(file).isFile()
        ? route.fulfill({path: file}) : route.fulfill({status: 404});
    });
    await page.goto(origin+'/seed');
    await page.evaluate(async ({coreVersion,poolVersion,shelfId})=>{
      const cache=await caches.open('touxian-data-v1');
      for (const [file,from,version] of [
        ['catalog-core','core',coreVersion], ['debut-pool','pool',poolVersion],
      ]){
        const response=await fetch('/seed-'+from+'.gz');
        await cache.put('/data/'+file+'.json.gz',new Response(await response.arrayBuffer(),{headers:{'X-Touxian-Ver':version}}));
      }
      localStorage.setItem('touxian-shelf-v1',JSON.stringify({items:{[shelfId]:{id:shelfId,fatten:true}},
        prefs:{defaultFattenWords:800000}}));
      localStorage.setItem('touxian-theme','light');
      localStorage.setItem('fanshu-filter-debut','{"debutWin":7}');
    }, {coreVersion:oldCore.coreVersion,poolVersion:oldPublication.versions.debutPool,shelfId});
    await page.goto(origin+'/?view=debut');
    await page.getByRole('button', {name:'今天', exact:true}).click();
    const countText = amount => '新晋 ' + amount.toLocaleString('zh-CN') + ' 本';
    const visibleCount = text => page.waitForFunction(text =>
      document.querySelector('#debutInsightSum')?.textContent.includes(text), text);
    await visibleCount(countText(oldPool.counts.today));
    const countValue = async locator=>Number((await page.locator(locator).textContent()).replace(/\D/g,''));
    await page.waitForFunction(total=>Number(document.querySelector('#size').textContent.replace(/\D/g,''))===total,oldSearchCount);
    assert.equal(await countValue('#size'),oldSearchCount);

    released=true;
    await page.clock.fastForward(61_000);
    await page.waitForFunction(()=>window.syncErrors?.some(e=>e.path.endsWith('catalog-core.json.gz')&&e.code==='CATALOG_VERSION_MISMATCH'));
    await page.waitForFunction(()=>window.syncErrors?.some(e=>e.path.endsWith('debut-pool.json.gz')&&e.status===503));
    await page.waitForFunction(()=>document.querySelector('#debutState').textContent.includes('显示上一版'));
    assert.equal(await countValue('#size'),oldSearchCount);
    await page.clock.runFor(1000);
    await secondCore.promise;
    await page.clock.fastForward(19000);
    await page.waitForFunction(()=>window.syncErrors?.some(e=>e.path.endsWith('catalog-core.json.gz')&&e.code==='HEADER_TIMEOUT'));

    await page.context().setOffline(true);
    await page.clock.fastForward(61_000);
    await page.getByRole('button',{name:'最新主采',exact:true}).click();
    await page.waitForFunction(day=>document.querySelector('#debutState').textContent.includes(day),freshPublication.mainDate);
    unavailable=false;
    headerGate.resolve();
    await page.context().setOffline(false);
    await page.evaluate(()=>window.dispatchEvent(new Event('online')));
    await page.waitForFunction(total=>Number(document.querySelector('#size').textContent.replace(/\D/g,''))===total,boot.stats.totalBooks);
    const expected=freshPool.books.filter(row=>row[13]===freshPublication.mainDate);
    await page.waitForFunction(total=>Number(document.querySelector('#count .cntNum')?.textContent.replace(/\D/g,''))===total,expected.length);
    const pages=Math.ceil(expected.length/30);
    const listed=[];
    for(let n=1;n<=pages;n++){
      const ids=await page.evaluate(n=>{
        const input=document.querySelector('#pageInput');input.value=String(n);
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
        return [...document.querySelectorAll('#list article[data-id]')].map(node=>node.dataset.id);
      },n);
      assert.equal(ids.length,Math.min(30,expected.length-(n-1)*30));
      listed.push(...ids);
    }
    assert.deepEqual(new Set(listed),new Set(expected.map(row=>String(row[0]))));
    assert.equal(await page.evaluate(()=>localStorage.getItem('touxian-theme')),'light');
    assert.equal(await page.evaluate(()=>localStorage.getItem('fanshu-filter-debut')),'{"debutWin":7}');
    const shelf=await page.evaluate(()=>JSON.parse(localStorage.getItem('touxian-shelf-v1')));
    assert.equal(shelf.items[shelfId].fatten,true);
    assert.equal(shelf.prefs.defaultFattenWords,800000);
    assert.deepEqual(errors, []);
    console.log('PASS cached WebView keeps usable data, diagnoses stale bytes/503/timeout and upgrades on reconnect',listed.length,'main cohort;',boot.stats.totalBooks,'searchable');
    await checkTodayWithoutFullPool(browser);
  } finally {
    headerGate.resolve();
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
