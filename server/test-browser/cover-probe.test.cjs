const test=require('node:test'),assert=require('node:assert/strict'),http=require('node:http');
const {probeCovers}=require('./cover-probe.cjs');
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

