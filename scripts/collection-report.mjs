import fs from 'node:fs';
import {cnDay,readGzJson} from './lib.mjs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export function renderDailyReport({day,catalog={},pool={},current,previous,stats={}}){
 const lines=['## 偷闲獭巡检 '+day];
 const date=Date.parse(day);
 const elapsed=Object.values(catalog.supplement?.midrange||{}).flatMap(s=>{
   const ages=[];
   for(let n=3;n<=s.deepest;n++) ages.push(s.pages?.[n]?Math.floor((date-Date.parse(s.pages[n]))/86400000):Infinity);
   return ages;
 });
 const due=elapsed.filter(v=>v>=7);
 const age=due.includes(Infinity)?'未知':Math.max(0,...due);
 const phase={...catalog.healthV1?.[day],...pool.healthV1?.[day]};
 if(!current||due.length&&!phase.midrange?.okPages||Object.values(phase).some(v=>['partial','failed'].includes(v?.status)))
   lines.push('**需关注：存在未完成或未观测项**');
 lines.push('当日快照 '+(current?Object.keys(current.rows).length:'missing')+' · 首页可搜 '+(stats.totalBooks??'未知'));
 if(current&&previous){
  const eligible=s=>new Set(Object.keys(s.rows).filter(k=>s.rows[k][1]>=8000));
  const a=eligible(previous),b=eligible(current);
  const paired=Object.keys(current.rows).filter(k=>previous.rows[k]);
  const flat=paired.filter(k=>current.rows[k][1]===previous.rows[k][1]).length;
  lines.push('达标进入 '+[...b].filter(k=>!a.has(k)).length+' · 退出 '+[...a].filter(k=>!b.has(k)).length+
   ' · 持平 '+flat+'/'+paired.length+' · 复核 '+(current.quality?.phase||'未知'));
 }else lines.push('相邻快照 missing，无法计算净变化');
 lines.push('中段到期 '+due.length+' 页 · 最长 '+age+' 天 · 历史队列已检查位置 '+(catalog.exitAudit?.offset||0));
 lines.push('过滤记录 '+Object.keys(catalog.exitsV1?.[day]||{}).length+' · 有效地址 '+(stats.validCovers??'未知')+' · 解码另查探测结果');
 lines.push('','|分项|状态|成功页|原因|','|---|---|---:|---|');
 for(const key of ['ranks','watermark','sdk','rotation','midrange','deep','debutA','debutB','debutC','debutD']){
  const r=phase[key];
  const reason=String(r?.reason||'').replace(/https?:\S+/g,'[地址]').replace(/[|\r\n]/g,' ').slice(0,80);
  lines.push('|'+[key,r?.status||'未记录',r?.okPages??'—',reason].join('|')+'|');
 }
 lines.push('','此表记录构建时的采集结果，发布状态见 publish 作业。');
 return lines.join('\n')+'\n';
}
if(path.resolve(process.argv[1]||'')===fileURLToPath(import.meta.url)){
 const day=process.argv.find(s=>s.startsWith('--day='))?.slice(6)||cnDay();
 const out=process.argv.find(s=>s.startsWith('--site-dir='))?.slice(11)||'_site';
 const read=p=>fs.existsSync(p)?readGzJson(p):undefined;
 const snap=d=>read('data/days/'+d+'.json.gz');
 const report=renderDailyReport({day,catalog:read('catalog.gz'),pool:read('debut-pool.json.gz'),
  current:snap(day),previous:snap(cnDay(Date.parse(day)-86400000)),stats:read(path.join(out,'data','boot.json.gz'))?.stats});
 if(process.env.GITHUB_STEP_SUMMARY)fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,report);
 console.log(report);
}
