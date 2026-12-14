import test from 'node:test';
import assert from 'node:assert/strict';
import {qualitySummary, reviewIds} from '../reader-quality.mjs';
test('flatSpike',()=>{
 for(const [n,f,t,s] of [[39070,20899,55,true],[39100,5448,11,false],[100,30,30,true]]){
   const a={},b={};
   for(let k=0;k<n;k++){
     a[k]=[0,50000-k];
     b[k]=[0,50000-k+(k<t||k>=100&&k<100+f-t?0:1)];
   }
   assert.deepEqual(qualitySummary(a,b),{paired:n,flat:f,topPaired:100,topFlat:t,suspect:s});
   assert.equal(reviewIds(a,b).length,Math.min(n,300));
 }
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {cnDay,writeGzJson,readGzJson} from '../lib.mjs';

test('retryStable: suspect rows receive exactly one verified update, diagnostic never persists', t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'reader-check-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 fs.mkdirSync(path.join(dir,'data/days'),{recursive:true});
 const file=path.join(dir,'data/days',cnDay()+'.json.gz');
 const id='7617740782291651646';
 writeGzJson(file,{date:cnDay(),rows:{[id]:[1,4050000,837000]},quality:{phase:'suspect'},provisional:[id]});
 writeGzJson(path.join(dir,'catalog.gz'),{books:[{id,readers:4050000}]});
 const mock=path.join(dir,'mock.mjs');
 fs.writeFileSync(mock,`globalThis.fetch=async()=>Response.json({code:0,data:{bookId:'${id}',readCount:'3929003',wordNumber:'840659'}});`);
 const run=mode=>execFileSync(process.execPath,['--import',pathToFileURL(mock).href,fileURLToPath(new URL('../observe.mjs',import.meta.url)),'catalog.gz',mode,'--delay=0'],{cwd:dir,encoding:'utf8',env:{...process.env,GITHUB_ACTIONS:'false'}});
 run('--diagnostic-only');
 assert.equal(readGzJson(file).rows[id][1],4050000);
 run('--review-only');
 const result=readGzJson(file);
 assert.equal(result.rows[id][1],3929003);
 assert.equal(result.quality.changed,1);
 assert.equal(result.sourceById[id],'detail');
 assert.deepEqual(result.provisional,[]);
 assert.match(run('--review-only'),/no outstanding/);
});

test('scheduled: pre-05:23 catalog rows must be fetched again, even when already marked observed', t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'reader-window-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const today='2026-12-14', now=Date.parse(today+'T05:30:00+08:00');
 const books=Array.from({length:104},(_,n)=>({id:String(1000000000+n),readers:20000-n,
    observed:today+'T00:16:00+08:00',rankObservedDay:today,channelChecked:true,
    words:200000,lastUpdate:1750001000,status:'连载中',
    coverUrl:'https://p3-reading-sign.fqnovelpic.com/test.jpg?x-expires=1999999999',
    ...(n===100?{discoveredVia:'sdk-category',detailVerifiedDay:today}:{})}));
 // Catalog markers without a matching sample do not establish a detail observation.
 books[100].observed=today+'T05:24:00+08:00';
 // A later lower-precision count must not borrow the detail marker from a pre-window count.
 books[101].observed=today+'T05:24:55+08:00';
 books[101].detailVerifiedDay=today;
 books[101].readerSample={count:books[101].readers,at:books[101].observed,source:'library'};
 books[102].readerSample={count:books[102].readers,at:books[102].observed,source:'detail'};
 books[103].observed=today+'T05:24:00+08:00';
 books[103].readerSample={count:books[103].readers,at:books[103].observed,source:'detail'};
 writeGzJson(path.join(dir,'catalog.gz'),{books});
 const mock=path.join(dir,'mock.mjs');
 fs.writeFileSync(mock,`Date.now=()=>${now}; globalThis.fetch=async u=>Response.json({code:0,data:{bookId:new URL(u).searchParams.get('bookId'),readCount:'25000',wordNumber:'840659'}});`);
 execFileSync(process.execPath,['--import',pathToFileURL(mock).href,fileURLToPath(new URL('../observe.mjs',import.meta.url)),'catalog.gz','--scheduled','--max-minutes=1','--delay=0'],{cwd:dir,encoding:'utf8'});
 const result=readGzJson(path.join(dir,'data/days',today+'.json.gz'));
 for(const b of books.slice(100,103)) {
   assert.equal(result.rows[b.id][1],25000);
   assert.equal(result.sourceById[b.id],'detail');
 }
 assert.equal(result.rows[books[103].id][1],books[103].readers);
 assert.equal(result.sourceById[books[103].id],'detail');
});

test('combined repair fills missing rows and reviews only selected existing rows once', t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'reader-combined-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 fs.mkdirSync(path.join(dir,'data/days'),{recursive:true});
 const day='2026-12-15', previous='2026-12-14';
 const now=Date.parse(day+'T10:27:00+08:00');
 const rowAt=Date.parse(day+'T05:30:00+08:00')/1000;
 const file=path.join(dir,'data/days',day+'.json.gz');
 const ids=['7617740782291651646','7617740782291651647','7617740782291651648'];
 writeGzJson(path.join(dir,'catalog.gz'),{books:ids.map(id=>({id,readers:12000}))});
 writeGzJson(path.join(dir,'data/days',previous+'.json.gz'),{rows:{[ids[0]]:[rowAt-86400,12000]}});
 writeGzJson(file,{rows:{[ids[0]]:[rowAt,12000],[ids[2]]:[rowAt,12000]},
   sourceById:{[ids[0]]:'detail',[ids[2]]:'detail'},quality:{phase:'suspect'},provisional:[ids[0]]});
 const mock=
  "import fs from 'node:fs'; Date.now=()=>"+now+"; globalThis.fetch=async u=>{"+
  "const id=new URL(u).searchParams.get('bookId');fs.appendFileSync('requests',id+'\\n');"+
  "return Response.json({code:0,data:{bookId:id,readCount:'12001',wordNumber:'840659'}});};";
 const main=fileURLToPath(new URL('../observe.mjs',import.meta.url));
 execFileSync(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(mock),main,
  'catalog.gz','--scheduled','--concurrency=1','--max-minutes=1','--delay=0'],
 {cwd:dir,env:{...process.env,GITHUB_ACTIONS:'false',TX_NEEDS_REVIEW:'true'}});
 const requested=fs.readFileSync(path.join(dir,'requests'),'utf8').trim().split('\n');
 assert.equal(requested[0],ids[1]);
 assert.deepEqual([...requested].sort(),ids);
 const result=readGzJson(file);
 assert.equal(result.rows[ids[1]][1],12001);
 assert.equal(result.quality.checked,3);
 assert.equal(result.quality.attempts,1);
 assert.deepEqual(result.provisional,[]);
});
