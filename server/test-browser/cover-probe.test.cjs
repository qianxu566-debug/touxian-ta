const test=require('node:test'),assert=require('node:assert/strict'),http=require('node:http');
const {probeCovers}=require('./cover-probe.cjs');
const {measure}=require('./live-cover-probe.cjs');
const {createHash}=require('node:crypto');
const {gzipSync}=require('node:zlib');

function publicationFixture() {
 const catalog=Array.from({length:300},(_,i)=>({id:String(i+1),readers:10000+i}));
 const files={
   'catalog-core.json.gz':gzipSync(JSON.stringify({books:catalog})),
   'catalog-covers.json.gz':gzipSync(JSON.stringify(Object.fromEntries(catalog.map(book=>
     [book.id,'https://example.test/'+book.id+'?signature=secret'])))),
   'trends.json.gz':gzipSync(JSON.stringify({books:{}})),
 };
 const release={runId:'123',runAttempt:2,sha256:Object.fromEntries(Object.entries(files).map(([name,bytes])=>
   [name,createHash('sha256').update(bytes).digest('hex')]))};
 const now=Date.parse('2026-12-16T17:00:00Z');
 return {release,files,now};
}

test('cover evidence requires both independent cohorts to meet their target',async()=>{
 const {release,files,now}=publicationFixture();
 const ids=new Set();
 const options={now:()=>now,repository:'owner/repo',token:'fixture',
   async fetcher(url) {
     if(url.includes('api.github.com')){
       assert.ok(url.includes('/runs/123/attempts/2/jobs'));
       return Response.json({jobs:[{name:'publish',conclusion:'success',completed_at:'2026-12-16T16:59:00Z'}]});
     }
     if(url.includes('publication.json'))return Response.json(release);
     return new Response(files[new URL(url).pathname.split('/').at(-1)]);
   },
   async probe({books,limit}) {
     return books.slice(0,limit).map((book,i)=>{
       assert.ok(!ids.has(book.id));ids.add(book.id);
       const failing=Number(book.id)%2===0&&i<2;
       return {host:'example.test',status:failing?'decode_error':'ok'};
     });
   },
 };
 const result=await measure(options);
 assert.equal(result.day,'2026-12-17');
 assert.equal(result.status,'failed');
 assert.deepEqual(result.cohorts.map(x=>[x.tested,x.decoded]),[[150,148],[150,150]]);
 assert.equal(result.tested,300);
 assert.ok(!JSON.stringify(result).includes('secret'));
});

test('cover evidence is unverified if the publication changes during sampling',async()=>{
 const {release,files,now}=publicationFixture();
 const result=await measure({now:()=>now,repository:'owner/repo',token:'fixture',
   async fetcher(url) {
     if(url.includes('api.github.com')){
       return Response.json({jobs:[{name:'publish',conclusion:'success',completed_at:'2026-12-16T16:59:00Z'}]});
     }
     if(url.includes('publication.json')){
       return Response.json(url.endsWith('-before')?release:{...release,runAttempt:3});
     }
     return new Response(files[new URL(url).pathname.split('/').at(-1)]);
   },
   async probe({books}) {
     return books.map(()=>({host:'example.test',status:'ok'}));
   },
 });
 assert.deepEqual(result,{day:'2026-12-17',measuredAt:new Date(now).toISOString(),
   status:'unverified',reason:'publication-changed'});
});

test('a mismatched snapshot is rejected before the browser probes images',async()=>{
 const {release,files,now}=publicationFixture();
 let probes=0;
 const result=await measure({now:()=>now,repository:'owner/repo',token:'fixture',
   async fetcher(url) {
     if(url.includes('api.github.com')){
       return Response.json({jobs:[{name:'publish',conclusion:'success',completed_at:'2026-12-16T16:59:00Z'}]});
     }
     if(url.includes('publication.json'))return Response.json(release);
     const file=new URL(url).pathname.split('/').at(-1);
     return new Response(file==='catalog-covers.json.gz'?gzipSync('{}'):files[file]);
   },
   async probe() {probes++;},
 });
 assert.equal(probes,0);
 assert.equal(result.status,'unverified');
 assert.equal(result.reason,'snapshot-mismatch');
});

test('invalid image, timeout and successful second decode',async()=>{
 const seen=new Set();
 const server=http.createServer((req,res)=>{
   res.setHeader('Cache-Control','no-store');
   if(req.url==='/0')return;
   if(!seen.has(req.url)&&Number(req.url.slice(1))<8){seen.add(req.url);return res.end('not a picture')}
   res.setHeader('Content-Type','image/svg+xml');
   res.end('<svg width="4" height="4" xmlns="http://www.w3.org/2000/svg"></svg>');
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 try{
   const books=Array.from({length:150},(_,id)=>({id:String(id),readers:999-id}));
   const covers=Object.fromEntries(books.map(({id})=>[id,'http://127.0.0.1:'+server.address().port+'/'+id]));
   const rows=await probeCovers({books,covers,timeoutMs:1500});
   assert.equal(rows.length,150);assert.equal(rows.filter(r=>r.status==='decode_error').length,7);
   assert.equal(rows[0].status,'timeout');assert.equal(rows.filter(r=>r.recovered).length,7);
 }finally{server.closeAllConnections();server.close()}
});
