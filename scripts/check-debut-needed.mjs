/**
 * Idempotent schedule guard for .github/workflows/debut-radar.yml.
 * The final slot can wait for an active cooldown within the same-day scan budget.
 *
 * Usage:
 *   node scripts/check-debut-needed.mjs <debut-pool.json.gz> --event=schedule --mode=full
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cnDay, readGzJson } from './lib.mjs';
import {debutRecoveryDecision,FINAL_SLOT,latestFinalStart,RECOVERY_SLOT} from './debut-recovery.mjs';

export function evaluateDebutRunNeeded({
  poolPath = 'debut-pool.json.gz',
  event = 'schedule',
  mode = 'full',
  now = Date.now(),
  minNewDebuts = 200,
  minObservedRatio = 0.75,
  plan,
} = {}) {
  const today = cnDay(now);
  if (plan?.status === 'invalid' || (plan?.status === 'scheduled' && plan.day !== today)) {
    return { date: today, event, mode, skip: true, reason: plan.reason || 'past-business-day' };
  }
  if (event !== 'schedule') {
    return { date: today, event, mode, skip: false, reason: 'non-schedule' };
  }
  if (!fs.existsSync(poolPath)) {
    return { date: today, event, mode, skip: plan?.slot===RECOVERY_SLOT, reason: 'no-pool-file' };
  }

  let pool;
  try {
    pool = readGzJson(poolPath);
  } catch {
    return { date: today, event, mode, skip: plan?.slot===RECOVERY_SLOT, reason: 'corrupt-pool-file' };
  }

  const finalSlot=mode==='full' && plan?.status==='scheduled' && plan.slot===FINAL_SLOT;
  const recovery=debutRecoveryDecision(pool,today,plan?.slot,now);
  if (!finalSlot && (recovery.skip || plan?.slot===RECOVERY_SLOT)) return {date:today,event,mode,...recovery};
  if (mode !== 'full') return {date:today,event,mode,skip:false,reason:'mode-'+mode};
  const ranToday=pool?.lastRunDay===today;

  const last = pool?.stats?.lastRun || {};
  const newDebuts = Number(last.newDebuts || 0);
  const observedRatio = Number(last.observedRatio || 0);
  const phases = pool.healthV1?.[today];
  const required = ['debutA', 'debutB', 'debutC', 'debutD'];
  const pending = required.filter(key => phases?.[key]?.status !== 'complete');
  const completeEnough = ranToday && (phases
    ? !pending.length
    : !last.coversOnly && (!last.stopped || last.stopped==='complete') &&
      newDebuts >= minNewDebuts && observedRatio >= minObservedRatio);

  if (finalSlot && !completeEnough) {
    const limit=latestFinalStart(today);
    const pause=recovery.pause;
    if (now>limit || (pause && pause.notBefore>limit)) {
      return {date:today,event,mode,skip:true,reason:pause?'cooldown-beyond-final-window':'final-window-closed',pause};
    }
    if (pause) return {date:today,event,mode,...recovery,pending,resumeAt:pause.notBefore};
  }
  if (!ranToday) {
    return { date: today, event, mode, skip: false, reason: 'not-run-today', lastRunDay: pool?.lastRunDay || '' };
  }

  return {
    date: today,
    event,
    mode,
    skip: completeEnough,
    reason: completeEnough ? 'debut-complete' : 'debut-incomplete',
    pending: phases ? pending : undefined,
    newDebuts,
    observedRatio,
  };
}

export async function waitForDebutCooldown(evaluate, {
  now=Date.now, sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)), onWait=()=>{},
}={}) {
  let result=evaluate(now());
  while (result.resumeAt) {
    onWait(result);
    await sleep(Math.max(0,result.resumeAt-now()));
    result=evaluate(now());
  }
  return result;
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const poolPath = args.find((a) => !a.startsWith('--')) || 'debut-pool.json.gz';
  const argStr = (prefix, fallback) => {
    const hit = args.find((a) => a.startsWith(prefix));
    return hit ? hit.slice(prefix.length) : fallback;
  };
  const argNum = (prefix, fallback) => {
    const hit = args.find((a) => a.startsWith(prefix));
    if (!hit) return fallback;
    const n = Number(hit.slice(prefix.length));
    return Number.isFinite(n) ? n : fallback;
  };

  const result = await waitForDebutCooldown(now=>evaluateDebutRunNeeded({
    poolPath,
    now,
    event: argStr('--event=', 'schedule'),
    mode: argStr('--mode=', 'full'),
    minNewDebuts: argNum('--min-new-debuts=', 200),
    minObservedRatio: argNum('--min-observed-ratio=', 0.75),
    plan: {status: process.env.TX_PLAN_STATUS, day: process.env.TX_PLAN_DAY,slot:process.env.TX_PLAN_SLOT},
  }), {onWait: result=>console.log('[debut-guard] waiting for cooldown until '+new Date(result.resumeAt).toISOString())});

  if (process.env.GITHUB_ENV) {
    fs.appendFileSync(process.env.GITHUB_ENV,'TX_DEBUT_AUTO=true\n');
    const hour=new Date(Date.now()+8*3600000).getUTCHours();
    if(!result.skip && !process.env.TX_PLAN_SLOT && result.mode==='full' && hour<19) {
      Object.assign(result,{skip:true,reason:'before-primary'});
    }
  }
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `skip=${result.skip ? 'true' : 'false'}\nreason=${result.reason||''}\n`);
  }
  console.log(JSON.stringify(result));
}
