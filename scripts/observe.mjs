/**
 * Unified concurrent daily observer for touxian-ta.
 * Single /api/book/info pass updates:
 *   1. Daily snapshot data/days/YYYY-MM-DD.json.gz -> [unixSec, readCount, wordNumber]
 *   2. Fresh 24h domestic CDN cover URLs (freshCoverUrl) -> ~99% no-VPN direct covers
 *   3. Official tags, channel, primary category, status, total words in catalog.gz
 *
 * Usage:
 *   node scripts/observe.mjs <catalog.gz> [--covers-only] [--concurrency=8] [--max-minutes=40] [--limit=0]
 */
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  MIN_READERS,
  UNAVAIL_HIDE_DAYS,
  UNAVAIL_PURGE_DAYS,
  cnDay,
  readGzJson,
  writeGzJson,
  bestCoverExpiryMs,
  applyDetailToBook,
  checkSdkVisibility,
  fetchJson,
  runPool,
  updateCoverUrl,
} from './lib.mjs';
import { backfillScores } from './backfill-scores.mjs';

const catalogPath = process.argv[2] || 'catalog.gz';
const coversOnly = process.argv.includes('--covers-only');
const conflictsOnly = process.argv.includes('--conflicts-only');
const missingUpdate = process.argv.includes('--missing-update');
const argNum = (prefix, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? Number(hit.split('=')[1]) : fallback;
};
const concurrency = argNum('--concurrency=', 8);
const maxMs = argNum('--max-minutes=', coversOnly ? 20 : 50) * 60 * 1000;
const limit = argNum('--limit=', 0);
const delayMs = argNum('--delay=', 80);

const startTime = Date.now();
const today = cnDay();
const daysDir = 'data/days';
const dayFile = path.join(daysDir, `${today}.json.gz`);

const catalog = readGzJson(catalogPath);
const books = new Map(catalog.books.map((b) => [String(b.id), b]));

// Gather today's rank IDs and exact rank batch snapshots so ranked books are pre-observed
const extraRankIds = new Set();
const histRows = new Map();
const histFile = path.join('history', `${today}.json.gz`);
if (fs.existsSync(histFile)) {
  const snap = readGzJson(histFile);
  for (const s of snap.scopes || []) {
    if (s.ok !== false) {
      const sObserved = s.observed || new Date().toISOString();
      for (const r of s.rows || []) {
        const id = String(r.id);
        extraRankIds.add(id);
        const hasExact =
          Number.isSafeInteger(r.readers) && r.readers >= 0 &&
          Number.isSafeInteger(r.words) && r.words > 0 &&
          Number.isSafeInteger(r.lastUpdate) && r.lastUpdate > 946684800 &&
          (r.status === '已完结' || r.status === '连载中');
        if (hasExact) {
          const prev = histRows.get(id);
          if (!prev || sObserved >= prev.observed) {
            histRows.set(id, {
              observed: sObserved,
              readers: r.readers,
              words: r.words,
              lastUpdate: r.lastUpdate,
              status: r.status,
              coverUrl: r.coverUrl || prev?.coverUrl || '',
            });
          } else if (r.coverUrl && !prev.coverUrl) {
            prev.coverUrl = r.coverUrl;
          }
        }
      }
    }
  }
  for (const b of Object.values(snap.boards || {})) {
    if (b.ok !== false) for (const r of b.rows || []) extraRankIds.add(String(r.id));
  }
}

let state = null;
if (!coversOnly) {
  fs.mkdirSync(daysDir, { recursive: true });
  state = fs.existsSync(dayFile)
    ? readGzJson(dayFile)
    : {
        date: today,
        source: 'fanqienovel.com/api/book/info:v2',
        targetsCount: 0,
        rows: {},
        unavailable: [],
      };
  state.rows ??= {};
  state.unavailable ??= [];
  for (const book of books.values()) {
    if (!book.discoveredVia || book.detailVerifiedDay !== today || state.rows[book.id]) continue;
    const observed = Date.parse(book.observed);
    if (!Number.isFinite(observed) || cnDay(observed) !== today) continue;
    state.rows[book.id] = [Math.floor(observed / 1000), book.readers, book.words ?? null];
    state.unavailable = state.unavailable.filter((id) => String(id) !== String(book.id));
  }
}

const unavailableSet = new Set(state?.unavailable || []);
const recentUnavailable = new Set(unavailableSet);
const priorSnapshot = fs.existsSync(daysDir)
  ? fs.readdirSync(daysDir).filter((name) => /^\d{4}-\d{2}-\d{2}\.json\.gz$/.test(name) && name < path.basename(dayFile)).sort().pop()
  : null;
if (priorSnapshot) {
  for (const id of readGzJson(path.join(daysDir, priorSnapshot)).unavailable || []) recentUnavailable.add(String(id));
}
const conflicts = [...extraRankIds].filter((id) => books.has(id) &&
  (recentUnavailable.has(id) || books.get(id).unavailDays > 0) && !state?.rows[id] &&
  books.get(id).detailVerifiedDay !== today);
const priority = new Set(conflicts);
const now = Date.now();
const COVER_REFRESH_WINDOW_MS = 16 * 3600 * 1000;

let rankPreObserved = 0;
if (!coversOnly && !conflictsOnly && !missingUpdate && state) {
  for (const book of books.values()) {
    const id = String(book.id);
    if (
      state.rows[id] ||
      priority.has(id) ||
      recentUnavailable.has(id) ||
      (book.unavailDays || 0) > 0 ||
      unavailableSet.has(id) ||
      !book.channelChecked
    ) {
      continue;
    }
    if (book.rankObservedDay !== today) {
      const hr = histRows.get(id);
      if (hr) {
        if (!book.observed || hr.observed >= book.observed) {
          book.readers = hr.readers;
          book.readersText = '';
          book.observed = hr.observed;
        }
        book.words = hr.words;
        book.wordsObserved = hr.observed;
        if (!book.lastUpdate || hr.lastUpdate > book.lastUpdate) book.lastUpdate = hr.lastUpdate;
        book.status = hr.status;
        if (hr.coverUrl) updateCoverUrl(book, hr.coverUrl, now);
        if (bestCoverExpiryMs(book) > now + 24 * 3600 * 1000) {
          book.rankObservedDay = today;
        }
      }
    }
    if (book.rankObservedDay !== today) continue;
    if (!Number.isSafeInteger(book.readers) || book.readers < 0) continue;
    if (!Number.isSafeInteger(book.words) || book.words <= 0) continue;
    if (!Number.isSafeInteger(book.lastUpdate) || book.lastUpdate <= 946684800) continue;
    if (book.status !== '已完结' && book.status !== '连载中') continue;
    if (bestCoverExpiryMs(book) <= now + 24 * 3600 * 1000) continue;
    const obsMs = Date.parse(book.observed);
    if (!Number.isFinite(obsMs) || cnDay(obsMs) !== today) continue;
    state.rows[id] = [Math.floor(obsMs / 1000), book.readers, book.words];
    delete book.unavailDays;
    delete book.unavailSince;
    delete book.unavailLastDate;
    delete book.unavailConfirmed;
    book.detailVerifiedDay = today;
    rankPreObserved++;
  }
}

let queue = [];
if (conflictsOnly) {
  queue = conflicts;
} else if (missingUpdate) {
  queue = [...books.values()]
    .filter((b) => !Number.isFinite(b.lastUpdate))
    .sort((a, b) => (extraRankIds.has(String(b.id)) ? 1 : 0) - (extraRankIds.has(String(a.id)) ? 1 : 0) || (b.readers ?? 0) - (a.readers ?? 0))
    .map((b) => String(b.id));
} else if (coversOnly) {
  // Only refresh books whose best direct cover expires within 16 hours (skip quarantined)
  queue = [...conflicts, ...catalog.books
    .filter((b) => (b.unavailDays || 0) < UNAVAIL_HIDE_DAYS && bestCoverExpiryMs(b) - now < COVER_REFRESH_WINDOW_MS)
    .map((b) => String(b.id)).filter((id) => !priority.has(id))];
} else {
  const allTargets = [...new Set([...books.keys(), ...extraRankIds])];
  state.targetsCount = allTargets.length;
  queue = [...conflicts, ...allTargets.filter((id) => !priority.has(id) && !state.rows[id] && !unavailableSet.has(id))];
}

if (limit > 0) queue = queue.slice(0, limit);

const adaptivePacing = queue.length > 500 && delayMs > 0;
const effectiveConcurrency = adaptivePacing ? Math.max(concurrency, 12) : concurrency;
let targetRps = 16;
let nextSlotMs = 0;
let cooldownUntil = 0;
let cleanStreak = 0;

async function acquireSlot() {
  if (!adaptivePacing) {
    if (delayMs > 0) await sleep(delayMs);
    return;
  }
  while (true) {
    if (rateLimited || Date.now() - startTime > maxMs) return;
    const nowT = Date.now();
    const base = Math.max(nowT, cooldownUntil, nextSlotMs);
    const intervalMs = Math.ceil(1000 / Math.max(8, targetRps));
    nextSlotMs = base + intervalMs;
    const wait = base - nowT;
    if (wait > 0) await sleep(wait);
    if (Date.now() >= cooldownUntil) return;
  }
}

console.log(
  `[observe] mode=${coversOnly ? 'covers-only' : 'daily'} date=${today} rankPreObserved=${rankPreObserved} queue=${queue.length} concurrency=${effectiveConcurrency} delay=${delayMs}ms adaptive=${adaptivePacing}`
);

let done = 0;
let ok = 0;
let sdkCoverUpgrades = 0;
let unavail = 0;
let transientErrs = 0;
let consecutiveErrs = 0;
let rateLimited = '';

function checkpoint() {
  if (!coversOnly && state) {
    state.unavailable = [...unavailableSet];
    writeGzJson(dayFile, state);
  }
}

function applySdkUnavailable(id) {
  unavailableSet.add(id);
  const book = books.get(id);
  if (book && book.unavailLastDate !== today) {
    const consecutive = book.unavailConfirmed === true &&
      book.unavailLastDate === cnDay(Date.now() - 86_400_000);
    book.unavailDays = consecutive ? (Number(book.unavailDays) || 0) + 1 : 1;
    if (!consecutive) book.unavailSince = today;
    book.unavailLastDate = today;
    book.unavailConfirmed = true;
  }
}

async function markBookUnavailable(id) {
  const vis = await checkSdkVisibility(id);
  if (vis !== 0) return false;
  applySdkUnavailable(id);
  return true;
}

const SDK_HOSTS = ['https://api.fanqiesdk.com', 'https://api-lf.fanqiesdk.com'];
const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

async function fetchSdkCoverAndScore(id, idx) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const host = SDK_HOSTS[(idx + attempt) % SDK_HOSTS.length];
    try {
      const res = await fetch(
        `${host}/api/novel/book/page/data/v1/?device_platform=android&aid=13&book_id=${encodeURIComponent(id)}`,
        {
          signal: AbortSignal.timeout(9000),
          headers: { 'User-Agent': MOBILE_UA, Accept: 'application/json, text/plain, */*' },
        }
      );
      if ([401, 403, 429].includes(res.status)) return { rateLimited: `HTTP ${res.status}` };
      if (!res.ok) continue;
      const json = await res.json();
      if (json?.code === 0 && json.data) return { data: json.data };
    } catch {}
  }
  return null;
}

const scoreBudgetMs = maxMs - 180_000;
const runParallelScores = !coversOnly && !missingUpdate && !conflictsOnly && limit === 0 && scoreBudgetMs > 60_000;
const scoresPromise = runParallelScores
  ? backfillScores({
      catalogPath,
      catalog,
      booksMap: books,
      writeCatalog: false,
      limit: 5000,
      concurrency: 12,
      delayMs: 35,
      maxMs: Math.min(scoreBudgetMs, 20 * 60 * 1000),
    }).catch((err) => {
      console.warn(`[scores] failed: ${err.message}`);
      return null;
    })
  : Promise.resolve(null);

await runPool(
  queue,
  effectiveConcurrency,
  async (id, idx) => {
    if (rateLimited || Date.now() - startTime > maxMs) return;
    await acquireSlot();
    if (rateLimited || Date.now() - startTime > maxMs) return;

    if (coversOnly && !priority.has(id)) {
      const sdkRes = await fetchSdkCoverAndScore(id, idx);
      const payload = sdkRes?.data;
      if (payload?.visibility_status === 0) {
        applySdkUnavailable(id);
        unavail++;
        consecutiveErrs = 0;
        done++;
        return;
      }
      const book = books.get(id);
      if (book && payload?.thumb_url && updateCoverUrl(book, payload.thumb_url, Date.now())) {
        const bs = payload.book_score || {};
        const avg = Number(bs.average_score);
        if (Number.isFinite(avg) && avg > 0 && avg <= 10) {
          book.score = Math.round(avg * 10) / 10;
          const sc = Number(bs.score_count);
          if (Number.isFinite(sc) && sc > 0) book.scoreCount = Math.trunc(sc);
        }
        ok++;
        sdkCoverUpgrades++;
        consecutiveErrs = 0;
        if (adaptivePacing) {
          cleanStreak++;
          if (cleanStreak >= 500) {
            cleanStreak = 0;
            targetRps = Math.min(18, targetRps + 1);
          }
        }
        done++;
        if (done % 1000 === 0) {
          const elapsed = Math.round((Date.now() - startTime) / 1000);
          const rate = (done / Math.max(1, elapsed)).toFixed(1);
          console.log(
            `[observe] progress=${done}/${queue.length} ok=${ok} sdkCovers=${sdkCoverUpgrades} unavail=${unavail} err=${transientErrs} rate=${rate}/s`
          );
        }
        return;
      }
    }

    try {
      const { data } = await fetchJson(
        `https://fanqienovel.com/api/book/info?bookId=${id}`,
        { timeoutMs: 14000, retries: 1 }
      );
      if (data.code === -1 || String(data.message || '').includes('查无此书')) {
        if (await markBookUnavailable(id)) unavail++;
        else transientErrs++;
        consecutiveErrs = 0;
        done++;
        return;
      }
      const d = data.data || {};
      if (data.code !== 0 || String(d.bookId) !== id) {
        throw new Error(`code=${data.code}`);
      }
      const rc = Number(d.readCount);
      const wn = Number(d.wordNumber);
      if (d.readCount == null || !/^\d+$/.test(String(d.readCount)) || !Number.isSafeInteger(rc)) {
        throw new Error('missing readCount');
      }
      const ts = Math.floor(Date.now() / 1000);
      const iso = new Date(ts * 1000).toISOString();

      if (!coversOnly && state) {
        state.rows[id] = [ts, rc, Number.isSafeInteger(wn) && wn > 0 ? wn : null];
        unavailableSet.delete(id);
      }

      const book = books.get(id);
      if (book) {
        applyDetailToBook(book, d, iso, ts * 1000);
        book.detailVerifiedDay = today;
        delete book.unavailDays;
        delete book.unavailSince;
        delete book.unavailLastDate;
        delete book.unavailConfirmed;
      }

      ok++;
      consecutiveErrs = 0;
      if (adaptivePacing) {
        cleanStreak++;
        if (cleanStreak >= 200) {
          cleanStreak = 0;
          targetRps = Math.min(26, targetRps + 2);
        }
      }
      done++;
      if (done % 1000 === 0) {
        checkpoint();
        const elapsed = Math.round((Date.now() - startTime) / 1000);
        const rate = (done / Math.max(1, elapsed)).toFixed(1);
        console.log(
          `[observe] progress=${done}/${queue.length} ok=${ok} unavail=${unavail} err=${transientErrs} rate=${rate}/s`
        );
      }
    } catch (e) {
      if (e.status === 404) {
        if (await markBookUnavailable(id)) unavail++;
        else transientErrs++;
        consecutiveErrs = 0;
      } else if (e.status === 444) {
        transientErrs++;
        consecutiveErrs++;
        if (adaptivePacing) {
          targetRps = Math.max(6, Math.floor(targetRps * 0.6));
          cooldownUntil = Date.now() + 8000;
          cleanStreak = 0;
          console.log(`[observe] HTTP 444 backoff -> targetRps=${targetRps} cooldown=8s`);
        }
        if (consecutiveErrs >= 25) {
          rateLimited = `连续失败过多: ${e.message}`;
        }
      } else if (e.rateLimited) {
        rateLimited = e.message;
      } else {
        transientErrs++;
        consecutiveErrs++;
        if (adaptivePacing && consecutiveErrs >= 3) {
          targetRps = Math.max(8, Math.floor(targetRps * 0.65));
          cooldownUntil = Date.now() + 2000;
          cleanStreak = 0;
        }
        if (consecutiveErrs >= 25) {
          rateLimited = `连续失败过多: ${e.message}`;
        }
      }
      done++;
    }
  },
  { shouldStop: () => Boolean(rateLimited) || Date.now() - startTime > maxMs }
);

const scoresSummary = await scoresPromise;
checkpoint();

// Save updated catalog.gz (keeping >= MIN_READERS, purging unavailable >= UNAVAIL_PURGE_DAYS)
let purged = 0;
const updatedBooks = [...books.values()]
  .filter((b) => {
    if (!Number.isFinite(b.readers) || b.readers < MIN_READERS) return false;
    if (b.unavailConfirmed === true && (b.unavailDays || 0) >= UNAVAIL_PURGE_DAYS) {
      purged++;
      return false;
    }
    return true;
  })
  .sort((a, b) => (b.readers ?? -1) - (a.readers ?? -1) || String(a.id).localeCompare(String(b.id)));
const quarantined = updatedBooks.filter((b) => (b.unavailDays || 0) >= UNAVAIL_HIDE_DAYS).length;
catalog.books = updatedBooks;
catalog.updated = new Date().toISOString();
writeGzJson(catalogPath, catalog);

const nowEnd = Date.now();
const validCovers = updatedBooks.filter((b) => bestCoverExpiryMs(b) > nowEnd).length;
const observedTotal = state ? Object.keys(state.rows).length : ok;
const targetTotal = state ? state.targetsCount : queue.length;

console.log(
  JSON.stringify({
    mode: coversOnly ? 'covers-only' : 'daily',
    date: today,
    rankPreObserved,
    effectiveConcurrency,
    sdkCoverUpgrades,
    done,
    ok,
    unavail,
    quarantined,
    purged,
    transientErrs,
    observedTotal,
    targetTotal,
    coveragePct: targetTotal ? Number(((100 * observedTotal) / targetTotal).toFixed(1)) : 100,
    catalogBooks: updatedBooks.length,
    validCovers,
    validCoverPct: updatedBooks.length
      ? Number(((100 * validCovers) / updatedBooks.length).toFixed(1))
      : 0,
    scoresSummary,
    rateLimited: rateLimited || null,
    elapsedSec: Math.round((nowEnd - startTime) / 1000),
  })
);
