import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {writeGzJson} from '../lib.mjs';
import {evaluateDebutRunNeeded,waitForDebutCooldown} from '../check-debut-needed.mjs';
import {makeDebutPause,recordDebutPause,retryAfterMs,debutRecoveryDecision,latestFinalStart} from '../debut-recovery.mjs';
import {debutSchedule} from '../debut-radar.mjs';
import {resolveRunSlot} from '../run-health.mjs';

const day='2026-12-25';
const at=slot=>Date.parse(day+'T'+slot+':00+08:00');
const pause=(extra={})=>makeDebutPause({day,slot:'primary',source:'earlyC',now:at('19:50'),reason:'empty-response',...extra});

test('healthy days and local page errors do not create extra work',()=>{
  assert.equal(pause({reason:'page-error'}),null);
  assert.equal(debutRecoveryDecision({},day,'22:23',at('22:23')).reason,'no-primary-global-break');
  const p={debutPause:pause(),healthV1:{[day]:Object.fromEntries(['earlyC','debutA','debutB','debutD'].map(k=>[k,{status:'complete'}]))}};
  assert.equal(debutRecoveryDecision(p,day,'22:23',at('22:23')).reason,'recovery-complete');
});

test('duration follows failed at and server Retry-After, including next day',()=>{
  const a=pause();
  assert.equal(a.notBefore-a.failedAt,3600000);
  assert.equal(pause({error:{rateLimited:true,status:429}}).notBefore-at('19:50'),7200000);
  const p={debutPause:pause({error:{rateLimited:true,status:429,retryAfter:'21600'}})};
  assert.equal(p.debutPause.notBefore-at('19:50'),21600000);
  assert.equal(debutRecoveryDecision(p,day,'22:23',at('22:23')).reason,'cooldown-active');
  assert.equal(debutRecoveryDecision(p,day,'23:23',at('23:23')).reason,'cooldown-active');
  assert.equal(debutRecoveryDecision(p,'2026-12-26','01:23',at('23:59')+3600000).reason,'cooldown-active');
  assert.equal(retryAfterMs(new Date(at('22:23')).toUTCString(),at('19:50')),at('22:23')-at('19:50'));
});

test('authorization errors do not cause another request the same day',()=>{
  const p={debutPause:pause({error:{rateLimited:true,status:403}})};
  assert.equal(p.debutPause.kind,'authorization');
  assert.equal(debutRecoveryDecision(p,day,'22:23',at('22:23')).skip,true);
  assert.equal(debutRecoveryDecision(p,day,'23:23',at('23:23')).skip,true);
});

test('the recovery attempt is at most once, with a hard window and bounded schedule',()=>{
  const p={debutPause:pause(),healthV1:{[day]:{earlyC:{status:'partial'}}}};
  assert.equal(debutRecoveryDecision(p,day,'22:23',at('22:23')).skip,false);
  assert.equal(debutRecoveryDecision(p,day,'22:23',at('22:49')).reason,'recovery-window-closed');
  p.healthV1[day].slots={[day+'/debut-recovery/22:23']:{attempts:1}};
  assert.equal(debutRecoveryDecision(p,day,'22:23',at('22:24')).reason,'recovery-already-attempted');
  const key=day+'/debut-recovery/22:23';
  const plan=resolveRunSlot({workflow:'debut-radar.yml',event:'workflow_dispatch',
    scheduledTime:new Date(at('22:23')).toISOString(),taskKey:key,now:at('22:24')});
  assert.equal(plan.key,key);
  assert.equal(plan.status,'scheduled');
  const schedule=debutSchedule({day,startTime:at('22:24'),planStatus:plan.status,planDay:day,planSlot:plan.slot,automatic:true});
  assert.equal(schedule.slot,'recovery');
  assert.equal(schedule.observationLimit,4);
  assert.equal(schedule.cutoff,at('22:53'));
});

test('a concurrent error cannot shorten a persisted embargo',()=>{
  const p={};
  const first=recordDebutPause(p,{day,slot:'primary',source:'C',now:at('19:50'),error:{rateLimited:true,status:429,retryAfter:'21600'}});
  const next=recordDebutPause(p,{day,slot:'primary',source:'D',now:at('20:00'),reason:'transport-streak'});
  assert.equal(next.notBefore,first.notBefore);
  assert.equal(p.debutPause.notBefore,first.notBefore);
});

test('final slot resumes after the recorded 23:28:42 cooldown without skipping unfinished C', async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'debut-final-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const poolPath=path.join(dir,'pool.json.gz');
  const day='2026-12-26';
  const now=Date.parse(day+'T23:24:13.127+08:00');
  const end=Date.parse(day+'T23:28:42.196+08:00');
  const pool={
    lastRunDay:day,
    stats:{lastRun:{newDebuts:679,observedRatio:.993}},
    debutPause:{day,slot:'recovery',source:'earlyC',kind:'empty-response',failedAt:end-3600000,notBefore:end},
    healthV1:{[day]:{debutA:{status:'complete'},debutB:{status:'complete'},debutD:{status:'complete'},earlyC:{status:'partial'}}},
  };
  writeGzJson(poolPath,pool);
  const plan={day,slot:'23:23',status:'scheduled'};
  const evaluate=now=>evaluateDebutRunNeeded({poolPath,now,plan});
  assert.equal(evaluate(end-1).skip,true);
  assert.equal(evaluate(end-1).resumeAt,end);
  let clock=now;
  const waits=[];
  const decision=await waitForDebutCooldown(evaluate,{now:()=>clock,sleep:async ms=>{waits.push(ms);clock+=ms;}});
  assert.deepEqual(waits,[end-now]);
  assert.equal(decision.skip,false);
  assert.deepEqual(decision.pending,['debutC']);
  const run=debutSchedule({day,startTime:clock,planStatus:plan.status,planDay:plan.day,planSlot:plan.slot,automatic:true});
  assert.equal(run.slot,'fallback');
  assert.equal(run.observationLimit,8);
  assert.equal(run.cutoff,Date.parse(day+'T23:58:00+08:00'));
  assert.equal(latestFinalStart(day),Date.parse(day+'T23:41:00+08:00'));

  pool.debutPause.notBefore=latestFinalStart(day)+1;
  writeGzJson(poolPath,pool);
  assert.equal(evaluate(now).reason,'cooldown-beyond-final-window');
  assert.equal(evaluate(now).resumeAt,undefined);
  assert.equal(evaluate(pool.debutPause.notBefore+1).reason,'final-window-closed');
  assert.equal(evaluate(Date.parse(day+'T23:59:59+08:00')+1000).reason,'past-business-day');
  pool.healthV1[day].debutC={status:'complete'};
  writeGzJson(poolPath,pool);
  assert.equal(evaluate(now).reason,'debut-complete');
  assert.equal(evaluate(now).resumeAt,undefined);
});
