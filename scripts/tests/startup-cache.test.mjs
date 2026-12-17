import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import vm from 'node:vm';

const page = readFileSync(new URL('../../index.html',import.meta.url),'utf8');
const init = page.slice(page.indexOf('async function initBackgroundSync('),page.indexOf('let visibleReaderDay'));

test('a late local manifest restores auxiliary data after an offline launch without replacing the cached catalog', async () => {
  const local=Promise.withResolvers();
  const synced=[];
  const context={
    document:{documentElement:{classList:{add(){}}},querySelector:()=>null},
    el:()=>({textContent:'null'}), cachedSearch:Promise.resolve([]), restoreSearch(){},
    coreReady:true,isColdDetailStart:false, activeDataVer:'shell',
    activeSubVers:{core:'older',covers:'old'},cachedVers:{core:'local'},
    readCachedData:()=>local.promise, setTimeout,clearTimeout,
    applyStartupData(data){context.activeSubVers=data.subVers;},
    async syncDatasets(ver,options){
      synced.push([context.activeSubVers.covers,options.keepLocalCore]);
      if(synced.length===1)setTimeout(()=>local.resolve({
        data:{dataVer:'local',subVers:{core:'local',covers:'fresh'}}
      }),10);
    },
  };
  await vm.runInNewContext(init+'\ninitBackgroundSync(Promise.resolve(null))',context);
  assert.deepEqual(synced,[['old',true],['fresh',true]]);
});


test('an open app keeps yesterday until the morning trend is available and checks once per interval',async()=>{
  const code=page.slice(page.indexOf('let nextReaderCheck='),page.indexOf('function refreshReaderDay()'));
  const today='2026-12-17';
  let now=Date.parse(today+'T05:22:00+08:00');
  let ready=false;
  let calls=0;
  const context={
    Date:class extends Date {static now(){return now;}},
    dayString:()=>today,document:{hidden:false},navigator:{onLine:true},trendsReady:true,coreReady:true,
    activeTaskPromises:new Map(),trends:{latestDate:'2026-12-16'},cachedVers:{},source:{books:[]},
    fetchWithRetry:async url=>{
      calls++;
      return url.includes('status')?{data:{day:today}}:
        {data:{latestDate:today,subVers:{core:'a',trends:'b'},dataVer:'c'}};
    },
    loadTrends:async()=>ready?{latestDate:today,books:{'1':[100]}}:null,
    applyStartupData(){},writeCachedData(){},hydrateBooks(){},hydrateExtraBooks(){},refreshViewAfter(){},
    async syncDatasets(){},
  };
  const check=vm.runInNewContext(code+';checkMorningPublication',context);
  await check();
  assert.equal(calls,0);
  now+=60000;
  await check();
  await check();
  assert.equal(calls,2);
  assert.equal(context.trends.latestDate,'2026-12-16');
  ready=true;
  now+=300000;
  await check();
  assert.equal(context.trends.latestDate,today);
  assert.equal(context.cachedVers.trends,'b');
  now+=300000;
  await check();
  assert.equal(calls,4);
});
