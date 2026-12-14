
import test from 'node:test';
import assert from 'node:assert/strict';
import {selectDebutPhases, resumePage} from '../debut-radar.mjs';
import {resolveDispatchTarget} from '../../cloudflare/cron-dispatcher/src/index.mjs';
test('partial C survives covers and high counts',()=>{
 const pool={healthV1:{day:{debutA:{status:'complete'},debutB:{status:'complete'},debutC:{status:'partial'}}}};
 assert.deepEqual(selectDebutPhases(pool,'day','fallback'),['debutC','debutD']);
 assert.deepEqual(selectDebutPhases(pool,'day','covers'),[]);
 assert.equal(resumePage({nextPage:455,lastOkDay:'yesterday'},'day'),454);
 assert.equal(resumePage({nextPage:455,lastOkDay:'day'},'day'),455);
});
test('wrong weekday cannot start deep',()=>{
 assert.equal(resolveDispatchTarget('53 19 * * 6',Date.parse('2026-12-11T19:53Z')),null);
});
