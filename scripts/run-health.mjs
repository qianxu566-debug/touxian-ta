import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {slotIdentity} from '../cloudflare/cron-dispatcher/src/index.mjs';

const HOUR = 3600000;
const DAY = 24 * HOUR;
const RETRY_DELAY = 30 * 60000;
const publishWorkflows = new Set(['pages.yml', 'refresh-12h.yml', 'debut-radar.yml']);
const planRejectionReasons = new Set([
  'unknown-workflow', 'invalid-dispatch-metadata', 'missing-run-created-at', 'unmatched-cron', 'past-business-day',
]);
const beijingDay = ms => new Date(ms + 8 * HOUR).toISOString().slice(0, 10);

export const safePlanRejectionReason = reason => planRejectionReasons.has(reason) ? reason : 'other';

export function plannedSlots(workflow, day) {
  const midnight = Date.parse(day + 'T00:00:00+08:00');
  if (!Number.isFinite(midnight) || beijingDay(midnight) !== day) return [];
  let times;
  if (workflow === 'pages.yml') {
    times = ['05:23', '10:23'];
    if (new Date(midnight + 8 * HOUR).getUTCDay() === 0) times.unshift('03:53');
  } else if (workflow === 'refresh-12h.yml') {
    times = ['01:23', '05:23', '09:23', '13:23', '17:23', '21:23'];
  } else if (workflow === 'debut-radar.yml') {
    times = ['07:23', '19:23', '22:23', '23:23'];
  } else {
    return [];
  }
  return times.map(time => slotIdentity(workflow, Date.parse(day + 'T' + time + ':00+08:00')));
}

function timeMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  return /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value || '')
    ? Date.parse(value) : NaN;
}

function matchesCron(plan, cron) {
  const fields = cron?.trim().split(/\s+/);
  if (!fields || fields.length !== 5) return false;
  const [minute, hour, monthDay, month, weekday] = fields;
  if (monthDay !== '*' || month !== '*') return false;
  const date = new Date(plan.scheduledTime);
  const matches = (field, value) => /^\d+(?:,\d+)*$/.test(field) && field.split(',').some(x => Number(x) === value);
  return matches(minute, date.getUTCMinutes()) && matches(hour, date.getUTCHours())
    && (weekday === '*' || matches(weekday, date.getUTCDay()));
}

export function resolveRunSlot({workflow, event, cron, createdAt, scheduledTime, taskKey, now = Date.now()} = {}) {
  const day = beijingDay(now);
  const invalid = reason => ({status: 'invalid', day, reason});
  if (!scheduledTime && !taskKey && event !== 'schedule') return {status: 'manual', day};
  if (!publishWorkflows.has(workflow)) return invalid('unknown-workflow');
  let plan;
  if (scheduledTime || taskKey) {
    const ts = timeMs(scheduledTime);
    if (!Number.isFinite(ts) || ts > now || !taskKey) return invalid('invalid-dispatch-metadata');
    // Cloudflare can report seconds inside the scheduled minute. Keep the
    // canonical slot time and still require the full task key to agree.
    const minute = Math.floor(ts / 60000) * 60000;
    plan = plannedSlots(workflow, beijingDay(ts)).find(candidate => Date.parse(candidate.scheduledTime) === minute);
    if (!plan || plan.key !== taskKey) return invalid('invalid-dispatch-metadata');
  } else {
    const created = timeMs(createdAt);
    if (!Number.isFinite(created) || created > now) return invalid('missing-run-created-at');
    const dates = [beijingDay(created - DAY), beijingDay(created)];
    plan = dates.flatMap(date => plannedSlots(workflow, date))
      .filter(candidate => Date.parse(candidate.scheduledTime) <= created && matchesCron(candidate, cron)).at(-1);
    if (!plan) return invalid('unmatched-cron');
  }
  if (plan.day !== day) return {...plan, status: 'invalid', reason: 'past-business-day'};
  return {...plan, status: 'scheduled'};
}

export function resolveRunSlotFromEnv(env = process.env, now = Date.now()) {
  return resolveRunSlot({
    workflow: env.TX_WORKFLOW, event: env.TX_EVENT, cron: env.TX_EVENT_CRON,
    createdAt: env.TX_RUN_CREATED_AT, scheduledTime: env.TX_SCHEDULED_TIME, taskKey: env.TX_TASK_KEY, now,
  });
}

/** Ledger lives alongside the release asset, so a cover refresh preserves discovery progress. */
export function recordPhase(ledger, record) {
  const {day,phase,status}=record;
  if (!day || !phase) throw Error('missing health day/phase');
  const row=ledger[day]??={};
  const prior=row[phase];
  if (prior && (status==='skipped' || (prior.status==='complete' && status!=='complete'))) return ledger;
  row[phase]={reason:'',okPages:0,cursor:null,updatedAt:new Date().toISOString(),
    attempts:(prior?.attempts||0)+1,...record};
  for (const date of Object.keys(ledger)) {
    if (Date.parse(day)-Date.parse(date)>=14*DAY) delete ledger[date];
  }
  return ledger;
}

export function pendingPhases(ledger,day,required) {
  return required.filter(p=>ledger?.[day]?.[p]?.status!=='complete');
}

export function resumePage(cursor,day) {
  return Math.max(0,(cursor?.nextPage||0)-(cursor?.lastOkDay===day?0:1));
}

export function claimSlot(ledger,day,slot,nowMs=Date.now()) {
  if (beijingDay(nowMs) !== day) return false;
  const row=ledger[day]??={};
  const slots=row.slots??={};
  const old=slots[slot];
  if (old && (old.status==='complete' || old.attempts>=2 || nowMs-old.at<RETRY_DELAY)) return false;
  slots[slot]={at:nowMs,attempts:(old?.attempts||0)+1};
  return true;
}

export function finishSlot(ledger, day, slot, status, nowMs=Date.now()) {
  const entry = ledger[day]?.slots?.[slot];
  if (!entry || !['complete','partial','failed'].includes(status) || entry.status === 'complete') return false;
  if (beijingDay(nowMs) !== day) return false;
  entry.status = status;
  entry.finishedAt = new Date(nowMs).toISOString();
  return true;
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  const result = resolveRunSlotFromEnv();
  if (process.env.GITHUB_ENV) {
    const fields = {
      TX_PLAN_STATUS: result.status,
      TX_PLAN_REASON: result.reason,
      TX_PLAN_DAY: result.day,
      TX_PLAN_SLOT: result.slot,
      TX_PLAN_KEY: result.key,
      TX_PLAN_SCHEDULED_TIME: result.scheduledTime,
    };
    fs.appendFileSync(process.env.GITHUB_ENV, Object.entries(fields).map(([k, v]) => k + '=' + (v || '') + '\n').join(''));
  }
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'status=' + result.status + '\n');
  console.log(JSON.stringify(result));
}
