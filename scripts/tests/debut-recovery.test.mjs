import test from 'node:test';
import assert from 'node:assert/strict';
import {makeDebutPause,recordDebutPause,retryAfterMs,debutRecoveryDecision} from '../debut-recovery.mjs';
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
