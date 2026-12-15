const {chromium}=require('playwright-core');
const {gunzipSync}=require('node:zlib');
async function probeCovers({books,covers,limit=150,concurrency=3,timeoutMs=12000,
  retryConcurrency=2,maxDurationMs=Infinity,channel=process.env.BROWSER_CHANNEL||(process.platform==='win32'?'msedge':'chrome')}) {
  const sorted=[...books].sort((a,b)=>b.readers-a.readers);
  const chosen=new Set(sorted.slice(0,Math.min(limit,90)));
  const remaining=limit-chosen.size,tail=sorted.slice(chosen.size);
  for(let i=0;i<Math.min(remaining,tail.length);i++)chosen.add(tail[Math.floor((i+.5)*tail.length/Math.min(remaining,tail.length))]);
  const browser=await chromium.launch({channel,headless:true,timeout:20000,args:['--no-proxy-server']});
  try {
    const pg=await browser.newPage();
    return await pg.evaluate(async({jobs,timeoutMs,concurrency,retryConcurrency,maxDurationMs})=>{
      const deadline=performance.now()+maxDurationMs;
      async function run(items,n,recheck){
        async function work(){
          while(items.length){
            const row=items.shift(),pic=new Image(),start=performance.now();
            pic.referrerPolicy='no-referrer';
            const status=await new Promise(done=>{
              if(!row.url)return done('missing');
              const remaining=deadline-performance.now();
              if(remaining<=0)return done('time-budget');
              const timer=setTimeout(()=>{done('timeout');pic.removeAttribute('src');},Math.min(timeoutMs,remaining));
              const finish=result=>{clearTimeout(timer);done(result)};
              pic.onload=()=>pic.decode().then(()=>finish(pic.naturalWidth?'ok':'decode_error'),()=>finish('decode_error'));
              pic.onerror=()=>finish('decode_error');
              pic.src=row.url;
            });
            if(recheck)row.recovered=status==='ok';
            else {row.status=status;row.ms=Math.round(performance.now()-start);}
          }
        }
        await Promise.all(Array.from({length:n},work));
      }
      await run([...jobs],concurrency,false);
      await run(jobs.filter(j=>j.status!=='ok'),retryConcurrency,true);
      return jobs.map(({url,...rest})=>rest);
    },{jobs:[...chosen].map(({id})=>({id,url:covers[id],host:covers[id]?new URL(covers[id]).hostname:'',recovered:false})),
      timeoutMs,concurrency,retryConcurrency,maxDurationMs});
  } finally {await browser.close()}
}
module.exports={probeCovers};
if(require.main===module)(async()=>{
  const arg=(key,defaultValue)=>process.argv.find(s=>s.startsWith('--'+key+'='))?.split('=')[1]||defaultValue;
  const site=arg('site','https://touxianta.top');
  const read=async name=>{
    const r=await fetch(new URL('/data/'+name+'.json.gz',site));
    if(!r.ok)throw Error(name+' '+r.status);
    const buf=Buffer.from(await r.arrayBuffer());
    return JSON.parse(buf[0]===31?gunzipSync(buf):buf);
  };
  const [core,covers,trends]=await Promise.all(['catalog-core','catalog-covers','trends'].map(read));
  const books=core.books.map(b=>({id:b.id,readers:trends.books[b.id]?.[0]??b.readers})).filter(b=>b.readers>=8000);
  const results=await probeCovers({books,covers,limit:Number(arg('limit','150'))});
  const hosts={};
  for(const r of results){
    const h=hosts[r.host]??={checked:0,failed:0,recovered:0};
    h.checked++;if(r.status!=='ok')h.failed++;if(r.recovered)h.recovered++;
  }
  console.log(JSON.stringify({hosts,results}));
  if(results.filter(r=>r.status!=='ok').length>results.length*.03||Object.values(hosts).some(h=>h.failed>=3))console.warn('封面加载异常，请核对按域名统计');
})().catch(e=>{console.error(e.message);process.exitCode=1});
