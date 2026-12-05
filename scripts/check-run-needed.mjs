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
  if (mode === 'deep') {
    if (catalog.lastDeepDay === today) {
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

  let observed = 0;
  const dayPath = path.join(daysDir, `${today}.json.gz`);
  if (fs.existsSync(dayPath)) {
    try {
      const daySnap = readGzJson(dayPath);
      observed = Object.keys(daySnap?.rows || {}).length;
    } catch {}
  }
  const coverageOk = activeBooks.length > 0 && observed >= Math.floor(activeBooks.length * minCoverage);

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

  const skip = coverageOk && ranksOk && coversOk;
  const reasons = [];
  if (!coverageOk) reasons.push('daily-incomplete');
  if (!ranksOk) reasons.push('ranks-incomplete');
  if (!coversOk) reasons.push('covers-expiring');

  return {
    date: today,
    event,
    mode,
    skip,
    reason: skip ? 'daily-complete' : reasons.join(','),
    activeBooks: activeBooks.length,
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

  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `skip=${result.skip ? 'true' : 'false'}\n`);
  }
  console.log(JSON.stringify(result));
}
