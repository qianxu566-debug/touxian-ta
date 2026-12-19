import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';

const html=readFileSync(new URL('../../status/index.html',import.meta.url),'utf8');
const reviewAt=runInNewContext(html.slice(html.indexOf('const beijing ='),html.indexOf('let readerData;'))+';flatReviewAt',{count:String});
const day='2026-12-19';
const render=(time,values={})=>reviewAt(Date.parse(day+'T'+time+':00+08:00'),{day,...values});
const flatReview={day,eligible:1187,checked:1187,changed:1159,failed:0,remaining:0,reason:'complete'};
const eveningReview={day,eligible:28,checked:26,changed:24,failed:2,remaining:2,reason:'unverified'};
const fallbackReview={day,eligible:2,checked:2,changed:1,failed:0,remaining:0,reason:'complete'};

test('waits for the planned checks and reports overdue slots',()=>{
  assert.equal(render('11:29').warning,'');
  assert.match(render('11:30').warning,/上午/);
  assert.equal(render('18:29',{flatReview}).warning,'');
  assert.match(render('18:30',{flatReview}).warning,/晚间/);
  assert.match(render('22:30',{flatReview}).warning,/自动补查/);
  assert.equal(render('00:01',{day:'2026-12-18',flatReview}).warning,'');
});

test('late recovery clears the warning and distinguishes measured flats from unchecked books',()=>{
  const early=render('18:12',{flatReview,eveningReview,flatVisible:4,flatVerifiedVisible:2});
  assert.match(early.warning,/未完成/);
  assert.match(early.text,/仍持平 2 本，待核实 2 本/);
  const final=render('22:42',{flatReview,eveningReview,fallbackReview,flatVisible:3,flatVerifiedVisible:3});
  assert.equal(final.warning,'');
  assert.match(final.text,/仍持平 3 本，待核实 0 本/);
  assert.equal(render('22:42',{fallbackReview}).warning,'');
  assert.equal(render('22:42',{eveningReview:flatReview}).warning,'');
  assert.match(render('22:42',{fallbackReview:{...fallbackReview,changed:3}}).warning,/统计异常/);
});

import {captureRun, auditDays, publishedReview} from '../health-audit.mjs';
import {publicHealth} from '../public-health.mjs';

test('the independent audit distinguishes successfully published late recovery, gaps and rollover',()=>{
  const plan={day,key:day+'/refresh/21:23',status:'scheduled'};
  const base={day,books:2000,comparable:1930,flatVisible:3,flatVerifiedVisible:3,flatReview,eveningReview};
  const run=(data,completedAt,publish='success')=>({
    ...captureRun({plan,sample:{...base,...data}}),publish,completedAt});
  const audit=runs=>auditDays({reports:{[day]:runs},lastDay:day,limit:1})[day];
  const fixed=run({fallbackReview},'21:31');
  const incomplete=run({},'17:31');
  const midnight=run({eveningReview:null,publishedBuild:'2026-12-19T16:01:00.000Z'},'24:01');
  assert.equal(publishedReview(day,{...base,eveningReview:{...eveningReview,checked:29}}),null);
  assert.ok(audit([incomplete,{...fixed,publish:'failure'}]).reasons.includes('reader-review-partial'));
  assert.ok(audit([{...fixed,publish:'failure'}]).reasons.includes('reader-review-missing'));
  const result=audit([incomplete,fixed,midnight]);
  assert.equal(result.review.status,'complete');
  assert.equal(result.reasons.some(r=>r.startsWith('reader-review-')),false);
  assert.deepEqual(publicHealth({[day]:result}).days[0].review,{visible:3,verified:3,remaining:0,fallback:true});
  assert.equal(audit([run({fallbackReview,flatVerifiedVisible:2},'22:01')]).review.status,'partial');
});
