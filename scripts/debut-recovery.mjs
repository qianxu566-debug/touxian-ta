// One optional same-day retry after a real global interruption.
const HOUR = 3600000;
export const RECOVERY_SLOT = '22:23';
export const RECOVERY_TASK = 'debut-recovery';
export const RECOVERY_MAX_MINUTES = 20;
export const RECOVERY_CLOSE = '22:53';
export const FINAL_SLOT = '23:23';
export const DEBUT_CUTOFF = '23:58';
export const FINAL_OBSERVE_MINUTES = 8;
export const DATE_RESERVE_MINUTES = 4;
const MIN_FINAL_DISCOVERY_MINUTES = 5;

export function latestFinalStart(day) {
  return Date.parse(day+'T'+DEBUT_CUTOFF+':00+08:00') -
    (FINAL_OBSERVE_MINUTES+DATE_RESERVE_MINUTES+MIN_FINAL_DISCOVERY_MINUTES)*60000;
}
export const RECOVERY_PHASES = ['earlyC','debutA','debutB','debutD'];

export function retryAfterMs(value, now) {
  if (typeof value !== 'string' || !value.trim()) return null;
  if (/^\d+$/.test(value.trim())) {
    const delay = Number(value.trim()) * 1000;
    return Number.isSafeInteger(delay) && Number.isSafeInteger(now + delay) ? delay : null;
  }
  const ts=Date.parse(value);
  return Number.isFinite(ts) ? Math.max(0,ts-now) : null;
}

export function makeDebutPause({day,slot,source,reason,error,now=Date.now()}) {
  let kind, duration;
  const status=Number(error?.status);
  if (status===401 || status===403) {
    kind='authorization';
    duration=Math.max(Date.parse(day+'T23:59:59+08:00')+1000-now,retryAfterMs(error?.retryAfter,now)??0);
  } else if (error?.rateLimited) {
    kind='rate-limited';
    const retry=retryAfterMs(error.retryAfter,now);
    duration=retry===null ? 2*HOUR : Math.max(HOUR,retry);
  } else if (reason==='empty-response' || reason==='transport-streak') {
    kind=reason;
    duration=HOUR;
  } else {
    return null;
  }
  return {day,slot,source,kind,failedAt:now,notBefore:now+Math.max(0,duration)};
}

export function recordDebutPause(pool, input) {
  const pause=makeDebutPause(input);
  if (!pause) return null;
  const old=pool.debutPause;
  if (old?.notBefore>pause.notBefore) return old;
  pool.debutPause=pause;
  return pause;
}

export function activeDebutPause(pool,now=Date.now()) {
  const p=pool?.debutPause;
  return Number.isSafeInteger(p?.notBefore) && now<p.notBefore ? p : null;
}

export function debutRecoveryDecision(pool,day,slot,now=Date.now()) {
  const active=activeDebutPause(pool,now);
  if (active) return {skip:true,reason:'cooldown-active',pause:active};
  if (slot!==RECOVERY_SLOT && slot!=='recovery') return {skip:false};
  const close=Date.parse(day+'T'+RECOVERY_CLOSE+':00+08:00');
  if (now+5*60000>=close) return {skip:true,reason:'recovery-window-closed'};
  const pause=pool?.debutPause;
  if (pause?.day!==day || pause.slot!=='primary') return {skip:true,reason:'no-primary-global-break'};
  const health=pool?.healthV1?.[day];
  const key=day+'/'+RECOVERY_TASK+'/'+RECOVERY_SLOT;
  if ((health?.slots?.[key]?.attempts||0)>0) return {skip:true,reason:'recovery-already-attempted'};
  const pending=RECOVERY_PHASES.filter(key=>health?.[key]?.status!=='complete');
  return pending.length ? {skip:false,pending} : {skip:true,reason:'recovery-complete'};
}
