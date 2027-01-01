import test from 'node:test';
import assert from 'node:assert/strict';
import {recordPhase,pendingPhases,resumePage,claimSlot} from '../run-health.mjs';
import {supplementCatalog,scheduledLimits} from '../verify-candidates.mjs';
const day='2026-12-14', now=Date.parse(day+'T05:00:00Z');
test('partial stays pending after covers, skipped, or missing ledger',()=>{
  const l={};
  recordPhase(l,{day,phase:'deep',status:'partial',okPages:5});
  recordPhase(l,{day,phase:'deep',status:'skipped'});
  recordPhase(l,{day,phase:'covers',status:'complete'});
  assert.equal(l[day].deep.okPages,5);
  assert.deepEqual(pendingPhases(l,day,['deep','covers','sdk']),['deep','sdk']);
  assert.equal(resumePage({nextPage:80,lastOkDay:'2026-12-13'},day),79);
  assert.equal(resumePage({nextPage:80,lastOkDay:day},day),80);
  assert.equal(claimSlot(l,day,'resume',now),true);
  assert.equal(claimSlot(l,day,'resume',now+1),false);
  assert.equal(claimSlot(l,day,'resume',now+1800000),true);
  assert.equal(claimSlot(l,day,'resume',now+3600000),false);
});
test('scheduled midrange catches up while leaving rotation time, requests and pages',async()=>{
  const catalog={supplement:{date:day,elapsedMs:420000,requests:620,pages:120,sdkPages:120,checks:500,
    midrange:{'1/261/0':{deepest:434,pages:{}}},deepPages:0,todaySignatures:{},deepBySlice:{}}};
  const books=new Map();
  let calls=0;
  const result=await supplementCatalog(catalog,books,[],[{gender:1,cid:261}],{
    clock:()=>now+calls*850,phases:['midrange'],limits:{...scheduledLimits,delayMs:0},
    request:async()=>{
      const book_id=String(7000000000000000000n+BigInt(++calls));
      books.set(book_id,{});
      return {data:{code:0,data:{has_more:true,book_list:[{book_id,read_count:'9000'}]}}};
    }});
  assert.equal(result.summary.midrangePages,360);
  assert.equal(catalog.healthV1[day].midrange.duePages,72);
  assert.ok(result.summary.requests<=1150 && result.summary.elapsedMs<=840000);
  assert.equal(scheduledLimits.pageLimit-result.summary.pages,50);
});

test('five empty responses stop rotation but targeted rescan clears 178 pages on four days',async()=>{
  const catalog={supplement:{midrange:{'1/261/0':{deepest:180,pages:{}}}}};
  const books=new Map([['7535538904091331608',{}]]);
  const taxonomy=[261,262,263].map(cid=>({gender:1,cid}));
  let calls=0;
  await supplementCatalog(catalog,books,[],taxonomy,{clock:()=>now,phases:['rotation'],request:async()=>{calls++;throw Error('空响应')}});
  assert.equal(calls,5);
  assert.equal(catalog.healthV1[day].rotation.status,'partial');
  assert.equal(catalog.healthV1[day].rotation.okPages,0);
  for(let i=0;i<4;i++){
    const result=await supplementCatalog(catalog,books,[],taxonomy,{clock:()=>now+i*86400000,phases:['midrange'],limits:{midrangePageLimit:50},request:async()=>{
      const book_id=String(7000000000000000000n+BigInt(++calls));
      books.set(book_id,{});
      return {data:{code:0,data:{has_more:true,book_list:[{book_id,read_count:'9000'}]}}};
    }});
    assert.equal(result.summary.midrangePages,[50,50,50,28][i]);
    assert.equal(result.summary.deepPages,i===0?5:0);
    assert.equal(catalog.healthV1[result.summary.date].midrange.duePages,[128,78,28,0][i]);
  }
});

import {evaluateRunNeeded} from '../check-run-needed.mjs';
import {writeGzJson,readGzJson,cnDay} from '../lib.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

test('guard defers early run, dispatches suspect review and detects incomplete phases',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tx-guard-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const catalogPath=path.join(dir,'catalog.gz');
  const d=path.join(dir,day+'.json.gz');
  const at=time=>Date.parse(day+'T'+time+':00+08:00');
  const check=time=>evaluateRunNeeded({now:at(time),catalogPath,daysDir:dir,historyDir:dir,minRankScopes:0});
  writeGzJson(catalogPath,{books:[{id:'1',readers:9000}],healthV1:{[day]:{sdk:{status:'partial'}}}});
  assert.equal(check('00:14').reason,'too-early');
  writeGzJson(d,{rows:{1:[at('00:16')/1000,9000]}});
  assert.equal(check('05:23').reason,'early-snapshot');
  writeGzJson(d,{rows:{1:[at('05:30')/1000,9000]},quality:{phase:'suspect'}});
  const both = check('10:23');
  assert.equal(both.needsReview,true);
  assert.equal(both.reviewOnly,false);
  assert.equal(both.skip,false);
  assert.ok(check('09:23').phases.includes('sdk'));
});

test('weekly scan retries interrupted slice before declaring completion',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tx-health-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'catalog.gz');
  writeGzJson(file,{books:[{id:'7535538904091331608',readers:8800}]});
  const script=fileURLToPath(new URL('../discover.mjs',import.meta.url));
  const mock=`globalThis.fetch=async url=>url.includes('category_list')?Response.json({code:0,data:[{label:'主分类',category_id:'261',name:'a'}]}):process.env.FAIL_SCAN==='1'?new Response('',{status:429}):Response.json({code:0,data:{book_list:[],has_more:false}})`;
  const run=fail=>{
    execFileSync(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(mock),script,file,'--deep'],{cwd:dir,env:{...process.env,FAIL_SCAN:fail,TX_REVIEW_ONLY:''}});
    return readGzJson(file);
  };
  const first=run('1');
  assert.equal(first.lastDeepDay,undefined);
  assert.equal(first.healthV1[cnDay()].deep.status,'partial');
  const second=run('0');
  assert.equal(second.lastDeepDay,cnDay());
  assert.equal(second.healthV1[cnDay()].deep.cursor.completed,6);
});

test('historical reviews consume a shared 100-book daily ceiling',async()=>{
  const pending={};
  for(let i=0;i<105;i++)pending[String(7100000000000000000n+BigInt(i))]={source:'exit-audit',nextCheck:day,foundAt:day};
  const catalog={supplement:{pending}},books=new Map([['7535538904091331608',{}]]);
  let hits=0;
  for(let i=0;i<2;i++)await supplementCatalog(catalog,books,[],[],{clock:()=>now,phases:['sdk'],request:async()=>{hits++;return {data:{code:-1}}}});
  assert.equal(hits,100);
});
