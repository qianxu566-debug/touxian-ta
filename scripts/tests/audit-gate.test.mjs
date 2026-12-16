import {test} from 'node:test';
import assert from 'node:assert/strict';
import {auditGate} from '../audit-gate.mjs';
import {resolveDispatchTarget,withScheduleMetadata} from '../../cloudflare/cron-dispatcher/src/index.mjs';

test('both UTC audit slots dispatch with the correct Beijing business day', () => {
  for (const [utc, local] of [['00','08'], ['03','11']]) {
    const ms = Date.parse('2026-12-16T'+utc+':30:12Z');
    const target = resolveDispatchTarget('30 0,3 * * *', ms);
    assert.equal(target.workflow,'health-audit.yml');
    assert.equal(withScheduleMetadata(target,ms).inputs.task_key,'2026-12-16/audit/'+local+':30');
  }
});

test('valid reports deduplicate both automatic entries and missing evidence permits recovery', () => {
  const nowMs=Date.parse('2026-12-16T03:30:25Z');
  const report={generatedAt:'2026-12-16T00:46Z',days:[{day:'2026-12-15'}],
    probe:{measuredAt:'2026-12-16T00:44Z',status:'failed',tested:300,decoded:277}};
  const ext={key:'2026-12-16/audit/11:30',scheduledTime:'2026-12-16T03:30Z'};
  assert.equal(auditGate({nowMs,report,...ext}),'skip');
  assert.equal(auditGate({nowMs,report}),'skip');
  assert.equal(auditGate({nowMs,report,manual:true}),'run');
  assert.equal(auditGate({nowMs,...ext}),'run');
  assert.equal(auditGate({nowMs,report:{...report,probe:null},...ext}),'run');
  assert.equal(auditGate({nowMs,report,...ext,key:'2026-12-15/audit/08:30'}),'reject');
  assert.equal(auditGate({nowMs,report,...ext,scheduledTime:''}),'reject');
});
