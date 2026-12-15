import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {writeGzJson} from '../lib.mjs';
import {selectPanel,collectSlot,comparePanel,captureStudy,STUDY_SLOTS} from '../reader-study.mjs';

test('fixed panel is independent of input order', () => {
  const entries=Array.from({length:350},(_,i)=>[String(10000+i),[1,12000-i]]);
  const selected=selectPanel(Object.fromEntries(entries));
  assert.equal(selected.length,100);
  assert.equal(new Set(selected).size,100);
  assert.deepEqual(selected,selectPanel(Object.fromEntries(entries.reverse())));
});

test('missing slots stay missing and rank pairs require close observations', () => {
  const base={id:'1',day:'2026-12-15',detail:0,at:1000,rank:1,rankAt:1001};
  const rows=STUDY_SLOTS.map((slot,i)=>({...base,slot,at:1000+i*100,rankAt:1001+i*100}));
  rows[1].detail=1;
  rows[2].rankAt=1000000;
  assert.deepEqual(comparePanel(rows),{matched:1,changed:1,missing:0,rankPairs:3,rankDifferent:2});
  assert.deepEqual(comparePanel([...rows,{...rows[0],detail:999}]),comparePanel(rows));
  assert.equal(comparePanel(rows.slice(0,3)).missing,1);
  rows[1].at=rows[0].at;
  assert.equal(comparePanel(rows).missing,1);
});

test('delayed slot reports the response time and consumes only an explicit budget', async () => {
  const day='2026-12-15', slot='13:23';
  const at=Date.parse(day+'T14:05:00+08:00');
  const details={rows:{'1':[at/1000,17000]},sourceById:{'1':'detail'}};
  let calls=0;
  const options={day,slot,details,panel:['1','2','3'],now:()=>at,
    deadline:at+600000,request:async url=>{ calls++; return {data:{code:0,data:{
      bookId:new URL(url).searchParams.get('bookId'),readCount:'9000',
    }}}; }};
  const noClaim=await collectSlot({...options,budget:1});
  assert.equal(noClaim.reason,'slot-not-claimed');
  const passive=await collectSlot({...options,claimed:true});
  assert.equal(passive.samples[0].at,at);
  assert.equal(passive.samples[1].detail,null);
  assert.equal(calls,0);
  const active=await collectSlot({...options,claimed:true,budget:1});
  assert.equal(calls,1);
  assert.equal(active.attempts,1);
  assert.equal(active.samples[1].slot,slot);
  assert.equal(active.samples[1].at,at);
  assert.equal(active.samples[2].detail,null);
  assert.equal(details.rows['1'][1],17000);
});

test('preflight reuses the externally fetched exact-day snapshot without touching production files', async t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'reader-study-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const day='2026-12-15', baseDay='2026-12-14', slot='09:23';
  const at=Date.parse(day+'T10:05:00+08:00');
  const tracked=path.join(root,'data','days',day+'.json.gz');
  const fetched=path.join(root,'runner-temp','reader-study',day+'.json.gz');
  const baseline=path.join(path.dirname(tracked),baseDay+'.json.gz');
  const observation=(date,count)=>({date,rows:{'1':[at/1000,count]},sourceById:{'1':'detail'}});
  writeGzJson(baseline,observation(baseDay,10000));
  writeGzJson(tracked,observation(day,11000));
  writeGzJson(fetched,observation(day,12000));
  const original=fs.readFileSync(tracked);
  const sha=createHash('sha256').update(fs.readFileSync(baseline)).digest('hex');
  const env={
    STUDY_START_DAY:day, TX_PLAN_DAY:day, TX_PLAN_SLOT:slot, TX_STUDY_CLAIMED:'true',
    STUDY_BASELINE_SHA256:sha.toUpperCase(), TX_STUDY_DETAIL_FILE:fetched,
  };
  let calls=0;
  const request=async()=>{calls++; throw Error('Unexpected external request');};
  const capture=(changes, instant=at)=>captureStudy({root,env:{...env,...changes},now:()=>instant,request});
  const valid=await capture({});
  assert.equal(valid.baselineSha256,sha);
  assert.equal(valid.samples[0].detail,12000);
  assert.equal(valid.attempts,0);
  assert.equal((await capture({TX_STUDY_DETAIL_FILE:''})).samples[0].detail,11000);
  assert.equal(await capture({TX_STUDY_CLAIMED:'false'}),undefined);
  assert.equal(await capture({},at+86400000),undefined);
  assert.equal((await capture({},Date.parse(day+'T09:22:59+08:00'))).reason,'outside-slot');
  assert.equal((await capture({},Date.parse(day+'T13:23:00+08:00'))).reason,'outside-slot');
  assert.equal((await capture({STUDY_BASELINE_SHA256:'0'.repeat(64)})).reason,'baseline-unconfirmed');
  assert.equal((await capture({TX_STUDY_DETAIL_FILE:baseline})).reason,'detail-snapshot-invalid');
  writeGzJson(fetched,observation(baseDay,12000));
  const wrongDay=await capture({TX_STUDY_REQUEST_BUDGET:'100',TX_STUDY_BUSINESS_COMPLETE:'true'});
  assert.equal(wrongDay.reason,'detail-snapshot-invalid');
  assert.equal(wrongDay.samples[0].detail,null);
  fs.writeFileSync(fetched,'not gzip');
  assert.equal((await capture({})).reason,'detail-snapshot-invalid');
  fs.rmSync(fetched);
  const missing=await capture({TX_STUDY_REQUEST_BUDGET:'100',TX_STUDY_BUSINESS_COMPLETE:'true'});
  assert.equal(missing.reason,'detail-snapshot-missing');
  assert.equal(missing.samples[0].detail,null);
  assert.equal(calls,0);
  assert.deepEqual(fs.readFileSync(tracked),original);
});

test('outstanding business and time reserved for publication consume no requests', async () => {
  const day='2026-12-15', slot='05:23';
  const at=Date.parse(day+'T05:24:00+08:00');
  const options={day,slot,panel:['1'],claimed:true,budget:100,now:()=>at,
    request:async()=>assert.fail('Unexpected external request')};
  const busy=await collectSlot({...options,busy:true,deadline:at+600000});
  assert.equal(busy.reason,'business-incomplete');
  assert.equal(busy.attempts,0);
  const reserved=await collectSlot({...options,deadline:at+300000});
  assert.equal(reserved.reason,'time-budget');
  assert.equal(reserved.attempts,0);
});
