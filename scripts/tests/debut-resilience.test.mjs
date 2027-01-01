import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {readGzJson,writeGzJson} from '../lib.mjs';
import {bookUnavailable,createListRateController,recentCutoff} from '../debut-radar.mjs';
import {evaluateDebutRunNeeded} from '../check-debut-needed.mjs';
import {makeDebutPause} from '../debut-recovery.mjs';

const day = '2026-12-19';
const prior = '2026-12-18';
const complete = {status:'complete'};
const script = fileURLToPath(new URL('../debut-radar.mjs',import.meta.url));

function fixture(t, pool, {maxSlices=1}={}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'debut-recover-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file = path.join(dir,'pool.json.gz');
  const mock = path.join(dir,'mock.mjs');
  writeGzJson(file,{lastRunDay:prior,baseDate:prior,...pool});
  const run = (slot,source) => {
    const time = Date.parse(day+'T'+slot+':00+08:00');
    fs.writeFileSync(mock,'Date.now=()=>'+time+';\n'+ source);
    execFileSync(process.execPath,['--import',pathToFileURL(mock).href,script,file,
      '--max-slices='+maxSlices,'--delay=80','--observe-delay=40','--observe-concurrency=1','--date-limit=0'],{
      cwd:dir,encoding:'utf8',timeout:12000,env:{...process.env,
        TX_PLAN_STATUS:'scheduled',TX_PLAN_DAY:day,TX_PLAN_SLOT:slot,TX_PLAN_KEY:day+(slot==='22:23'?'/debut-recovery/':'/debut/')+slot},
    });
    return readGzJson(file);
  };
  return {run,file};
}

test('recent scopes get overlap only with proven early completion', () => {
  const early={startedSec:10000,cursor:{a:{done:true},b:{nextPage:2}}};
  assert.equal(recentCutoff(early,'a',1000),6400);
  assert.equal(recentCutoff(early,'b',1000),1000);
  assert.equal(recentCutoff(undefined,'a',1000),1000);
  assert.equal(recentCutoff(early,'c',1000),1000);
});

test('single recent worker preserves spacing, increased delays and rate-limit stops',async()=>{
  let ms=0;
  const c=createListRateController({nowFn:()=>ms,sleepFn:async n=>{ms+=n}});
  await c.waitSlot(6000,true);
  c.onSuccess();
  ms+=400;
  await c.waitSlot(6000,true);
  assert.equal(ms,1100);
  await c.onError(Object.assign(new Error('429'),{rateLimited:true}),6000);
  assert.equal(await c.waitSlot(6000,true),false);
});

test('primary pre-scan cannot skip late updates or mutate prior evidence',t=>{
  const old={debutC:{cursor:{'1/1141/1':{nextPage:140,lastOkDay:prior}}}};
  const {run,file}=fixture(t,{books:{1:{state:'baseline',lastSeen:prior}},healthV1:{
    [prior]:old,[day]:{debutA:complete,debutB:complete}}});
  const reply=`
    globalThis.fetch=async raw=>{
      const u=new URL(raw);
      if(u.pathname.includes('category_list'))return Response.json({code:0,data:[]});
      if(u.searchParams.get('sort')!=='1'||u.searchParams.get('page_index')!=='0')
        throw Error('Expected a fresh head page');
      return Response.json({code:0,data:{book_list:[],has_more:false}});
    };`;
  const early=run('19:23',reply);
  assert.equal(early.healthV1[day].earlyC.status,'complete');
  assert.equal(early.healthV1[day].debutC,undefined);
  assert.equal(evaluateDebutRunNeeded({poolPath:file,now:Date.parse(day+'T23:23:00+08:00')}).skip,false);
  const late=run('23:23',reply);
  assert.equal(late.healthV1[day].debutC.status,'complete');
  assert.deepEqual(late.healthV1[prior],old);
});

test('confirmed unavailable books do not trip transport breaker or create readings', t=>{
  assert.equal(bookUnavailable({code:-1,message:'unknown'}),false);
  assert.equal(bookUnavailable({code:429,message:'查无此书'}),false);
  const ids=Array.from({length:20},(_,i)=>String(1000+i));
  const books=Object.fromEntries(ids.map((id,index)=>[id,{state:'debut',debutDate:prior,
    title:'Fixture',readers:2000-index,words:100001,hist:{[prior]:[2000-index,100001]}}]));
  const {run}=fixture(t,{books,healthV1:{[day]:{debutA:complete,debutB:complete,debutC:complete}}});
  const result=run('23:23',`
    globalThis.fetch=async raw=>{
      const id=new URL(raw).searchParams.get('bookId');
      if(id!=='1019')return Response.json({code:-1,message:'查无此书'});
      return Response.json({code:0,data:{bookId:id,readCount:1500,bookName:'Fixture',wordNumber:100001}});
    };`);
  assert.equal(result.healthV1[day].debutD.unavailable,19);
  assert.equal(result.healthV1[day].debutD.remaining,19);
  assert.equal(result.healthV1[day].debutD.status,'partial');
  assert.equal(result.books['1000'].hist[day],undefined);
  assert.equal(result.books['1019'].hist[day][0],1500);
});


test('a capped library scope can reach page 101 in the next pass',t=>{
  const key='1/1141/0';
  const cursor={[key]:{lastOkDay:day,nextPage:101}};
  const {run}=fixture(t,{books:{1:{state:'baseline',lastSeen:prior}},healthV1:{
    [day]:{debutA:complete,debutB:{status:'partial',remaining:1,cursor},debutC:complete}}});
  const late=run('23:23',`
    globalThis.fetch=async raw=>{
      const u=new URL(raw);
      if(u.pathname.includes('category_list'))return Response.json({code:0,data:[]});
      if(u.searchParams.get('page_index')!=='101')throw Error('lost cursor');
      return Response.json({code:0,data:{book_list:[],has_more:false}});
    };`);
  assert.equal(late.healthV1[day].debutB.cursor[key].done,true);
});

test('recent scan visits each category before deep pagination and honors HTTP 429',t=>{
  const {run}=fixture(t,{books:{1:{state:'baseline',lastSeen:prior}},healthV1:{
    [day]:{debutA:complete,debutB:complete}}},{maxSlices:4});
  const result=run('23:23',`
    let requests=0; const counts=new Map();
    globalThis.fetch=async raw=>{
      const u=new URL(raw);
      if(u.pathname.includes('category_list'))return Response.json({code:0,data:[]});
      if(!u.pathname.includes('book_list'))throw Error('unexpected request');
      const key=u.searchParams.get('gender')+'/'+u.searchParams.get('category_id');
      const pg=Number(u.searchParams.get('page_index'));
      if(requests>=8){
        if(counts.size!==4 || [...counts.values()].some(v=>v!==2))throw Error('one deep category starved another');
        requests++;
        return new Response('',{status:429});
      }
      requests++;
      counts.set(key,(counts.get(key)||0)+1);
      return Response.json({code:0,data:{book_list:[{book_id:String(100000+requests),book_name:'Fixture',
        creation_status:1,word_count:'1000',read_count:'1',last_chapter_time:Math.floor(Date.now()/1000)}],has_more:true}});
    };
  `);
  const phase=result.healthV1[day].debutC;
  assert.equal(phase.status,'partial');
  assert.equal(phase.reason,'rate-limited');
  assert.equal(phase.visitedScopes,4);
  assert.equal(phase.totalScopes,4);
  assert.equal(phase.okPages,8);
  assert.equal(phase.remaining,4);
  assert.deepEqual(Object.values(phase.cursor).map(p=>p.nextPage),[2,2,2,2]);
  assert.equal(result.stats.lastRun.stopped,'HTTP 429');
  assert.equal(result.debutPause.kind,'rate-limited');
  assert.equal(result.debutPause.notBefore-result.debutPause.failedAt,2*3600000);
});

test('two old pages separated by a round end a scope without a false extra scan',t=>{
  const {run}=fixture(t,{books:{1:{state:'baseline',lastSeen:prior}},healthV1:{
    [day]:{debutA:complete,debutB:complete}}},{maxSlices:2});
  const result=run('23:23',`
    let requests=0;
    globalThis.fetch=async raw=>{
      const u=new URL(raw);
      if(u.pathname.includes('category_list'))return Response.json({code:0,data:[]});
      if(!u.pathname.includes('book_list'))throw Error('unexpected request');
      const pg=Number(u.searchParams.get('page_index'));
      if(pg>2)throw Error('cutoff streak lost across batches');
      return Response.json({code:0,data:{book_list:[{book_id:String(100000+(++requests)),book_name:'Fixture',
        creation_status:1,word_count:'1000',read_count:'1',
        last_chapter_time:Math.floor(Date.now()/1000)-(pg?48*3600:0)}],has_more:true}});
    };
  `);
  const phase=result.healthV1[day].debutC;
  assert.equal(phase.status,'complete');
  assert.equal(phase.visitedScopes,2);
  assert.equal(phase.okPages,6);
  assert.deepEqual(Object.values(phase.cursor).map(p=>[p.nextPage,p.done]),[[3,true],[3,true]]);
});

test('conditional recovery resumes the primary C cursor once and keeps the late head scan independent',t=>{
  const pause=makeDebutPause({day,slot:'primary',source:'earlyC',reason:'empty-response',
    now:Date.parse(day+'T19:50:00+08:00')});
  const key='1/1141/1';
  const {run,file}=fixture(t,{books:{1:{state:'baseline',lastSeen:prior}},debutPause:pause,
    lastRunDay:day,healthV1:{[day]:{debutA:complete,debutB:complete,debutD:complete,
      earlyC:{status:'partial',startedSec:Math.floor(Date.parse(day+'T19:40:00+08:00')/1000),
        cursor:{[key]:{nextPage:2,lastOkDay:day}}}}}});
  const guard=(slot)=>evaluateDebutRunNeeded({poolPath:file,event:'schedule',plan:{status:'scheduled',day,slot},
    now:Date.parse(day+'T'+slot+':00+08:00')});
  assert.equal(guard('22:23').skip,false);
  const resumed=run('22:23',`
    globalThis.fetch=async raw=>{
      const u=new URL(raw);
      if(u.pathname.includes('category_list'))return Response.json({code:0,data:[]});
      if(u.searchParams.get('sort')!=='1'||u.searchParams.get('page_index')!=='2')throw Error('expected saved C cursor');
      return Response.json({code:0,data:{book_list:[],has_more:false}});
    };`);
  assert.equal(resumed.healthV1[day].earlyC.status,'complete');
  assert.equal(resumed.healthV1[day].debutC,undefined);
  assert.equal(resumed.healthV1[day].slots[day+'/debut-recovery/22:23'].attempts,1);
  assert.equal(guard('22:23').skip,true);
  assert.equal(guard('23:23').skip,false);
  const late=run('23:23',`
    globalThis.fetch=async raw=>{
      const u=new URL(raw);
      if(u.pathname.includes('category_list'))return Response.json({code:0,data:[]});
      if(u.searchParams.get('sort')!=='1'||u.searchParams.get('page_index')!=='0')throw Error('expected new late head');
      return Response.json({code:0,data:{book_list:[],has_more:false}});
    };`);
  assert.equal(late.healthV1[day].debutC.status,'complete');
});

test('rank and library restart at the head on a new business day', t => {
  const priorHealth = {
    debutA: {status:'partial', cursor:{'1/1141':{lastOkDay:prior,nextPage:3,version:'old'}}},
    debutB: {status:'partial', cursor:{'1/1141/0':{lastOkDay:prior,nextPage:43}}},
  };
  const {run} = fixture(t, {books:{1:{state:'baseline',lastSeen:prior}}, healthV1:{[prior]:priorHealth}});
  const result = run('19:23', `
    globalThis.fetch=async raw=>{
      const url=new URL(raw);
      const q=url.searchParams;
      if(url.pathname.includes('category_list'))return Response.json({code:0,data:[]});
      if(q.has('rank_version')&&(q.get('offset')!=='0'||q.get('rank_version')!==''))
        throw Error('rank resumed yesterday');
      if(q.has('page_index')&&q.get('page_index')!=='0')throw Error('library resumed yesterday');
      return Response.json({code:0,data:{book_list:[],has_more:false}});
    };`);
  assert.equal(result.healthV1[day].debutA.status, 'complete');
  assert.equal(result.healthV1[day].debutB.status, 'complete');
  assert.deepEqual(result.healthV1[prior], priorHealth);
});

test('one transient rank failure retries the same fourth page, without losing earlier coverage',t=>{
  const {run}=fixture(t,{books:{1:{state:'baseline',lastSeen:prior}},healthV1:{
    [day]:{debutB:complete,debutC:complete,debutA:{status:'partial',cursor:{
      '1/1141':{lastOkDay:day,nextPage:3,version:'snapshot'}
    }}}
  }});
  const result=run('23:23',`
    let n=0;
    globalThis.fetch=async raw=>{
      const u=new URL(raw);
      if(u.pathname.includes('category_list'))return Response.json({code:0,data:[]});
      if(u.searchParams.get('offset')!=='300'||u.searchParams.get('rank_version')!=='snapshot')throw Error('wrong rank cursor');
      if(!n++)return new Response('unavailable',{status:503});
      return Response.json({code:0,data:{book_list:[]}});
    };`);
  const a=result.healthV1[day].debutA;
  assert.equal(a.status,'complete');
  assert.equal(a.rankRequests,2);
  assert.equal(a.rankErrors,1);
});

test('an unknown library count leaves the current page pending', t => {
  const key = '1/1141/0';
  const {run} = fixture(t, {books:{1:{state:'baseline',lastSeen:prior}}, healthV1:{
    [day]:{debutA:complete, debutC:complete, debutB:{status:'partial', remaining:1,
      cursor:{[key]:{lastOkDay:day,nextPage:4}}}},
  }});
  const result = run('23:23', `
    globalThis.fetch=async raw=>{
      const url=new URL(raw);
      if(url.pathname.includes('category_list'))return Response.json({code:0,data:[]});
      const page=Number(url.searchParams.get('page_index'));
      return Response.json({code:0,data:{has_more:true,book_list:[
        {book_id:String(77800+page),book_name:'Fixture',word_count:'20000',
          read_count:page===4?'1234 unreadable':'未满1000人在读',creation_status:1}
      ]}});
    };`);
  const phase = result.healthV1[day].debutB;
  assert.equal(phase.status, 'partial');
  assert.equal(phase.cursor[key].nextPage, 4);
  assert.equal(phase.okPages, 0);
});
