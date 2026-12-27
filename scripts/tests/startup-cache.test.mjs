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


test('an open app retries the whole publication on reconnect and refuses a lagging boot',async()=>{
  const code=page.slice(page.indexOf('let nextPublicationCheck='),page.indexOf('function refreshReaderDay()'));
  const old={dataVer:'yesterday',debutPublication:{publishedAt:'2026-12-16T12:00:00Z'}};
  const fresh={dataVer:'today',subVers:{core:'new-core'},debutPublication:{publishedAt:'2026-12-17T01:00:00Z'}};
  let now=Date.parse('2026-12-17T01:01:00Z');
  let response=old;
  let statusRequests=0;
  const synced=[], rejected=[];
  const context={
    Date:class extends Date {static now(){return now;}},
    document:{hidden:false},navigator:{onLine:true},dataSyncStarted:true,coreReady:true,mode:'search',
    bootData:old, activeDataVer:'yesterday',cachedVers:{core:'old-core'},failedTasks:new Set(),
    acceptDebutPublication(){return false;},
    async fetchWithRetry(){statusRequests++;return {data:{publishedBuild:fresh.debutPublication.publishedAt,revision:'today'}};},
    async loadBoot(){return {data:response};},
    syncRequestError(code){return code;},
    reportSyncFailure(error){rejected.push(error);},
    applyStartupData(data){context.bootData=data;context.activeDataVer=data.dataVer;return true;},
    writeCachedData(){},
    verFor(){return context.bootData===fresh?'new-core':'old-core';},
    async syncDatasets(ver){synced.push(ver);},
  };
  const check=vm.runInNewContext(code+';checkReaderPublication',context);
  await check();
  await check();
  assert.equal(statusRequests,1);
  assert.deepEqual(rejected,['STALE_BOOT']);
  assert.equal(context.bootData,old);
  response=fresh;
  await check({immediate:true});
  assert.equal(context.bootData,fresh);
  assert.deepEqual(synced,['today']);
  context.cachedVers.core='new-core';
  now+=61000;
  await check();
  assert.equal(statusRequests,3);
  assert.deepEqual(synced,['today']);
});
