import assert from 'node:assert/strict';
import test from 'node:test';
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
