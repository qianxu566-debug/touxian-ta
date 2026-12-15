import fs from 'node:fs';
import {cnDay,readGzJson} from './lib.mjs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {dailyQuality} from './reader-quality.mjs';
import {projectedPhases, summarizeStudy} from './health-audit.mjs';
import {summarizeExitAudit} from './audit-exits.mjs';

export function renderDailyReport({day,catalog={},pool={},current,previous,stats={},study=[]}){
 const lines=['## 偷闲獭巡检 '+day];
 const date=Date.parse(day);
 const midrange=catalog.supplement?.midrange;
 const elapsed=Object.values(catalog.supplement?.midrange||{}).flatMap(s=>{
   const ages=[];
   for(let n=3;n<=s.deepest;n++){
     const sampledAt=Date.parse(s.pages?.[n]);
     ages.push(Number.isFinite(sampledAt) && sampledAt<=date ? Math.floor((date-sampledAt)/86400000) : Infinity);
   }
   return ages;
 });
 const due=elapsed.filter(v=>v>=7);
 const unknown=due.filter(v=>v===Infinity).length;
 const knownAge=due.reduce((max,v)=>Number.isFinite(v)?Math.max(max,v):max,0);
 const phase=projectedPhases({...catalog.healthV1?.[day],...pool.healthV1?.[day]});
 if(!current||due.length&&!phase.midrange?.okPages||Object.values(phase).some(v=>['partial','failed'].includes(v?.status)))
   lines.push('**需关注：存在未完成或未观测项**');
 lines.push('当日快照 '+(current?Object.keys(current.rows).length:'missing')+' · 首页可搜 '+(stats.totalBooks??'未知'));
 if(current&&previous){
  const eligible=s=>new Set(Object.keys(s.rows).filter(k=>s.rows[k][1]>=8000));
  const a=eligible(previous),b=eligible(current);
  const entered=[...b].filter(k=>!a.has(k)).length;
  const exited=[...a].filter(k=>!b.has(k)).length;
  lines.push('两天快照达标新增 '+entered+' · 达标减少 '+exited+
   ' · 复核 '+(current.quality?.phase||'未知'));
 }else lines.push('missing adjacent snapshot');
 const denominator=stats.totalBooks;
 const visible=stats.readerDeltaVisible;
 const percent=Number.isInteger(visible)&&Number.isInteger(denominator)&&denominator>0
   ? (100*visible/denominator).toFixed(2)+'%' : '未知';
 lines.push('可显示日差 '+(visible??'未知')+'/'+(denominator??'未知')+'（'+percent+'）');
 if(current){
   const evidence=dailyQuality(current,previous,current.quality?.topIds);
   const print=q=>q.flat+'/'+q.paired+'（前百 '+q.topFlat+'/'+q.topPaired+'）';
   lines.push('原始持平 '+print(evidence.raw)+' · 详情持平 '+print(evidence.detail));
   const top=current.quality?.topIds;
   const hits=top?.filter(id=>current.sourceById?.[id]==='detail'&&current.rows?.[id]).length;
   lines.push('前百详情命中 '+(hits??'未知')+'/'+(top?.length??'未知')+
     ' · 待核 '+(current.provisional?.length??0)+' · 复核完成 '+(current.quality?.checked??'未知')+
     ' · 复核原因 '+(current.quality?.reviewReason||'未记录'));
   if(current.quality?.before) lines.push('复核前原始持平 '+print(current.quality.before.raw)+
     ' · 复核前详情持平 '+print(current.quality.before.detail));
 }
 const experiment=summarizeStudy(day,study);
 if(experiment?.mixedBaseline) lines.push('实验基线不一致，跨时段比较暂停。');
 else if(experiment){
   const {coverage:s}=experiment;
   lines.push('对照四时段同书 '+s.matched+' · 分时有变化 '+s.changed+' · 缺测 '+s.missing+
     ' · 榜单详情不同 '+s.rankDifferent+'/'+s.rankPairs);
 }
 const audit=catalog.exitAudit?.byId ? summarizeExitAudit(catalog.exitAudit) : null;
 const exitChecks=catalog.supplement?.date===day ? catalog.supplement.exitChecks : undefined;
 lines.push(audit ? '历史退出核验入队 '+audit.queued+' · 已核实 '+audit.verified+
   ' · 实际补回 '+audit.restored+' · 待查 '+audit.pending+' · 重试 '+audit.retry : '历史退出核验未取得逐书记录');
 lines.push('当日历史退出请求额度已用 '+(Number.isSafeInteger(exitChecks)?exitChecks:'未知')+' / 100');
 const age=due.length>unknown || midrange && !due.length ? knownAge+' 天' : '未知';
 lines.push('中段当前到期 '+(midrange?due.length:'未知')+' 页 · 其中日期不明 '+(midrange?unknown:'未知')+
   ' 页 · 已知到期页最长 '+age);
 lines.push('过滤记录 '+Object.keys(catalog.exitsV1?.[day]||{}).length+' · 有效地址 '+(stats.validCovers??'未知')+' · 解码另查探测结果');
 lines.push('','|分项|状态|成功页|已用页配额|到期页|完成分区|原因|','|---|---|---:|---:|---:|---|---|');
 for(const key of ['ranks','watermark','sdk','rotation','midrange','deep','debutA','debutB','debutC','debutD']){
  const r=phase[key];
  const cursor=r?.cursor ? r.cursor.completed+' / '+r.cursor.total : '未知';
  lines.push('|'+[key,r?.status||'未记录',r?.okPages??'未知',r?.attemptedPages??'未知',r?.duePages??'未知',
   cursor,r?.reason??'未知'].join('|')+'|');
 }
 lines.push('','此表记录构建时的采集结果，发布状态见 publish 作业。');
 return lines.join('\n')+'\n';
}
if(path.resolve(process.argv[1]||'')===fileURLToPath(import.meta.url)){
 const day=process.argv.find(s=>s.startsWith('--day='))?.slice(6)||cnDay();
 const out=process.argv.find(s=>s.startsWith('--site-dir='))?.slice(11)||'_site';
 const read=p=>fs.existsSync(p)?readGzJson(p):undefined;
 const snap=d=>read('data/days/'+d+'.json.gz');
 const studyDir=process.argv.find(s=>s.startsWith('--study-dir='))?.slice(12);
 const study=studyDir && fs.existsSync(studyDir) ? fs.readdirSync(studyDir)
  .filter(name=>name.endsWith('.json')).sort()
  .map(name=>JSON.parse(fs.readFileSync(path.join(studyDir,name),'utf8'))) : [];
 const boot=read(path.join(out,'data','boot.json.gz'));
 const stats=boot?.latestDate===day || day===cnDay() ? boot?.stats : undefined;
 const report=renderDailyReport({day,study,catalog:read('catalog.gz'),pool:read('debut-pool.json.gz'),
  current:snap(day),previous:snap(cnDay(Date.parse(day)-86400000)),stats});
 if(process.env.GITHUB_STEP_SUMMARY)fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,report);
 console.log(report);
}
