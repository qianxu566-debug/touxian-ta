import {cnDay} from './lib.mjs';

export function readerWindow({nowMs,scheduled,observedAtSec}) {
  const start = Date.parse(cnDay(nowMs)+'T05:23:00+08:00');
  if (scheduled && nowMs < start) return 'defer';
  return observedAtSec*1000 >= start && observedAtSec*1000 <= nowMs ? 'keep' : 'collect';
}

function sortedIds(rows) {
  return Object.keys(rows).sort((a,b)=>rows[b][1]-rows[a][1] || a.localeCompare(b));
}

export function qualitySummary(current,previous,topIds) {
  const ids=sortedIds(current);
  const pairedIds=ids.filter(id=>previous[id]);
  const top=(topIds ?? ids.slice(0,100)).filter(id=>current[id] && previous[id]);
  const equal=id=>current[id][1]===previous[id][1];
  const paired=pairedIds.length, flat=pairedIds.filter(equal).length;
  const topPaired=top.length, topFlat=top.filter(equal).length;
  return {paired,flat,topPaired,topFlat,suspect:
    (paired>=1000 && flat>=paired*.3) || (topPaired>=80 && topFlat>=topPaired*.3)};
}

export function dailyQuality(current, previous, topIds) {
  const detailRows = snapshot => Object.fromEntries(Object.entries(snapshot?.rows || {})
    .filter(([id,row]) => {
      if (snapshot.sourceById?.[id] !== 'detail') return false;
      if (!snapshot.date) return true;
      const start = Date.parse(snapshot.date + 'T05:23:00+08:00');
      const end = Date.parse(snapshot.date + 'T00:00:00+08:00') + 86400000;
      const at = row[0] * 1000;
      return Number.isFinite(at) && at >= start && at < end;
    }));
  const raw = qualitySummary(current.rows, previous?.rows || {}, topIds);
  const detail = qualitySummary(detailRows(current), detailRows(previous), topIds);
  return {raw, detail, suspect:raw.suspect || detail.suspect};
}

export function reviewIds(current,previous,limit=300,topIds) {
  const ids=sortedIds(current);
  const out=(topIds ?? ids).slice(0,Math.min(limit,100));
  const top=new Set(out);
  const groups=[[],[]];
  for (const id of ids.filter(id=>!top.has(id)).sort()) {
    if (previous[id]) groups[+(previous[id][1]!==current[id][1])].push(id);
  }
  for(let i=0;out.length<limit && i<Math.max(...groups.map(g=>g.length));i++) {
    for(const group of groups) if(group[i] && out.length<limit) out.push(group[i]);
  }
  return out;
}
