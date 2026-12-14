/** Ledger lives alongside the release asset, so a cover refresh preserves discovery progress. */
export function recordPhase(ledger, record) {
  const {day,phase,status}=record;
  if (!day || !phase) throw Error('missing health day/phase');
  const row=ledger[day]??={};
  const prior=row[phase];
  if (status==='skipped' && prior) return ledger;
  row[phase]={reason:'',okPages:0,cursor:null,updatedAt:new Date().toISOString(),
    attempts:(prior?.attempts||0)+1,...record};
  for(const d of Object.keys(ledger)) {
    if(Date.parse(day)-Date.parse(d)>=14*86400000) delete ledger[d];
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
  const row=ledger[day]??={};
  const slots=row.slots??={};
  const old=slots[slot];
  if(old && (old.attempts>=2 || nowMs-old.at<1800000)) return false;
  slots[slot]={at:nowMs,attempts:(old?.attempts||0)+1};
  return true;
}
