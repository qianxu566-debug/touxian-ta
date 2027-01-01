import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const P='https://touxianta.top', M='https://touxianta.pages.dev';
const makeGzip=x=>gzipSync(JSON.stringify(x));
const gz=x=>new Response(makeGzip(x));
const start=async handler=>{
  globalThis.location={href:P+'/'};
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{onLine:true}});
  globalThis.window=new EventTarget();
  const calls=[];
  globalThis.fetch=async(url,opts)=>{calls.push(new URL(url));return handler(new URL(url),opts);};
  const reader=await import('../../assets/reader.js?test='+Math.random());
  return {reader,calls};
};
const core='/data/catalog-core.json.gz', V='1022be13e1';
test('primary network rejection falls through to a verified current core',async()=>{
  const {reader,calls}=await start(u=>{if(u.origin===P)throw new TypeError('Failed to fetch');return gz({coreVersion:V,books:[{id:'1'}]});});
  const r=await reader.fetchWithRetry(core,{ver:V,retries:0});
  assert.equal(r.data.coreVersion,V);
  assert.deepEqual(calls.map(x=>x.origin),[P,M]);
  assert.equal(reader.syncFailureDetails().length,0);
});
test('a reachable but stale alternate core is rejected, with both routes logged',async()=>{
  const {reader}=await start(u=>{if(u.origin===P)throw new TypeError('Failed to fetch');return gz({coreVersion:'40316ba36b',books:[{id:'1'}]});});
  await assert.rejects(reader.fetchWithRetry(core,{ver:V,retries:0}),/CATALOG_VERSION_MISMATCH/);
  const [a,b]=reader.syncFailureDetails();
  assert.deepEqual([a.origin,a.code,a.stage,a.bytes,a.attempt],[P,'NETWORK_ERROR','headers',0,1]);
  assert.deepEqual([b.origin,b.code,b.stage],[M,'CATALOG_VERSION_MISMATCH','validate']);
});
test('mirror accepts only a byte-verified hot intro pack',async()=>{
  const bytes=makeGzip({'1':'actual introduction'}),ver=createHash('sha1').update(bytes).digest('hex').slice(0,10);
  const {reader}=await start(u=>u.origin===P?Promise.reject(new TypeError('Network error')):new Response(bytes));
  const r=await reader.fetchWithRetry('/data/intros-hot.json.gz',{ver,retries:0});
  assert.equal(r.data['1'],'actual introduction');
  globalThis.fetch=async url=>new URL(url).origin===P?Promise.reject(new TypeError('Network error')):gz({'1':'old'});
  await assert.rejects(reader.fetchWithRetry('/data/intros-hot.json.gz',{ver,retries:0}),/VERSION_MISMATCH/);
});
test('bucket failover verifies the independent group version and rejects stale mirrors',async()=>{
  const ver='54b63cfe20';
  for(const actual of ['54b63cfe20','old']){
    const {reader,calls}=await start(u=>{if(u.origin===P)throw new TypeError('Failed to fetch');if(u.pathname.endsWith('boot.json.gz'))return gz({dataVer:'mirror',subVers:{cardIntros:actual}});return gz({'1':'intro'});});
    const req=reader.fetchWithRetry('/data/card-intros/b01.json.gz',{ver,retries:0});
    if(actual===ver)assert.equal((await req).data['1'],'intro');
    else await assert.rejects(req,/MIRROR_VERSION_MISMATCH/);
    assert.equal(calls.filter(x=>x.pathname.endsWith('boot.json.gz')).length,1);
  }
});
test('a stalled cover route is cancelled only after the verified alternate succeeds',async()=>{
  const bytes=makeGzip({'123':'https://p.byteimg.com/cover'});
  const ver=createHash('sha1').update(bytes).digest('hex').slice(0,10);
  let cancelled=false;
  const {reader,calls}=await start((u,{signal})=>u.origin===M?new Response(bytes):new Promise((_,reject)=>{
    signal.addEventListener('abort',()=>{cancelled=true;reject(Error('cancelled'));});
  }));
  const result=await reader.fetchWithRetry('/data/catalog-covers.json.gz',{ver,timeoutMs:20000,retries:0});
  assert.equal(result.data['123'],'https://p.byteimg.com/cover');
  assert.equal(cancelled,true);
  assert.deepEqual(calls.map(u=>u.origin),[P,M]);
  assert.deepEqual(reader.syncFailureDetails(),[]);
});
test('a failed backup does not cancel the valid slow page',async()=>{
  const valid=Promise.withResolvers(),ver='55bc67ff10';
  const {reader}=await start(u=>{
    if(u.origin===P)return valid.promise;
    setTimeout(()=>valid.resolve(gz({123:'full text'})),80);
    throw new TypeError('unreachable');
  });
  const result=await reader.fetchWithRetry('/data/intro-pages/b50.json.gz',{ver,retries:0});
  assert.equal(result.data['123'],'full text');
  assert.deepEqual(reader.syncFailureDetails(),[]);
});
test('do not route account API or arbitrary URLs to the mirror',async()=>{
  const {reader,calls}=await start(()=>{throw new TypeError('Failed to fetch');});
  await assert.rejects(reader.fetchWithRetry('/api/account',{retries:0,gz:false}));
  assert.deepEqual(calls.map(u=>u.origin),[P]);
});
// Exercise the actual sync scheduler with a hung core and trend request, not a
// second implementation of the order. The visible media must already be in flight.
test('cover and hot intro start before the full catalog finishes',async()=>{
  const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
  const source=html.slice(html.indexOf('async function syncDatasets('),html.indexOf('async function initBackgroundSync('));
  const coreGate=Promise.withResolvers(); const started=[];
  const ctx={activeDataVer:'revision',activeSubVers:{core:'c',covers:'v',introsHot:'i',hot:'h',dates:'d',radar:'r',trends:'t'},cachedVers:{},failedTasks:new Set(),debutPublication:null,
    source:{separateCovers:true},mode:'search',mold:0,bootData:null,
    runSyncTask:(key)=>{started.push(key);return key==='core'?coreGate.promise:Promise.resolve();},
    ensureDebutPool:()=>{},ensureDebutPre:()=>{},
  };
  const sync=vm.runInNewContext(source+';syncDatasets',ctx);const done=sync('revision');
  assert.ok(started.includes('core'));assert.ok(started.includes('covers'));assert.ok(started.includes('introsHot'));
  assert.ok(!started.includes('trends'));coreGate.resolve();await done;
  assert.ok(started.includes('trends'));
});
