import {test} from 'node:test';
import assert from 'node:assert/strict';
import {dailyDelivery,readerSample,trend} from '../health-signals.mjs';

test('trend uses seven complete dates and measures percentage points', () => {
  const rows=[50,50,50,50,47,43,39].map((comparable,i)=>({day:'2026-12-'+(10+i),books:100,comparable}));
  assert.equal(trend(rows,'2026-12-16'),'falling');
  assert.equal(trend(rows.slice(1),'2026-12-16'),'unknown');
  assert.equal(trend(rows,'2026-12-15'),'unknown');
  assert.equal(trend(rows.map(r=>({...r,books:0})),'2026-12-16'),'unknown');
  assert.equal(trend(rows.map(r=>({...r,comparable:50})),'2026-12-16'),'steady');
});

test('delivery distinguishes saved data from confirmed same-day publication', () => {
  const day='2026-12-16';
  const saved={key:day+'/daily/05:23',dailySaved:true,publish:'failure',completedAt:'05:55'};
  const sample={day,books:100,comparable:50};
  assert.equal(dailyDelivery([] ,day),'unconfirmed');
  assert.equal(dailyDelivery([saved],day),'collected-only');
  assert.equal(dailyDelivery([saved,{publish:'success',readerSample:sample,completedAt:'09:23'}],day),'recovered');
  assert.equal(dailyDelivery([{publish:'success',readerSample:sample,completedAt:'09:23'}],day),'published');
  assert.equal(readerSample(day,{...sample,comparable:101}),null);
});

test('status page calculates Beijing deadlines from its current clock',async () => {
  const {readFile}=await import('node:fs/promises');
  const {runInNewContext}=await import('node:vm');
  const html=await readFile(new URL('../../status/index.html',import.meta.url),'utf8');
  const beginning=html.indexOf('const beijing =');
  const ending=html.indexOf('let readerData;',beginning);
  assert.ok(beginning >= 0 && ending > beginning);
  const noticeAt=runInNewContext(html.slice(beginning,ending)+';noticeAt');
  const check=t=>noticeAt(Date.parse('2026-12-16T'+t+':00+08:00'),'2026-12-14','2026-12-15');
  assert.deepEqual([...check('08:59')],[]);
  assert.deepEqual([...check('09:00')],['巡检迟到']);
  assert.deepEqual([...check('11:30')],['巡检迟到','日更未确认']);
  const now=Date.parse('2026-12-16T09:05:00+08:00');
  assert.deepEqual([...noticeAt(now,'2026-12-15','2026-12-16','2026-12-16T04:58:00+08:00')],['巡检迟到']);
  assert.deepEqual([...noticeAt(now,'2026-12-15','2026-12-16','2026-12-16T08:55:00+08:00')],[]);

});
