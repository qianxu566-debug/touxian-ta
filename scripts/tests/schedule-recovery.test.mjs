import test from 'node:test';
import assert from 'node:assert/strict';
import {claimSlot, finishSlot, pendingPhases, resolveRunSlot} from '../run-health.mjs';
import {queueHistoricalExits, recordExitAuditResult, summarizeExitAudit} from '../audit-exits.mjs';
import {collectActions, captureRun, catalogMovement, renderAuditSummary, summarizeDay, summarizeStudy} from '../health-audit.mjs';

test('the experiment summary keeps confirmed retries and flags mixed baselines and missing slots', () => {
  const day = '2026-12-15';
  const report = (slot, hash, reason, samples = []) => ({day, slot, baselineSha256:hash.repeat(64), reason, samples});
  const first = report('05:23','a','baseline-unconfirmed');
  const retry = report('05:23','b','budget',[{detail:8000}]);
  const next = report('13:23','c','budget',[{detail:9000}]);
  const audit = summarizeStudy(day,[first,retry,next]);
  assert.equal(audit.mixedBaseline,true);
  assert.equal(audit.slots[0].valid,1);
  assert.deepEqual(audit.missingSlots,['09:23','17:23']);
});

test('the audit summary exposes backlog, exit evidence and experiment slots', () => {
  const summary = renderAuditSummary({
    '2026-12-14': {status:'partial',reasons:[]},
    '2026-12-15': {
      status:'partial', reasons:['cover-probe-missing'],
      phases:{midrange:{status:'partial',okPages:0,attemptedPages:4,duePages:8,remaining:8,oldestDays:11,reason:'rate-limited'},
        watermark:{status:'partial',okPages:42,cursor:{completed:12,total:80}}},
      rejectedRuns:{'past-business-day':2},
      movement:{entered:3,exited:2,net:1,reasons:{below:0,unavailable:1,unknown:1}},
      readerStudy:{slots:[{slot:'09:23',valid:0,attempts:0,elapsedMs:15,reason:'budget'}]},
    },
  });
  assert.match(summary, /\|midrange\|partial\|0\|4\|8\|8\|11\|未知\|rate-limited\|/);
  assert.match(summary, /\|watermark\|partial\|42\|未知\|未知\|未知\|未知\|12 \/ 80\|/);
  assert.match(summary, /\|rotation\|未报告\|(?:未知\|){7}/);
  assert.match(summary, /past-business-day × 2/);
  assert.match(summary, /新增 3 本，退出 2 本/);
  assert.match(summary, /\|09:23\|0\|0\|15\|budget\|/);
  assert.match(summary, /\|2026-12-15\|partial\|1\|未测\|未知\|/);
});

const day = '2026-12-15';
const late = Date.parse(day + 'T14:05:00+08:00');
const slot = day + '/refresh/13:23';
const workflow = 'refresh-12h.yml';

test('Cloudflare seconds normalize to the planned minute without accepting wrong keys or future times', () => {
  const metadata = {workflow, event:'workflow_dispatch', scheduledTime:'2026-12-15T09:23:42.000Z',
    taskKey:day+'/refresh/17:23', now:Date.parse('2026-12-15T09:24:06Z')};
  const plan = resolveRunSlot(metadata);
  assert.equal(plan.status,'scheduled');
  assert.equal(plan.scheduledTime,'2026-12-15T09:23:00.000Z');
  assert.equal(resolveRunSlot({...metadata,taskKey:day+'/refresh/21:23'}).status,'invalid');
  assert.equal(resolveRunSlot({...metadata,scheduledTime:'2026-12-15T09:22:59.999Z'}).status,'invalid');
  assert.equal(resolveRunSlot({...metadata,now:Date.parse('2026-12-15T09:23:41Z')}).status,'invalid');
});

test('delayed native and dispatched refresh identify the same planned slot', () => {
  const native = resolveRunSlot({workflow, event:'schedule', cron:'23 1,5,9,13,17,21 * * *', createdAt:late, now:late});
  assert.equal(native.key, slot);
  assert.equal(native.slot, '13:23');
  const dispatch = resolveRunSlot({workflow, event:'workflow_dispatch', scheduledTime:native.scheduledTime, taskKey:slot, now:late});
  assert.deepEqual(dispatch, native);
  assert.equal(resolveRunSlot({workflow, event:'workflow_dispatch', scheduledTime:native.scheduledTime, taskKey:slot, now:late + 86400000}).reason, 'past-business-day');
  assert.equal(resolveRunSlot({workflow, event:'schedule', cron:'23 5 * * *', now:late}).reason, 'missing-run-created-at');
  assert.equal(resolveRunSlot({workflow, event:'workflow_dispatch', now:late}).status, 'manual');
});

test('successful work cannot be claimed again and retries wait 30 minutes', () => {
  const ledger = {};
  assert.equal(claimSlot(ledger, day, slot, late), true);
  assert.equal(finishSlot(ledger, day, slot, 'failed', late), true);
  assert.equal(claimSlot(ledger, day, slot, late + 29 * 60000), false);
  assert.equal(claimSlot(ledger, day, slot, late + 30 * 60000), true);
  assert.equal(finishSlot(ledger, day, slot, 'complete', late + 30 * 60000), true);
  assert.equal(claimSlot(ledger, day, slot, late + 60 * 60000), false);
  assert.equal(claimSlot(ledger, day, 'other', late + 86400000), false);
});

test('debut B remains pending when C succeeds', () => {
  assert.deepEqual(pendingPhases({[day]:{debutC:{status:'complete'},debutB:{status:'partial'}}},day,['debutB','debutC']), ['debutB']);
});

test('audit distinguishes missing day, failed publish, partial coverage and untested images', () => {
  const expected = [{key:slot}];
  assert.deepEqual(summarizeDay({day, expected}), {status:'missing', reasons:['no-runs']});
  const partial = summarizeDay({day, expected, runs:[{key:slot, conclusion:'success', publish:null}], metrics:{validCovers:150}});
  assert.equal(partial.status, 'partial');
  assert.ok(partial.reasons.includes('publish-unconfirmed:' + slot));
  assert.ok(partial.reasons.includes('cover-probe-missing'));
  assert.equal(summarizeDay({day, expected, runs:[{key:slot, conclusion:'failure', publish:'failure'}]}).status,'failed');
});

test('invalid and manual dispatches cannot satisfy a planned slot', () => {
  const rejected = captureRun({plan:{day,key:slot,status:'invalid',reason:'past-business-day'},
    catalog:{healthV1:{[day]:{midrange:{status:'complete'}}}}});
  assert.deepEqual(rejected,{day,key:slot,planStatus:'invalid',planReason:'past-business-day'});
  assert.equal(captureRun({plan:{day,status:'invalid',reason:'https://example.org/secret'}}).planReason,'other');
  const manual = captureRun({plan:{day,status:'manual'}});
  const status = summarizeDay({day,expected:[slot],runs:[{...rejected,publish:'success'},{...manual,publish:'success'}]});
  assert.ok(status.reasons.includes('plan-rejected:past-business-day'));
  assert.ok(status.reasons.includes('slot-missing:' + slot));
  assert.ok(!status.reasons.includes('unattributed-runs'));
  const retry = summarizeDay({day,expected:[slot],runs:[{...rejected,publish:'success'}, {key:slot,publish:'success'}]});
  assert.ok(!retry.reasons.includes('slot-missing:' + slot));
});

test('health capture exports only safe phase counters and progress', () => {
  const catalog = {healthV1:{[day]:{
    midrange:{status:'partial',attemptedPages:50,okPages:41,duePages:35,oldestDays:9,cursor:13,reason:'quota-backlog'},
    watermark:{status:'partial',okPages:42,cursor:{completed:61,total:80,private:'ignored'},reason:'https://example.org/secret'},
    deep:{status:'bad|table',okPages:-1,remaining:'unknown',cursor:{completed:100,total:80}},
  }}};
  const {phases} = captureRun({plan:{day,key:slot},catalog});
  assert.deepEqual(phases,{
    midrange:{status:'partial',attemptedPages:50,okPages:41,duePages:35,oldestDays:9,reason:'quota-backlog'},
    watermark:{status:'partial',okPages:42,cursor:{completed:61,total:80},reason:'other'},
    deep:{},
  });
});

test('exit audit separates queue, verification and actual restoration', () => {
  const catalog = {exitAudit:{offset:100}};
  queueHistoricalExits(catalog, new Map([['1',{}]]), day, Array.from({length:101}, (_,i)=>String(i+1)));
  assert.equal(summarizeExitAudit(catalog.exitAudit).queued, 100);
  assert.equal(summarizeExitAudit(catalog.exitAudit).verified, 0);
  assert.equal(recordExitAuditResult(catalog,'1',{day,status:'recovered',count:8500}),true);
  assert.equal(recordExitAuditResult(catalog,'2',{day,status:'recovered',count:9000,restored:true}),true);
  assert.equal(recordExitAuditResult(catalog,'3',{day,status:'below',count:9000}),false);
  recordExitAuditResult(catalog,'4',{day,status:'unavailable'});
  const summary = summarizeExitAudit(catalog.exitAudit);
  assert.equal(summary.verified,3);
  assert.equal(summary.restored,1);
  assert.equal(summary.pending,97);
  assert.equal(catalog.exitAudit.byId['101'],undefined);
});

test('catalog movement uses actual search IDs and tracks unknown exit reasons', () => {
  assert.deepEqual(catalogMovement(['1','2','3'], ['3','4'], {'2':'below'}), {
    entered:1, exited:2, net:-1, reasons:{below:1,unavailable:0,unknown:1},
  });
  const report = captureRun({
    plan:{day,key:slot},
    searchable:['1','1','2'],
    probe:{hosts:{'example.org':{failed:1}},results:[{host:'example.org',status:'failed'},{status:'ok'},{host:'example.org',status:'timeout',recovered:true}]},
  });
  assert.deepEqual(report.searchable,['1','2']);
  assert.deepEqual(report.coverProbe,{tested:3,firstPassDecoded:1,decoded:2,failedDomains:{'example.org':1}});
});

test('audit reads projected rows from paginated GitHub responses', () => {
  const updated_at=day+'T01:00:00Z';
  const run={id:17,event:'schedule',run_attempt:1,created_at:updated_at,updated_at,conclusion:'success'};
  const gh=(program,args,options)=>{
    assert.equal(program,'gh');
    assert.equal(args[0],'api');
    assert.ok(args.includes('--paginate'));
    assert.equal(args.includes('--slurp'),false);
    assert.ok(args.includes('--jq'));
    assert.ok(options.maxBuffer>1024*1024);
    if(args[1].includes('workflows/pages.yml')) return JSON.stringify(run)+'\n'+JSON.stringify({...run,id:18})+'\n';
    if(args[1].includes('/jobs?')) return '{"name":"build","conclusion":"success"}\n{"name":"publish","conclusion":"success"}\n';
    return '';
  };
  const {reports}=collectActions({repo:'owner/example',branch:'main',from:day,gh});
  assert.deepEqual(reports[day].map(run=>run.publish),['success','success']);
  assert.throws(()=>collectActions({repo:'owner/example',branch:'main',from:day,gh:()=>{
    throw Object.assign(Error('response-body'),{code:'ENOBUFS',stdout:'response-body'});
  }}),{message:'GitHub api failed (ENOBUFS)'});
});

test('a cross-day duplicate needs evidence for its own scheduled slot',()=>{
  const rejected={key:slot,planStatus:'invalid',planReason:'past-business-day'};
  const reasons=run=>summarizeDay({day,expected:[slot],runs:[rejected,run]}).reasons;
  const warning='plan-rejected:past-business-day';
  assert.ok(reasons({key:slot,publish:'failure'}).includes(warning));
  assert.ok(reasons({key:'other',publish:'success'}).includes(warning));
  assert.ok(!reasons({key:slot,publish:'success'}).includes(warning));
});
