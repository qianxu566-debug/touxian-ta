import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {readGzJson, MIN_READERS} from './lib.mjs';

export function classifyExits(days,from,to) {
  const dates=Object.keys(days).filter(d=>d>=from&&d<=to).sort().reverse();
  const unavailable=new Map(dates.map(d=>[d,new Set(days[d].unavailable||[])]));
  const result=new Map();
  for(const [id,row] of Object.entries(days[from].rows)) {
    if(row[1]<MIN_READERS || days[to].rows[id]?.[1]>=MIN_READERS) continue;
    for(const d of dates) {
      const last=days[d].rows[id];
      if(last) { result.set(id,last[1]<MIN_READERS?'below':'unknown'); break; }
      if(unavailable.get(d).has(id)) {result.set(id,'unavailable');break;}
    }
  }
  return result;
}

export function queueHistoricalExits(catalog,books,today,ids) {
  if (!ids) ids=JSON.parse(fs.readFileSync(new URL('./audit-20261214.json',import.meta.url),'utf8'));
  const audit=catalog.exitAudit??={offset:0};
  if(audit.day===today||audit.offset>=ids.length) return;
  audit.day=today;
  catalog.supplement??={pending:{},cursors:{},sdkCursors:{},midrange:{}};
  const pending=catalog.supplement.pending??={};
  let added=0;
  while(audit.offset<ids.length && added<100) {
    const id=ids[audit.offset++];
    if(books.has(id)||pending[id])continue;
    pending[id]={source:'exit-audit',foundAt:today,nextCheck:today};
    added++;
  }
}

if(path.resolve(process.argv[1]||'')===fileURLToPath(import.meta.url)){
 const arg=k=>process.argv.find(v=>v.startsWith('--'+k+'='))?.split('=')[1];
 const from=arg('from'),to=arg('to');
 const days={};
 for(const file of fs.readdirSync('data/days').sort()){
   const day=file.slice(0,10);
   if(day>=from&&day<=to&&file.endsWith('.json.gz'))days[day]=readGzJson('data/days/'+file);
 }
 if(!days[from]||!days[to])throw Error('missing endpoint snapshot');
 const result=classifyExits(days,from,to);
 const unknown=[...result].filter(([,v])=>v==='unknown').map(([id])=>id);
 const last=new Map();
 for(const day of Object.values(days))for(const id of unknown)if(day.rows[id])last.set(id,day.rows[id][1]);
 unknown.sort((a,b)=>last.get(b)-last.get(a)||a.localeCompare(b));
 if(arg('out'))fs.writeFileSync(arg('out'),JSON.stringify(unknown)+'\n',{flag:'wx'});
 console.log({total:result.size,unknown:unknown.length,below:[...result.values()].filter(v=>v==='below').length,priority:unknown.filter(id=>last.get(id)>=9000).length});
}
