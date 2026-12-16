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

const auditedStatuses = new Set(['recovered', 'below', 'unavailable', 'pending', 'retry']);
const verifiedStatuses = new Set(['recovered', 'below', 'unavailable']);

export function recordExitAuditResult(catalog, id, {day, status, count, restored = false} = {}) {
  const row = catalog.exitAudit?.byId?.[id];
  if (!row || !/^\d{4}-\d\d-\d\d$/.test(day || '') || !auditedStatuses.has(status)) return false;
  if (day < row.queuedDay || day < (row.evidenceDay || '') || verifiedStatuses.has(row.status)) return false;
  if (['recovered', 'below'].includes(status)) {
    if (!Number.isSafeInteger(count) || count < 0 || (status === 'recovered') !== (count >= MIN_READERS)) return false;
    row.count = count;
  }
  row.status = status;
  if (status === 'recovered' && restored) row.restored = true;
  row.evidenceDay = day;
  return true;
}

export function summarizeExitAudit(audit = {}) {
  const rows = Object.values(audit.byId || {});
  const counts = {queued: rows.length, verified: 0, restored: 0, recovered: 0, below: 0, unavailable: 0, pending: 0, retry: 0};
  for (const row of rows) {
    counts[row.status]++;
    if (verifiedStatuses.has(row.status)) counts.verified++;
    if (row.restored) counts.restored++;
  }
  return counts;
}

export function reconcileExits(audit, searchable, day) {
  if (!audit?.byId || !Array.isArray(searchable) || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const published = new Set(searchable.map(String));
  const counts = {already: 0, restored: 0, missing: 0};
  for (const [id, row] of Object.entries(audit.byId)) {
    if (row?.evidenceDay !== day || row.status !== 'recovered' ||
        !Number.isSafeInteger(row.count) || row.count < MIN_READERS) continue;
    if (!published.has(id)) counts.missing++;
    else if (row.restored === true) counts.restored++;
    else counts.already++;
  }
  return counts;
}

export function queueHistoricalExits(catalog,books,today,ids) {
  if (!ids) ids=JSON.parse(fs.readFileSync(new URL('./audit-20261214.json',import.meta.url),'utf8'));
  const audit=catalog.exitAudit??={offset:0};
  if (audit.day===today) return;
  audit.day=today;
  catalog.supplement??={pending:{},cursors:{},sdkCursors:{},midrange:{}};
  const pending=catalog.supplement.pending??={};
  // Revisit IDs advanced by the old offset. Old queues did not retain outcome evidence.
  const ledger=audit.byId??={};
  audit.offset=Number.isInteger(audit.cursorV2)?audit.cursorV2:0;
  let added=0;
  while(audit.offset<ids.length && added<100) {
    const id=String(ids[audit.offset++]);
    if(ledger[id]) continue;
    ledger[id]={queuedDay:today,status:'pending',presentAtQueue:books.has(id)};
    // Existing books still need a fresh detail response. The caller may share one
    // with the regular observation path or verify it through the audit queue.
    const candidate = pending[id] ??= {source:'exit-audit',foundAt:today,nextCheck:today};
    if (candidate.lastCheck !== today) candidate.nextCheck = today;
    added++;
  }
  audit.cursorV2=audit.offset;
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
