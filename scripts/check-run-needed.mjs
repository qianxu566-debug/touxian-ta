import { readerWindow } from './reader-quality.mjs';
import { pendingPhases } from './run-health.mjs';
/**
 * Idempotent schedule guard for GitHub Actions pages.yml.
 * Decides whether a scheduled run can skip safely because today's daily snapshot,
 * official ranks, and cover TTLs are already complete.
 *
 * Usage:
 *   node scripts/check-run-needed.mjs <catalog.gz> --event=schedule --mode=daily
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MIN_READERS,
  UNAVAIL_HIDE_DAYS,
  bestCoverExpiryMs,
  cnDay,
  readGzJson,
} from './lib.mjs';

export function evaluateRunNeeded({
  catalogPath = 'catalog.gz',
  event = 'schedule',
  mode = 'daily',
  daysDir = 'data/days',
  historyDir = 'history',
  now = Date.now(),
  minCoverage = 0.92,
  minRankScopes = 70,
  coverWindowHours = 15,
  maxExpiringCovers = 200,
} = {}) {
  const today = cnDay(now);
  if (event !== 'schedule') {
    return { date: today, event, mode, skip: false, reason: 'non-schedule' };
  }

  const catalog = readGzJson(catalogPath);
  if (mode === 'midrange' || mode === 'resume') {
    const required = mode === 'midrange' ? ['midrange'] : ['rotation'];
    const phases = pendingPhases(catalog.healthV1,today,required);
    if (mode === 'resume' && catalog.crawlProgress?.deep?.done === false) phases.push('deep');
    if (mode === 'resume' && catalog.crawlProgress?.watermark?.day === today && !catalog.crawlProgress.watermark.done) phases.push('watermark');
    return {date:today,event,mode,phases,skip:phases.length===0,reason:phases.length?'pending':'already-complete'};
  }
  if (mode === 'deep') {
    if (process.env.GITHUB_ACTIONS==='true' && new Date(now+8*3600000).getUTCDay()!==0)
      return {date:today,event,mode,skip:true,reason:'not-sunday'};
    if (catalog.lastDeepDay === today && catalog.crawlProgress?.deep?.done !== false) {
      return { date: today, event, mode, skip: true, reason: 'deep-already-done' };
    }
    return { date: today, event, mode, skip: false, reason: 'deep-scheduled' };
  }

  if (mode !== 'daily') {
    return { date: today, event, mode, skip: false, reason: `mode-${mode}` };
  }

  const activeBooks = (catalog.books || []).filter(
    (b) => Number.isFinite(b.readers) && b.readers >= MIN_READERS && (b.unavailDays || 0) < UNAVAIL_HIDE_DAYS
  );

  const activeIds = new Set(activeBooks.map(book => String(book.id)));
  let observed = 0, earlyRows = 0, quality, flatDue = false;
  if (readerWindow({nowMs:now,scheduled:true}) === 'defer') {
    return {date:today,event,mode,skip:true,reason:'too-early'};
  }
  const dayPath = path.join(daysDir, `${today}.json.gz`);
  if (fs.existsSync(dayPath)) {
    try {
      const daySnap = readGzJson(dayPath);
      for (const [id, row] of Object.entries(daySnap?.rows || {})) {
        if (!activeIds.has(id) || !Number.isSafeInteger(row?.[1]) || row[1] < 0) continue;
        if (readerWindow({nowMs:now,scheduled:true,observedAtSec:row[0]}) === 'keep') observed++;
        else if (Number.isFinite(row[0]) && row[0] * 1000 < Date.parse(today+'T05:23:00+08:00')) earlyRows++;
      }
      quality=daySnap?.quality;
      flatDue = daySnap?.date === today && !daySnap.flatReview &&
        quality?.phase === 'complete' && quality.suspect === false &&
        !daySnap.provisional?.length && now >= Date.parse(today+'T10:23:00+08:00');
    } catch {}
  }
  const needsReview = quality?.phase === 'suspect' && !quality.attempts &&
    now >= Date.parse(today+'T10:23:00+08:00');
  const missingCount = activeIds.size - observed;
  const coverage = activeIds.size ? observed / activeIds.size : null;
  const coverageOk = coverage !== null && coverage >= minCoverage;

  let okScopes = 0;
  const histPath = path.join(historyDir, `${today}.json.gz`);
  if (fs.existsSync(histPath)) {
    try {
      const histSnap = readGzJson(histPath);
      okScopes = (histSnap?.scopes || []).filter((s) => s.ok !== false && (s.rows?.length || 0) > 0).length;
    } catch {}
  }
  const ranksOk = okScopes >= minRankScopes;

  const minExpiryMs = now + coverWindowHours * 3600 * 1000;
  const expiringCovers = activeBooks.filter((b) => bestCoverExpiryMs(b) < minExpiryMs).length;
  const coversOk = expiringCovers < maxExpiringCovers;

  const phases = catalog.healthV1 ? pendingPhases(catalog.healthV1,today,['ranks','watermark','sdk']) : [];
  const needsRepair = !coverageOk || !ranksOk || !coversOk || phases.length > 0;
  const reviewOnly = !!needsReview && !needsRepair;
  const flatOnly = flatDue && !needsRepair;
  const skip = !needsRepair && !needsReview && !flatDue;
  const reasons = phases.map(p=>p+'-incomplete');
  if (flatDue) reasons.push('flat-review');
  if (needsReview) reasons.push('reader-review');
  if (!coverageOk) reasons.push(earlyRows && !observed ? 'early-snapshot' : 'daily-incomplete');
  if (!ranksOk) reasons.push('ranks-incomplete');
  if (!coversOk) reasons.push('covers-expiring');

  return {
    date: today,
    event,
    mode,
    skip,
    reason: skip ? 'daily-complete' : earlyRows && !observed && !needsReview ? 'early-snapshot' : reasons.join(','),
    phases,
    activeBooks: activeIds.size,
    coverage,
    missingCount,
    needsReview: !!needsReview,
    reviewOnly, flatOnly, flatDue,
    observed,
    okScopes,
    expiringCovers,
  };
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const catalogPath = args.find((a) => !a.startsWith('--')) || 'catalog.gz';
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

  const result = evaluateRunNeeded({
    catalogPath,
    event: argStr('--event=', 'schedule'),
    mode: argStr('--mode=', 'daily'),
    minCoverage: argNum('--min-coverage=', 0.92),
    minRankScopes: argNum('--min-rank-scopes=', 70),
    coverWindowHours: argNum('--cover-window-hours=', 15),
    maxExpiringCovers: argNum('--max-expiring-covers=', 200),
  });

  if (process.env.GITHUB_ENV && result.needsReview) {
    fs.appendFileSync(process.env.GITHUB_ENV, 'TX_NEEDS_REVIEW=true\n');
  }
  if (process.env.GITHUB_ENV && result.reviewOnly) {
    fs.appendFileSync(process.env.GITHUB_ENV, 'TX_REVIEW_ONLY=true\n');
  }
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `flat_only=${!!result.flatOnly}\nflat_due=${!!result.flatDue}\n`);
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `review_only=${!!result.reviewOnly}\n`);
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `skip=${result.skip ? 'true' : 'false'}\n`);
  }
  console.log(JSON.stringify(result));
}
