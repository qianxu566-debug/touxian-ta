const {chromium}=require('playwright-core');
const {gunzipSync}=require('node:zlib');
const {performance}=require('node:perf_hooks');
const {setTimeout:delay}=require('node:timers/promises');

function classifyFailure({net,http,timedOut,decodeFailed}) {
  if (timedOut) return 'timeout';
  if (/^net::ERR_(SSL_|CERT_|TLS_|ALPN_|ECH_)/.test(net || '')) return 'tls';
  if (http >= 400) return 'http';
  if (net) return 'network';
  if (http >= 200 && http < 300 && decodeFailed) return 'decode';
  return 'unknown';
}

async function probeCovers({books,covers,backups,limit=150,concurrency=3,timeoutMs=12000,
  retryConcurrency=2,maxDurationMs=Infinity,selectRecovery,channel=process.env.BROWSER_CHANNEL||
    (process.platform==='win32'?'msedge':'chrome')}) {
  const sorted=[...books].sort((a,b)=>b.readers-a.readers);
  const chosen=new Set(sorted.slice(0,Math.min(limit,90)));
  const remaining=limit-chosen.size,tail=sorted.slice(chosen.size);
  for(let i=0;i<Math.min(remaining,tail.length);i++)chosen.add(tail[Math.floor((i+.5)*tail.length/Math.min(remaining,tail.length))]);
  const rows=[...chosen].map(({id})=>({id,host:covers[id]?new URL(covers[id]).hostname:'',recovered:false}));
  const choose=selectRecovery || (backups && (await import('../../assets/cover-recovery.js')).nextCover);
  const browser=await chromium.launch({channel,headless:true,timeout:20000,args:['--no-proxy-server']});
  try {
    const page=await browser.newPage();
    const pending=new Map();
    const attribution=new WeakMap();
    page.on('request', request => {
      if (request.resourceType() !== 'image') return;
      const from=request.redirectedFrom();
      const result=from ? attribution.get(from) : pending.get(request.url())?.result;
      if (result) attribution.set(request,result);
    });
    page.on('response', response => {
      const result=attribution.get(response.request());
      if (result) result.http=response.status();
    });
    page.on('requestfailed', request => {
      const result=attribution.get(request);
      if (result) result.net=request.failure()?.errorText;
    });
    const deadline=performance.now()+maxDurationMs;

    async function attempt(url, waitMs=0) {
      if (!url) return 'missing';
      const address=new URL(url);
      address.hash='';
      const requestUrl=address.href;
      if (performance.now()+waitMs >= deadline) return 'time-budget';
      if (waitMs) await delay(waitMs);
      // A shared URL can be requested by multiple sampled rows. Serialize these attempts
      // so each Playwright Request and any redirects have exactly one owner.
      while (pending.has(requestUrl)) await pending.get(requestUrl).done;
      const available=deadline-performance.now();
      if (available <= 0) return 'time-budget';
      const result={};
      let finish;
      const done=new Promise(resolve=>{finish=resolve});
      pending.set(requestUrl,{result,done});
      try {
        const outcome=await page.evaluate(({url,budget})=>new Promise(resolve=>{
          const pic=new Image();
          pic.referrerPolicy='no-referrer';
          const timer=setTimeout(()=>{finish('timeout');pic.removeAttribute('src')},budget);
          const finish=value=>{
            clearTimeout(timer);
            pic.onload=null;
            pic.onerror=null;
            resolve(value);
          };
          pic.onload=()=>pic.decode().then(()=>finish(pic.naturalWidth?'ok':'decode'),()=>finish('decode'));
          pic.onerror=()=>finish('error');
          pic.src=url;
        }),{url,budget:Math.min(timeoutMs,available)});
        if (outcome==='ok') return 'ok';
        if (available<timeoutMs && outcome==='timeout') return 'time-budget';
        return classifyFailure({...result,timedOut:outcome==='timeout',decodeFailed:outcome==='decode'||outcome==='error'});
      } finally {
        pending.delete(requestUrl);
        finish();
      }
    }

    async function run(items,n,work) {
      let index=0;
      await Promise.all(Array.from({length:n},async()=>{
        while (index<items.length) await work(items[index++]);
      }));
    }
    await run(rows,concurrency,async row=>{
      const start=performance.now();
      row.status=await attempt(covers[row.id]);
      row.ms=Math.round(performance.now()-start);
    });
    await run(rows.filter(row=>row.status!=='ok'&&row.status!=='time-budget'),retryConcurrency,async row=>{
      const primary=covers[row.id],alternate=backups?.[row.id];
      for (let index=1; index<=(choose ? 2 : 1); index++) {
        const next=choose ? choose({primary,alternate,attempt:index,online:true,visible:true}) : {url:primary,waitMs:0};
        if (!next) break;
        const status=await attempt(next.url,next.waitMs);
        if (status==='time-budget') {
          row.incomplete=true;
          break;
        }
        if (status==='ok') {
          row.recovered=true;
          row.recovery=next.url!==primary?'alternate':'retry';
          break;
        }
      }
    });
    return rows;
  } finally {await browser.close()}
}
module.exports={probeCovers,classifyFailure};
if(require.main===module)(async()=>{
  const arg=(key,defaultValue)=>process.argv.find(s=>s.startsWith('--'+key+'='))?.split('=')[1]||defaultValue;
  const site=arg('site','https://touxianta.top');
  const read=async name=>{
    const r=await fetch(new URL('/data/'+name+'.json.gz',site));
    if(!r.ok)throw Error(name+' '+r.status);
    const buf=Buffer.from(await r.arrayBuffer());
    return JSON.parse(buf[0]===31?gunzipSync(buf):buf);
  };
  const [core,covers,trends,backups]=await Promise.all([
    ...['catalog-core','catalog-covers','trends'].map(read),read('cover-backups').catch(()=>undefined),
  ]);
  const books=core.books.map(b=>({id:b.id,readers:trends.books[b.id]?.[0]??b.readers})).filter(b=>b.readers>=8000);
  const results=await probeCovers({books,covers,backups,limit:Number(arg('limit','150'))});
  const hosts={};
  for(const r of results){
    const h=hosts[r.host]??={checked:0,failed:0,recovered:0};
    h.checked++;if(r.status!=='ok')h.failed++;if(r.recovered)h.recovered++;
  }
  console.log(JSON.stringify({hosts,results}));
  if(results.filter(r=>r.status!=='ok').length>results.length*.03||Object.values(hosts).some(h=>h.failed>=3))console.warn('封面加载异常，请核对按域名统计');
})().catch(e=>{console.error('封面抽测未完成');process.exitCode=1});
