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
