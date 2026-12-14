import {cnDay} from './lib.mjs';

export function readerWindow({nowMs,scheduled,observedAtSec}) {
  const start = Date.parse(cnDay(nowMs)+'T05:23:00+08:00');
  if (scheduled && nowMs < start) return 'defer';
  return observedAtSec*1000 >= start && observedAtSec*1000 <= nowMs ? 'keep' : 'collect';
}

function sortedIds(rows) {
  return Object.keys(rows).sort((a,b)=>rows[b][1]-rows[a][1] || a.localeCompare(b));
}

export function qualitySummary(current,previous) {
  const ids=sortedIds(current);
  const pairedIds=ids.filter(id=>previous[id]);
  const top=ids.slice(0,100).filter(id=>previous[id]);
  const equal=id=>current[id][1]===previous[id][1];
  const paired=pairedIds.length, flat=pairedIds.filter(equal).length;
  const topPaired=top.length, topFlat=top.filter(equal).length;
  return {paired,flat,topPaired,topFlat,suspect:
    (paired>=1000 && flat>=paired*.3) || (topPaired>=80 && topFlat>=topPaired*.3)};
}

export function reviewIds(current,previous,limit=300) {
  const ids=sortedIds(current);
  const out=ids.slice(0,Math.min(limit,100));
  const groups=[[],[]];
  for (const id of ids.slice(100).sort()) {
    if (previous[id]) groups[+(previous[id][1]!==current[id][1])].push(id);
  }
  for(let i=0;out.length<limit && i<Math.max(...groups.map(g=>g.length));i++) {
    for(const group of groups) if(group[i] && out.length<limit) out.push(group[i]);
  }
  return out;
}
