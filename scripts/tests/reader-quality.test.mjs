import test from 'node:test';
import assert from 'node:assert/strict';
import {qualitySummary, reviewIds} from '../reader-quality.mjs';
test('flatSpike',()=>{
 for(const [n,f,t,s] of [[39070,20899,55,true],[39100,5448,11,false],[100,30,30,true]]){
   const a={},b={};
   for(let k=0;k<n;k++){
     a[k]=[0,50000-k];
     b[k]=[0,50000-k+(k<t||k>=100&&k<100+f-t?0:1)];
   }
   assert.deepEqual(qualitySummary(a,b),{paired:n,flat:f,topPaired:100,topFlat:t,suspect:s});
   assert.equal(reviewIds(a,b).length,Math.min(n,300));
 }
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {cnDay,writeGzJson,readGzJson} from '../lib.mjs';

test('retryStable: suspect rows receive exactly one verified update, diagnostic never persists', t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'reader-check-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 fs.mkdirSync(path.join(dir,'data/days'),{recursive:true});
 const file=path.join(dir,'data/days',cnDay()+'.json.gz');
 const id='7617740782291651646';
 writeGzJson(file,{date:cnDay(),rows:{[id]:[1,4050000,837000]},quality:{phase:'suspect'},provisional:[id]});
 writeGzJson(path.join(dir,'catalog.gz'),{books:[{id,readers:4050000}]});
 const mock=path.join(dir,'mock.mjs');
 fs.writeFileSync(mock,`globalThis.fetch=async()=>Response.json({code:0,data:{bookId:'${id}',readCount:'3929003',wordNumber:'840659'}});`);
 const run=mode=>execFileSync(process.execPath,['--import',pathToFileURL(mock).href,fileURLToPath(new URL('../observe.mjs',import.meta.url)),'catalog.gz',mode,'--delay=0'],{cwd:dir,encoding:'utf8',env:{...process.env,GITHUB_ACTIONS:'false'}});
 run('--diagnostic-only');
 assert.equal(readGzJson(file).rows[id][1],4050000);
 run('--review-only');
 const result=readGzJson(file);
 assert.equal(result.rows[id][1],3929003);
 assert.equal(result.quality.changed,1);
 assert.equal(result.sourceById[id],'detail');
 assert.deepEqual(result.provisional,[]);
 assert.match(run('--review-only'),/no outstanding/);
});
