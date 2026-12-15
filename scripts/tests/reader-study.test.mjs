import test from 'node:test';
import assert from 'node:assert/strict';
import {selectPanel,collectSlot,comparePanel,STUDY_SLOTS} from '../reader-study.mjs';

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
