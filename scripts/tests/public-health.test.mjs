import assert from 'node:assert/strict';
import test from 'node:test';
import {verifiedCoverProbe,summarizeDay} from '../health-audit.mjs';
import {publicHealth} from '../public-health.mjs';

test('public reports group scheduled events and omit raw source values', () => {
  const day = '2026-12-15';
  const secret = 'https://invalid.example/SECRET';
  const report = publicHealth({[day]:{
    status:'failed', raw:secret,
    reasons:['run-failed:' + day + '/daily/05:23', 'slot-missing:' + day + '/refresh/09:23',
      'slot-missing:' + day + '/refresh/13:23', 'phase-incomplete:midrange', 'phase-incomplete:' + secret],
    phases:{midrange:{okPages:50, duePages:133, oldestDays:secret}},
    movement:{entered:1, exited:2, net:-1},
    readerStudy:{slots:[secret], mixedBaseline:true, coverage:{matched:0}},
  }}, secret);
  const [result] = report.days;
  assert.equal(report.runId, '');
  assert.doesNotMatch(JSON.stringify(report), /SECRET|run-failed|slot-missing|phase-incomplete/);
  assert.match(result.issues.join(''), /05:23 全库日更执行失败/);
  assert.match(result.issues.join(''), /09:23、13:23 榜单和封面刷新缺少对应运行记录/);
  assert.deepEqual(result.midrange, {okPages:50, duePages:133, oldestDays:null});
  assert.equal(result.study.matched, null);
  assert.equal(result.movement.net, -1);
});

test('require daily evidence; split recent depth and in-window rotation from overdue or failed work',()=>{
  const day='2027-01-01';
  const key=day+'/debut/19:23';
  const runs=[{key,publish:'success'}];
  const phases=Object.fromEntries(['ranks','watermark','sdk','rotation','debutA','debutB','debutD']
    .map(k=>[k,{status:'complete'}]));
  phases.debutC={status:'partial',reason:'pause',visitedScopes:40,totalScopes:40,headScopes:40,remaining:37};
  phases.midrange={status:'partial',reason:'quota-backlog',oldestDays:7,unknownPages:0,duePages:30,okPages:360,attemptedPages:360};
  const metrics={delivery:'published',searchable:['1'],coverProbe:{status:'passed'}};
  const result=()=>summarizeDay({day,expected:[key],runs,phases,metrics});
  const report=()=>publicHealth({[day]:{...result(),phases}}).days[0];
  assert.equal(report().status,'complete');
  assert.equal(report().progress.length,2);
  assert.match(report().progress.join(''),/37 个分类/);
  for(const edit of [{headScopes:39},{headScopes:undefined},{reason:'rate-limited'},{totalScopes:39}]) {
    const prev=phases.debutC;
    phases.debutC={...prev,...edit};
    assert.equal(result().status,'partial');
    phases.debutC=prev;
  }
  metrics.delivery='collected-only';
  assert.equal(result().status,'partial');
  metrics.delivery='published';
  phases.midrange.oldestDays=10;
  assert.match(report().issues.join(''),/超期 3 天/);
  phases.debutA={status:'partial',reason:'rank-incomplete',remaining:1};
  assert.match(report().issues.join(''),/1 个分类未扫完/);
  runs[0].publish='failure';
  assert.equal(report().status,'failed');
});

test('only the newest fourteen dates appear, with zero distinct from unknown', () => {
  const rows = Object.fromEntries(Array.from({length:16}, (_, i) =>
    ['2026-12-' + String(i + 1).padStart(2,'0'), {status:'complete',exitAudit:{verified:0}}]));
  rows['2026-12-32'] = {};
  rows['2027-02-30'] = {};
  const report = publicHealth(rows, '1234');
  assert.equal(report.days.length, 14);
  assert.equal(report.days[0].day, '2026-12-16');
  assert.equal(report.days.at(-1).day, '2026-12-03');
  assert.deepEqual(report.days[0].exits, {verified:0, restored:null});
  assert.deepEqual(report.days[0].study, {slots:null, matched:null});
  assert.throws(() => publicHealth({}));
});

test('cover audit preserves only internally consistent aggregate recovery evidence', () => {
  const failure = {tls:2,network:0,http:0,timeout:0,decode:0,unknown:0,missing:0};
  const batch = {tested:150,firstPass:148,decoded:149,alternateRecovered:1,retryRecovered:0,firstErrors:failure};
  const raw = {day:'2026-12-16',measuredAt:'2026-12-16T02:00:00Z',backupVerified:true,
    status:'passed',publication:{runId:1,runAttempt:1,publishedAt:'2026-12-16T01:00:00Z'},
    cohorts:[batch,{...batch,decoded:150,retryRecovered:1}]};
  const verified = verifiedCoverProbe(raw);
  assert.equal(verified.status,'passed');
  assert.equal(verified.decoded,299);
  assert.equal(verified.alternateRecovered,2);
  assert.equal(verified.retryRecovered,1);
  assert.equal(verified.firstErrors.tls,4);
  assert.equal(verifiedCoverProbe({...raw,cohorts:[batch,{...batch,retryRecovered:1}]}),null);
  const failed = verifiedCoverProbe({...raw,cohorts:[{...batch,decoded:148,alternateRecovered:0},raw.cohorts[1]]});
  assert.equal(failed.decoded,298);
  assert.equal(failed.status,'failed');
});
