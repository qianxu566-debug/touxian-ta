import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {trend} from './health-signals.mjs';
import {plannedSlots} from './run-health.mjs';
import {verifiedCoverProbe} from './health-audit.mjs';

const taskNames = {
  daily: '全库日更', deep: '每周深度扫描', refresh: '榜单和封面刷新',
  debut: '首秀采集', 'debut-covers': '首秀封面刷新',
};
const phaseNames = {
  ranks: '榜单采集', watermark: '在读门槛扫描', sdk: '分类书库采集',
  midrange: '书库中段补漏', rotation: '分区轮巡', deep: '每周深度扫描',
  debutA: '首秀榜单采集', debutB: '首秀书库扫描', debutC: '首秀近期更新扫描', debutD: '首秀在读核验',
};
const descriptions = {
  'reader-review-partial': '晚间复查仍有未核实的在读数据。',
  'reader-review-missing': '未能确认晚间持平复查结果已发布。',
  'no-runs': '当天缺少任务记录，运行情况未知。',
  'unattributed-runs': '有任务记录无法对应到计划时段。',
  'cover-probe-missing': '当天缺少可核实的封面抽测结果。',
  'cover-probe-below-target': '至少一组封面抽测成功数低于 149 张。',
  'searchable-ids-missing': '缺少已发布的可搜索书目记录。',
};
const slotProblems = {
  'run-failed': '执行失败或中断',
  'slot-missing': '缺少对应运行记录',
  'publish-unconfirmed': '发布结果待确认',
};

function explainIssues(day, reasons) {
  // Only known labels and scheduled times may reach the public page.
  const slots = ['pages.yml', 'refresh-12h.yml', 'debut-radar.yml']
    .flatMap(workflow => plannedSlots(workflow, day));
  const issues = new Set();
  const groups = new Map();
  for (const reason of reasons) {
    if (typeof reason !== 'string') continue;
    if (Object.hasOwn(descriptions, reason)) {
      issues.add(descriptions[reason]);
      continue;
    }
    const separator = reason.indexOf(':');
    const code = reason.slice(0, separator);
    const key = reason.slice(separator + 1);
    const slot = slots.find(item => item.key === key);
    if (slot && Object.hasOwn(slotProblems, code)) {
      const label = taskNames[slot.task] + slotProblems[code];
      if (!groups.has(label)) groups.set(label, new Set());
      groups.get(label).add(slot.slot);
    } else if (['phase-incomplete', 'phase-unreported'].includes(code) && Object.hasOwn(phaseNames, key)) {
      issues.add(phaseNames[key] + (code === 'phase-incomplete' ? '尚未完成。' : '缺少进度记录。'));
    } else if (code === 'plan-rejected') {
      issues.add(key === 'past-business-day' ? '任务跨日到达，已阻止写入旧日期的数据。' : '有任务因计划时段校验失败而跳过。');
    } else {
      issues.add('有一项异常需要进一步核实。');
    }
  }
  const scheduled = [...groups].map(([label, times]) => [...times].sort().join('、') + ' ' + label + '。');
  return [...scheduled, ...issues];
}

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const validDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString().slice(0, 10) === value;

function summarize(day, row) {
  const status = ['complete', 'failed', 'partial', 'missing'].includes(row?.status) ? row.status : 'missing';
  const issues = explainIssues(day, Array.isArray(row?.reasons) ? row.reasons : []);
  if (status !== 'complete' && !issues.length) issues.push('当天的运行结果需要进一步核实。');
  const mid = row?.phases?.midrange;
  const exits = row?.exitAudit;
  const movement = row?.movement;
  const cover = row?.coverProbe;
  const study = row?.readerStudy;
  return {
    day, status, issues,
    ...(row?.review ? {review:{
      visible:count(row.review.visible), verified:count(row.review.verified),
      remaining:count(row.review.remaining), fallback:row.review.fallback === true,
    }} : {}),
    lateSkipped:count(row?.rejectedRuns?.['past-business-day']),
    ...(row?.discoveryRecovered === true ? {discoveryRecovered:true} : {}),
    ...(['collected-only','published','recovered','unconfirmed'].includes(row?.delivery) ?
      {delivery:row.delivery} : {}),
    ...(row?.exitReconciled ? {exitReconciled: {
      already:count(row.exitReconciled.already), restored:count(row.exitReconciled.restored),
      missing:count(row.exitReconciled.missing),
    }} : {}),
    midrange: {duePages:count(mid?.duePages), okPages:count(mid?.okPages), oldestDays:count(mid?.oldestDays),
      ...(count(mid?.newDuePages) !== null ? {newDuePages:mid.newDuePages} : {}),
      ...(count(mid?.unknownPages) !== null ? {unknownPages:mid.unknownPages} : {}),
    },
    exits: {verified:count(exits?.verified), restored:count(exits?.restored)},
    movement: {
      entered:count(movement?.entered), exited:count(movement?.exited),
      net:Number.isSafeInteger(movement?.net) ? movement.net : null,
    },
    cover: {tested:count(cover?.tested), decoded:count(cover?.decoded)},
    study: {
      slots:Array.isArray(study?.slots) ? study.slots.length : null,
      matched:study?.mixedBaseline ? null : count(study?.coverage?.matched),
    },
  };
}

export function publicHealth(audit, runId = process.env.GITHUB_RUN_ID) {
  const days = Object.keys(audit).filter(validDate).sort().reverse().slice(0, 14);
  if (!days.length) throw Error('缺少有效巡检日期');
  return {
    generatedAt:new Date().toISOString(),
    runId:/^\d{1,20}$/.test(String(runId)) ? String(runId) : '',
    days:days.map(day => summarize(day, audit[day])),
    readerTrend:trend(days.map(day => audit[day]?.readerSample).filter(Boolean),days[0]),
  };
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  const [, , input, output, probeFile] = process.argv;
  const report = publicHealth(JSON.parse(fs.readFileSync(input, 'utf8')));
  if (probeFile && fs.existsSync(probeFile)) {
    const probe = verifiedCoverProbe(JSON.parse(fs.readFileSync(probeFile, 'utf8')));
    if (probe) report.probe = {
      measuredAt:new Date(probe.measuredAt).toISOString(),
      tested:probe.tested, decoded:probe.decoded, status:probe.status,
      ...(probe.backupVerified ? {
        alternateRecovered:probe.alternateRecovered, retryRecovered:probe.retryRecovered,
        firstErrors:probe.firstErrors,
        cohorts:probe.cohorts.map(row => ({tested:row.tested,decoded:row.decoded,
          firstPass:row.firstPassDecoded,alternateRecovered:row.alternateRecovered,
          retryRecovered:row.retryRecovered})),
      } : {}),
    };
  }
  fs.writeFileSync(output, JSON.stringify(report) + '\n');
}
