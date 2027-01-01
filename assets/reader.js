const CN_TIME=8*3600000;
const DATA_CACHE_NAME='touxian-data-v1';
export const dayString=(ms=Date.now())=>new Date(ms+CN_TIME).toISOString().slice(0,10);

function cacheUrl(path){return new URL(path,location.href).href;}
async function openDataCache(){
  try{return (typeof caches!=='undefined'&&caches?.open)?await caches.open(DATA_CACHE_NAME):null;}catch{return null;}
}
async function decodeBuf(buf,gz){
  if(!buf||!buf.byteLength)throw Error('EMPTY_BODY');
  if(gz)return new Response(new Response(buf).body.pipeThrough(new DecompressionStream('gzip'))).json();
  return JSON.parse(new TextDecoder().decode(buf));
}
export function syncRequestError(code, path, version=''){
  const url=new URL(path,location.href);
  const error=Error(code);
  error.code=code;
  error.sync={origin:url.origin,path:url.pathname,version,code};
  return error;
}

const recentSyncFailures=new Map();
export function syncFailureDetails(){return [...recentSyncFailures.values()].slice(-12);}
export function reportSyncFailure(error){
  if(!error?.sync)return;
  const info=error.sync;
  const key=info.origin+info.path+':'+(info.attempt||0);
  recentSyncFailures.delete(key);
  recentSyncFailures.set(key,info);
  if(recentSyncFailures.size>24)recentSyncFailures.delete(recentSyncFailures.keys().next().value);
  window.dispatchEvent(new CustomEvent('touxian:sync-error',{detail:info}));
}

export async function verifyGzipVersion({buf},version,path){
  if(!/^[a-f0-9]{10}$/.test(version)||!globalThis.crypto?.subtle)return;
  const digest=await crypto.subtle.digest('SHA-1',buf);
  const short=[...new Uint8Array(digest).slice(0,5)].map(byte=>byte.toString(16).padStart(2,'0')).join('');
  if(short!==version)throw syncRequestError('VERSION_MISMATCH',path,version);
}

const PRIMARY_ORIGIN='https://touxianta.top';
const MIRROR_ORIGIN='https://touxianta.pages.dev';
const plainIntro=/^\/data\/intro-text\/b\d+\.json$/;
const hashedData=/^\/data\/(?:catalog-covers|cover-backups|intros-hot|intros-\d+|trends|radar|book-dates|debut-pool|debut-today|debut-pre)\.json\.gz$/;
const groupedData=/^\/data\/(intro-pages|card-intros|debut-intros|books)\/b\d+\.json\.gz$/;
const groupVersion={'intro-pages':'introPages','card-intros':'cardIntros','debut-intros':'debutIntros'};
const mirrorChecks=new Map();
function routeCandidates(local,ver){
  if(!/^\/(?:data\/|history\/|catalog\.gz$)/.test(local.pathname))return [local];
  if(local.origin===MIRROR_ORIGIN)return [new URL(local.pathname+local.search,PRIMARY_ORIGIN),local];
  // Never send account actions, arbitrary URLs, or unidentified versioned data to the mirror.
  const checked=local.pathname==='/data/catalog-core.json.gz'||hashedData.test(local.pathname)||plainIntro.test(local.pathname)||groupedData.test(local.pathname);
  const manifest=/^\/data\/(?:boot\.json\.gz|reader-status\.json)$/.test(local.pathname);
  if(local.origin===PRIMARY_ORIGIN&&((ver&&checked)||manifest))return [local,new URL(local.pathname+local.search,MIRROR_ORIGIN)];
  return [local];
}
async function mirrorBoot(origin){
  const now=Date.now();
  let record=mirrorChecks.get(origin);
  if(record&&record.until>now)return record.promise;
  const ctrl=new AbortController();
  const timer=setTimeout(()=>ctrl.abort(),7000);
  const promise=(async()=>{
    const response=await fetch(origin+'/data/boot.json.gz',{cache:'no-cache',signal:ctrl.signal});
    if(!response.ok)throw Error('MIRROR_MANIFEST_HTTP_'+response.status);
    const data=await decodeBuf(await response.arrayBuffer(),true);
    if(!data?.subVers||!data?.dataVer)throw Error('MIRROR_MANIFEST_INVALID');
    return data;
  })().finally(()=>clearTimeout(timer));
  record={until:now+15000,promise};mirrorChecks.set(origin,record);
  promise.catch(()=>{if(mirrorChecks.get(origin)===record)mirrorChecks.delete(origin);});
  return promise;
}
async function validateRouteVersion({data,buf},ver,target,local){
  if(!ver)return;
  const path=target.pathname;
  if(path==='/data/catalog-core.json.gz'&&/^[a-f0-9]{10}$/.test(ver)){
    if(data?.coreVersion!==ver)throw syncRequestError('CATALOG_VERSION_MISMATCH',target.href,ver);
    return;
  }
  if((hashedData.test(path)||plainIntro.test(path))&&/^[a-f0-9]{10}$/.test(ver)){
    if(target.origin!==local.origin&&!globalThis.crypto?.subtle)throw syncRequestError('MIRROR_VERSION_UNVERIFIABLE',target.href,ver);
    await verifyGzipVersion({buf},ver,target.href);
    return;
  }
  const group=path.match(groupedData)?.[1];
  if(group&&target.origin!==local.origin){
    let boot;
    try{boot=await mirrorBoot(target.origin);}catch{throw syncRequestError('MIRROR_MANIFEST_UNAVAILABLE',target.href,ver);}
    const expected=group==='books'?boot.dataVer:boot.subVers[groupVersion[group]];
    if(expected!==ver)throw syncRequestError('MIRROR_VERSION_MISMATCH',target.href,ver);
  }
}
function clearRouteFailures(path){
  let changed=false;
  for(const [key,row] of recentSyncFailures)if(row.path===path){recentSyncFailures.delete(key);changed=true;}
  if(changed)window.dispatchEvent(new CustomEvent('touxian:sync-error'));
}
export async function fetchWithRetry(path,options={}){
  const local=new URL(path,location.href);
  const routes=routeCandidates(local,options.ver);
  // WebView can reach a mirror for the shell while the primary hangs on media.
  // Hedge only public, version-checked media; don't cancel a slow valid response
  // just because the backup returned an older release faster.
  const mobileCore=local.pathname==='/data/catalog-core.json.gz'&&isAndroidAppShell();
  const hedge=mobileCore||plainIntro.test(local.pathname)||/^\/data\/(?:catalog-covers\.json\.gz|(?:intro-pages|card-intros|debut-intros)\/)/.test(local.pathname);
  if(routes.length!==2||!options.ver||!hedge)
    return fetchRoutes(local,routes,options);
  const ctrl=new AbortController();
  let startBackup,timer;
  const delay=new Promise(resolve=>{startBackup=resolve;timer=setTimeout(resolve,plainIntro.test(local.pathname)?600:mobileCore?3200:1300);});
  const cancel=()=>{ctrl.abort();startBackup();};
  if(options.signal?.aborted)cancel();
  options.signal?.addEventListener('abort',cancel,{once:true});
  const load=target=>fetchRoutes(local,[target],{...options,signal:ctrl.signal});
  try{
    const first=load(routes[0]).catch(err=>{startBackup();throw err;});
    return await Promise.any([first,delay.then(()=>load(routes[1]))]);
  }catch(error){
    throw error.errors?.[1]||error.errors?.[0]||error;
  }finally{
    clearTimeout(timer);
    options.signal?.removeEventListener('abort',cancel);
    cancel();
  }
}
// The small WebView sidecar deliberately uses neither the fetch body stream
// nor an application-level gzip decoder. Keep progress and abort diagnostics.
function readPlainIntro(url,signal,onHeaders,onBytes){
  return new Promise((resolve,reject)=>{
    if(signal.aborted){reject(Error('CANCELLED'));return;}
    const req=new XMLHttpRequest();
    req.open('GET',url);
    req.responseType='arraybuffer';
    const cancel=()=>req.abort();
    req.onreadystatechange=()=>{if(req.readyState===2)onHeaders(req.status);};
    req.onprogress=e=>onBytes(e.loaded);
    req.onabort=req.onerror=()=>reject(Error('INTRO_XHR_FAILED'));
    req.onload=()=>resolve({status:req.status,ok:req.status===200,arrayBuffer:async()=>req.response||new ArrayBuffer(0)});
    req.onloadend=()=>signal.removeEventListener('abort',cancel);
    signal.addEventListener('abort',cancel,{once:true});
    req.send();
  });
}
async function fetchRoutes(local,routes,{gz=true,timeoutMs=15000,stallMs=0,maxTotalMs=90000,retries=2,ver='',noCache=false,signal,validate}){
  const effStallMs=stallMs>0?stallMs:Math.max(timeoutMs,15000);
  const effMaxTotalMs=Math.max(maxTotalMs||90000,timeoutMs+effStallMs);
  let lastError;
  const skipped=new Set();
  // Try each available route before waiting for the next retry round. A quick
  // network rejection on the primary must not block a healthy alternate.
  for(let attempt=0;attempt<=retries;attempt++){
    for(const target of routes){
      if(skipped.has(target.origin))continue;
      if(ver)target.searchParams.set('v',ver);
      if(signal?.aborted)throw Error('CANCELLED');
      const ctrl=new AbortController();
      const cancel=()=>ctrl.abort();
      signal?.addEventListener('abort',cancel,{once:true});
      const started=Date.now();
      let status=0, bytes=0, stage='headers', timedOut='';
      const stop=code=>{timedOut=code;ctrl.abort();};
      let headTimer=setTimeout(()=>stop('HEADER_TIMEOUT'),timeoutMs);
      let stallTimer=0;
      const totalTimer=setTimeout(()=>stop('TOTAL_TIMEOUT'),effMaxTotalMs);
      const armStall=()=>{
        clearTimeout(stallTimer);
        stallTimer=setTimeout(()=>stop('BODY_TIMEOUT'),effStallMs);
      };
      try{
        const r=plainIntro.test(target.pathname)
          ?await readPlainIntro(target.href,ctrl.signal,code=>{
            clearTimeout(headTimer);status=code;stage='body';armStall();
          },n=>{bytes=n;armStall();})
          :await fetch(target.href,{cache:attempt?'reload':noCache||!ver?'no-cache':'default',signal:ctrl.signal});
        clearTimeout(headTimer);headTimer=0;
        status=r.status;
        if(!r.ok)throw syncRequestError('HTTP_'+status,target.href,ver);
        stage='body';
        let buf;
        if(r.body&&typeof r.body.getReader==='function'){
          const reader=r.body.getReader();
          const chunks=[];
          armStall();
          while(true){
            const {done,value}=await reader.read();
            if(done)break;
            if(value&&value.byteLength){
              armStall();
              chunks.push(value);
              bytes+=value.byteLength;
            }
          }
          const merged=new Uint8Array(bytes);
          let offset=0;
          for(const c of chunks){merged.set(c,offset);offset+=c.byteLength;}
          buf=merged.buffer;
        }else{
          armStall();
          buf=await r.arrayBuffer();
          bytes=buf.byteLength;
        }
        clearTimeout(stallTimer);stallTimer=0;
        stage='decode';
        const data=await decodeBuf(buf,gz);
        stage='validate';
        await validateRouteVersion({data,buf},ver,target,local);
        if(validate)await validate({data,buf},ver,target.href);
        if(signal?.aborted)throw Error('CANCELLED');
        clearRouteFailures(target.pathname);
        return {data,buf};
      }catch(err){
        if(signal?.aborted)throw err;
        const code=timedOut||err.code||(stage==='decode'?'INVALID_DATA':stage==='validate'?'VALIDATION_ERROR':
          navigator.onLine===false?'OFFLINE':'NETWORK_ERROR');
        lastError=err.sync?err:syncRequestError(code,target.href,ver);
        lastError.status=status;
        Object.assign(lastError.sync,{stage,status,attempt:attempt+1,bytes,elapsedMs:Date.now()-started,
          reason:String(err?.message||'').slice(0,120)});
        reportSyncFailure(lastError);
      }finally{
        signal?.removeEventListener('abort',cancel);
        clearTimeout(headTimer);clearTimeout(stallTimer);clearTimeout(totalTimer);
      }
      if(navigator.onLine===false)throw lastError;
      if([403,404].includes(lastError.status)||
        (target.origin!==local.origin&&/VERSION_MISMATCH|VERSION_UNVERIFIABLE/.test(lastError.sync?.code||'')))skipped.add(target.origin);
    }
    if(skipped.size===routes.length)break;
    if(attempt<retries)await new Promise(res=>setTimeout(res,(attempt+1)*900));
  }
  throw lastError;
}
export async function readCachedData(path,{gz=true}={}){
  const cache=await openDataCache();
  if(!cache)return null;
  const key=cacheUrl(path);
  try{
    const res=await cache.match(key);
    if(!res)return null;
    const ver=res.headers.get('X-Touxian-Ver')||'';
    const buf=await res.arrayBuffer();
    const data=await decodeBuf(buf,gz);
    return {data,ver,buf};
  }catch{
    try{await cache.delete(key);}catch{}
    return null;
  }
}
export async function writeCachedData(path,buf,ver=''){
  const cache=await openDataCache();
  if(!cache)return;
  try{
    await cache.put(cacheUrl(path),new Response(buf,{headers:{'Content-Type':'application/octet-stream','X-Touxian-Ver':String(ver||''),'X-Touxian-At':String(Date.now())}}));
  }catch{}
}
export async function pruneHistoryCache(maxKeep=6){
  const cache=await openDataCache();
  if(!cache)return;
  try{
    const keys=await cache.keys();
    const hist=keys.filter(req=>/\/history\/\d{4}-\d{2}-\d{2}\.json\.gz$/i.test(new URL(req.url).pathname));
    if(hist.length<=maxKeep)return;
    const dated=await Promise.all(hist.map(async req=>{
      const r=await cache.match(req);
      return {req,at:Number(r?.headers?.get('X-Touxian-At')||0)};
    }));
    dated.sort((a,b)=>b.at-a.at);
    await Promise.all(dated.slice(maxKeep).map(x=>cache.delete(x.req)));
  }catch{}
}
export async function fetchCached(path,{gz=true,timeoutMs=15000,stallMs=0,maxTotalMs=90000,retries=2,ver='',forceNetwork=false,noCache=false,validate}={}){
  if(!forceNetwork&&ver){
    const hit=await readCachedData(path,{gz});
    if(hit&&hit.ver===ver){
      try{
        const local=new URL(path,location.href);
        await validateRouteVersion(hit,ver,local,local);
        if(validate)await validate(hit,ver,path);
        clearRouteFailures(local.pathname);
        return {data:hit.data,fromCache:true,ver};
      }catch(error){reportSyncFailure(error);}
    }
  }
  const {data,buf}=await fetchWithRetry(path,{gz,timeoutMs,stallMs,maxTotalMs,retries,ver,noCache:noCache||forceNetwork,validate});
  await writeCachedData(path,buf,ver);
  return {data,fromCache:false,ver};
}
export async function compressed(path,opts={}){
  return (await fetchWithRetry(path,{gz:true,...opts})).data;
}
export function ageDays(start,date){
  if(!start||!date)return null;
  const n=(Date.parse(date)-Date.parse(start))/86400000;
  return Number.isFinite(n)&&n>=0?n:null;
}
export function mobilePlatform(){
  if(/iPhone|iPad|iPod/i.test(navigator.userAgent)||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1))return 'ios';
  if(/Android/i.test(navigator.userAgent))return 'android';
  return '';
}
export function isWeChat(){
  return /\bMicroMessenger\//i.test(navigator.userAgent);
}
export function isAndroidAppShell(){
  if(typeof window!=='undefined'&&window.TouxianNativeShelf)return true;
  const ua=navigator.userAgent||'';
  const isAndroidWv=/Android/i.test(ua)&&/;\s*wv\)/i.test(ua);
  const isKnownHost=/MicroMessenger|QQ\/|MQQBrowser|Alipay|Weibo|DingTalk|baiduboxapp|NewsArticle|aweme|UCBrowser|Quark|EdgA|Firefox|SamsungBrowser|MiuiBrowser|HeyTapBrowser|VivoBrowser|HuaweiBrowser/i.test(ua);
  return isAndroidWv&&!isKnownHost;
}
export function isStandaloneApp(){
  if(isAndroidAppShell())return true;
  return Boolean(window.matchMedia?.('(display-mode: standalone)')?.matches||navigator.standalone===true);
}
export function appLink(id,platform){
  if(!/^\d+$/.test(id)||!['ios','android'].includes(platform))return '';
  // The novel reader route in Fanqie's share-v2 page uses camel-case bookId.
  return 'dragon1967://reading?'+new URLSearchParams({bookId:id});
}
const comparisons=new Map();
export async function compare(id,at,now){
  if(!at||!Number.isFinite(now))return '这次记录缺少可比较的在读值。';
  if(!comparisons.has(at))comparisons.set(at,compressed('./history/'+at+'.comparisons.gz').catch(e=>{comparisons.delete(at);throw e}));
  const previous=(await comparisons.get(at))[id]||[];
  const items=[1,7,30].flatMap((n,i)=>{
    const old=previous[i];if(!Number.isFinite(old))return [];
    const delta=now-old, sign=delta>0?'+':'';
    return [(n===1?'较昨日':'近 '+n+' 天')+'　'+sign+delta.toLocaleString('zh-CN')+' 人'+(old?'（'+sign+(100*delta/old).toFixed(1)+'%）':'')];
  });
  return items.length?items.join('　 ·　 '):'正在积累记录，暂无相隔 1、7 或 30 天的可比数据。';
}
