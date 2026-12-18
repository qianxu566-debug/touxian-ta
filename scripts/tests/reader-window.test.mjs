import test from 'node:test';
import assert from 'node:assert/strict';
import {readerWindow} from '../reader-quality.mjs';
test('earlyRun',()=>{
 const at=t=>Date.parse('2026-12-14T'+t+':00+08:00');
 const run=(t,s)=>readerWindow({scheduled:true,mode:'daily',nowMs:at(t),observedAtSec:at(s)/1000});
 assert.equal(run('00:14','00:12'),'defer');
 assert.equal(run('05:23','00:16'),'collect');
 assert.equal(run('10:23','05:26'),'keep');
 assert.equal(readerWindow({scheduled:true,mode:'deep',nowMs:at('03:53')}),'defer');
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {writeGzJson} from '../lib.mjs';
import {evaluateRunNeeded} from '../check-run-needed.mjs';
import {dailyQuality} from '../reader-quality.mjs';

test('10:23 keeps both missing coverage and the suspect review due', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'daily-guard-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const day='2026-12-14';
  const now=Date.parse(day+'T10:23:00+08:00');
  const at=Date.parse(day+'T05:25:00+08:00')/1000;
  const catalogPath=path.join(dir,'catalog.gz');
  const books=Array.from({length:100},(_,i)=>({id:String(i),readers:10000}));
  writeGzJson(catalogPath,{books});
  const rowIds=[...books.slice(0,70).map(b=>b.id),...books.slice(0,30).map(b=>'x'+b.id)];
  const rows=Object.fromEntries(rowIds.map(id=>[id,[at,10000]]));
  const quality={phase:'suspect'};
  const file=path.join(dir,day+'.json.gz');
  writeGzJson(file,{rows,quality});
  const options={catalogPath,daysDir:dir,historyDir:dir,now,minRankScopes:0,maxExpiringCovers:101};
  const both=evaluateRunNeeded(options);
  assert.equal(both.observed,70);
  assert.equal(both.missingCount,30);
  assert.equal(both.skip,false);
  assert.equal(both.reviewOnly,false);
  assert.equal(both.needsReview,true);
  for(const b of books) rows[b.id] ??= [at,10000];
  writeGzJson(file,{rows,quality});
  const review=evaluateRunNeeded(options);
  assert.equal(review.reviewOnly,true);
  assert.equal(review.skip,false);
});

test('detail and raw anomalies keep separate pair counts including pending candidates', () => {
  const current={rows:{a:[1,10000],b:[1,11000]},sourceById:{a:'detail',b:'rank'},provisional:['a']};
  const previous={rows:{a:[1,10000],b:[1,11000]},sourceById:{a:'detail',b:'detail'}};
  const {raw,detail}=dailyQuality(current,previous,['a','b']);
  assert.equal(raw.paired,2);
  assert.equal(detail.paired,1);
  assert.equal(detail.flat,1);
  assert.equal(dailyQuality(current,undefined,['a']).raw.paired,0);
});

test('normal daily data gets one delayed check even below the incident threshold', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'flat-guard-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const date='2026-12-18';
  const now=Date.parse(date+'T10:23:00+08:00');
  const catalogPath=path.join(dir,'catalog.gz');
  writeGzJson(catalogPath,{books:[{id:'1',readers:9999}]});
  const file=path.join(dir,date+'.json.gz');
  const snapshot={date,rows:{1:[now/1000-3600,9999]},quality:{phase:'complete',suspect:false}};
  writeGzJson(file,snapshot);
  const opts={catalogPath,daysDir:dir,historyDir:dir,now,minRankScopes:0};
  assert.equal(evaluateRunNeeded({...opts,now:now-1}).skip,true);
  assert.equal(evaluateRunNeeded(opts).flatOnly,true);
  assert.equal(evaluateRunNeeded(opts).skip,false);
  const repair=evaluateRunNeeded({...opts,minRankScopes:1});
  assert.equal(repair.flatDue,true);
  assert.equal(repair.flatOnly,false);
  writeGzJson(file,{...snapshot,flatReview:{day:date}});
  assert.equal(evaluateRunNeeded(opts).skip,true);
});
