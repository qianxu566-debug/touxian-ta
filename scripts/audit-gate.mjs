import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {slotIdentity} from '../cloudflare/cron-dispatcher/src/index.mjs';

const cnDay = ms => new Date(ms + 8 * 3600000).toISOString().slice(0,10);

export function auditGate({nowMs, key = '', scheduledTime = '', manual = false, report}) {
  const day = cnDay(nowMs);
  if (key || scheduledTime) {
    const at = Date.parse(scheduledTime);
    if (!Number.isFinite(at) || Math.floor(at / 60000) > Math.floor(nowMs / 60000) ||
        cnDay(at) !== day || !key || slotIdentity('health-audit.yml',at)?.key !== key) return 'reject';
  } else if (manual) {
    return 'run';
  }
  const opened = Date.parse(day + 'T08:30:00+08:00');
  if (nowMs < opened) return 'skip';
  const generated = Date.parse(report?.generatedAt);
  const measured = Date.parse(report?.probe?.measuredAt);
  const probe = report?.probe;
  const complete = generated <= nowMs && generated >= measured && measured >= opened &&
    report?.days?.[0]?.day === cnDay(nowMs - 86400000) &&
    ['passed','failed'].includes(probe?.status) && probe.tested === 300 &&
    Number.isInteger(probe.decoded) && probe.decoded >= 0 && probe.decoded <= 300;
  return complete ? 'skip' : 'run';
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  let report;
  try { report = JSON.parse(fs.readFileSync(process.argv[2] || 'data/status.json','utf8')); } catch {}
  const nowMs = Date.now();
  const decision = auditGate({
    nowMs, key: process.env.TX_AUDIT_KEY, scheduledTime: process.env.TX_AUDIT_TIME,
    manual: process.env.GITHUB_EVENT_NAME === 'workflow_dispatch', report,
  });
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, 'decision=' + decision + '\n' +
      'business_day=' + cnDay(nowMs) + '\n' + 'audit_day=' + cnDay(nowMs - 86400000) + '\n');
  }
  console.log('Audit decision', decision);
}
