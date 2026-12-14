import test from 'node:test';
import assert from 'node:assert/strict';
import {readerWindow} from '../reader-quality.mjs';
test('earlyRun',()=>{
 const at=t=>Date.parse('2026-12-14T'+t+':00+08:00');
 const run=(t,s)=>readerWindow({scheduled:true,mode:'daily',nowMs:at(t),observedAtSec:at(s)/1000});
 assert.equal(run('00:14','00:12'),'defer');
 assert.equal(run('05:23','00:16'),'collect');
 assert.equal(run('10:23','05:26'),'keep');
 assert.equal(readerWindow({scheduled:true,mode:'deep',nowMs:at('03:53')}),'defer');
});
