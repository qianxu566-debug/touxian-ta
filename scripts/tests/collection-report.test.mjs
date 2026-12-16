import test from 'node:test';
import assert from 'node:assert/strict';
import {classifyExits,queueHistoricalExits,reconcileExits} from '../audit-exits.mjs';
import {renderDailyReport} from '../collection-report.mjs';

test('one last piece of evidence per exit',()=>{
 const rows={a:[1,9000],b:[1,8000],c:[1,8500],d:[1,9900]};
 const result=classifyExits({a:{rows},b:{rows:{a:[2,7000],d:[2,8100]},unavailable:['b']}},'a','b');
 assert.deepEqual(Object.fromEntries(result),{a:'below',b:'unavailable',c:'unknown'});
});
test('unknown records are queued once per day, never auto-added',()=>{
 const cat={}, books=new Map(), ids=Array.from({length:200},(_,i)=>String(i));
 queueHistoricalExits(cat,books,'2026-12-15',ids);
 queueHistoricalExits(cat,books,'2026-12-15',ids);
 assert.equal(Object.keys(cat.supplement.pending).length,100);
 assert.equal(books.size,0);
});
test('missing day and stalled midrange are visible',()=>{
 const day='2026-12-14';
 const report=renderDailyReport({day,catalog:{
   healthV1:{[day]:{midrange:{status:'partial',okPages:0,attemptedPages:50,duePages:2,reason:'empty-streak'},
     watermark:{status:'partial',okPages:187,cursor:{completed:61,total:80}}}},
   supplement:{date:day,exitChecks:100,midrange:{one:{deepest:4,pages:{3:'2026-12-03'}}}},
 }});
 assert.match(report,/missing/);
 assert.match(report,/\|midrange\|partial\|0\|50\|2\|未知\|empty-streak\|/);
 assert.match(report,/\|watermark\|partial\|187\|未知\|未知\|61 \/ 80\|未知\|/);
 assert.match(report,/当前到期 2 页.*日期不明 1 页.*最长 11 天/);
 assert.match(report,/未取得逐书记录/);
 assert.match(report,/额度已用 100 \/ 100/);
});

test('reader report distinguishes raw pairs, verified pairs and searchable coverage', () => {
 const current={rows:{a:[1,9000],b:[1,10000]},sourceById:{a:'detail',b:'rank'}};
 const previous={rows:{a:[1,9000],b:[1,10000]},sourceById:{a:'detail',b:'detail'}};
 const report=renderDailyReport({day:'2026-12-14',current,previous,
   stats:{totalBooks:4,readerDeltaVisible:1}});
 assert.match(report,/\u539f\u59cb\u6301\u5e73 2\/2/);
 assert.match(report,/\u8be6\u60c5\u6301\u5e73 1\/1/);
 assert.match(report,/1\/4.*25\.00%/);
});

test('threshold recovery requires same-day evidence and matching publication',()=>{
  const day='2026-12-16';
  const row={evidenceDay:day,status:'recovered',count:8000};
  const audit={byId:{
    '1':row,
    '2':{...row,restored:true},
    '3':{...row,restored:true},
    '4':{...row,evidenceDay:'2026-12-15'},
    '5':{...row,count:7999},
  }};
  assert.deepEqual(reconcileExits(audit,['1','2'],day),{already:1,restored:1,missing:1});
  assert.deepEqual(reconcileExits(audit,[],day),{already:0,restored:0,missing:3});
  assert.equal(reconcileExits(audit,null,day),null);
  assert.equal(reconcileExits({},[],day),null);
});
