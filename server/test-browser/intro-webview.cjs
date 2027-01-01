// Reproduce a 200 response with no body bytes, NOT an HTTP error or header timeout.
// node server/test-browser/intro-webview.cjs _site [older-built-site] [production origin]
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { gzipSync, gunzipSync } = require('node:zlib');
const site = path.resolve(process.argv[2] || '_site');
const oldSite = process.argv[3];
const live = process.argv[4];
const origin = live || 'https://touxianta.top';
const read = (base, name) => JSON.parse(gunzipSync(fs.readFileSync(path.join(base,'data',name+'.json.gz'))));
const old = read(oldSite||site,'catalog-core');
for(const book of old.books)delete book.introPreview;
old.coreVersion='old-no-preview';
const screenshot=['7588916310734556184','7677045373495430169'];
const texts={};
for(let i=0;i<read(site,'boot').introChunks;i++)Object.assign(texts,read(site,'intros-'+i));
const rows=old.books.filter(b=>b.readers>=8000);
const wanted=oldSite?screenshot:[null];
const bytes=gzipSync(JSON.stringify(old));
(async()=>{
 const browser=await chromium.launch({channel: process.env.BROWSER_CHANNEL || (process.platform==='win32'?'msedge':'chrome'),headless:true});
 try{
  const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,serviceWorkers:'block',
    userAgent:'Mozilla/5.0 (Linux; Android 14; wv) AppleWebKit/537.36 Version/4.0 Chrome/149.0.0.0 Mobile Safari/537.36'});
  const errors=[],loaded=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>{
   window.TouxianNativeShelf={};
   window.stalled=[];
   const request=window.fetch.bind(window);
   window.fetch=(url,opts={})=>{
     const p=new URL(url,location.href).pathname;
     if(!/^\/data\/(?:catalog-core|intro-pages\/b\d+|card-intros\/b\d+|books\/b\d+|intros-(?:hot|\d+))\.json\.gz$/.test(p))return request(url,opts);
     window.stalled.push(p);
     return Promise.resolve(new Response(new ReadableStream({
       start(controller){
         opts.signal?.addEventListener('abort',()=>controller.error(new DOMException('BodyStreamBuffer was aborted','AbortError')),{once:true});
       }
     }),{status:200}));
   };
  });
  await page.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.pathname==='/seed')return route.fulfill({body:'<!doctype html>',contentType:'text/html'});
    if(url.pathname==='/legacy.gz')return route.fulfill({body:bytes});
    if(url.pathname.startsWith('/data/intro-text/')){
      loaded.push(url.pathname);
      // Hold the secondary response until the 200-with-no-bytes stream starts.
      if(!live)return new Promise(resolve=>setTimeout(resolve,1200)).then(()=>
        route.fulfill({path:path.join(site,url.pathname)}).catch(()=>{}));
    }
    if(route.request().resourceType()==='image')return route.abort();
    if(live)return route.continue();
    if(url.origin!==origin)return route.abort();
    const file=path.join(site,url.pathname==='/'?'index.html':url.pathname);
    return fs.existsSync(file)?route.fulfill({path:file}):route.fulfill({status:404});
  });
  await page.goto(origin+'/seed');
  await page.evaluate(async()=>{
   const old=await (await fetch('/legacy.gz')).arrayBuffer();
   const cache=await caches.open('touxian-data-v1');
   await cache.put('/data/catalog-core.json.gz',new Response(old,{headers:{'X-Touxian-Ver':'old-no-preview'}}));
  });
  await page.goto(origin+'/?refresh='+Date.now(),{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>Number(document.querySelector('#pageInput').max)>900);
  for(const target of wanted){
   const n=target?1+Math.floor(rows.findIndex(b=>b.id===target)/30):656;
   const t=Date.now();
   await page.locator('#pageInput').evaluate((input,n)=>{
     input.value=n;input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
   },n);
   const id=target||await page.locator('#list article[data-id]').first().getAttribute('data-id');
   const card=page.locator('#list article[data-id="'+id+'"]');
   await card.scrollIntoViewIfNeeded({timeout:4500});
   await page.waitForFunction(({id,text})=>{
     const el=document.querySelector('#list article[data-id="'+id+'"] .blurb');
     return el&&!el.hidden&&!el.dataset.retry&&el.textContent===text;
   },{id,text:texts[id]},{timeout:live?10000:4500});
   console.log('FULL',id,n,Date.now()-t+'ms',texts[id].length,'characters');
   await card.locator('.blurb').tap();
   assert.deepEqual(await card.locator('.blurbParas p').allTextContents(),texts[id].split(/\n+/).map(s=>s.trim()).filter(Boolean));
   await card.locator('.blurbFold').tap();
  }
  const state=await page.evaluate(async()=>{
    const hit=await (await caches.open('touxian-data-v1')).match('/data/catalog-core.json.gz');
    return {cache:hit.headers.get('X-Touxian-Ver'),stalled:[...new Set(window.stalled)].slice(0,10)};
  });
  console.log(state,loaded.slice(0,8));
  assert.equal(state.cache,'old-no-preview');
  assert.ok(state.stalled.includes('/data/catalog-core.json.gz'));
  if(!live)assert.ok(state.stalled.some(p=>p.includes('/intro-pages/')));
  assert.ok(loaded.length>0);
  assert.deepEqual(errors,[]);
 } finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
