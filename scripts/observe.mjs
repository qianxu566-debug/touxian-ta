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
  detailReaderCount,
  readerSampleFor,
  writeReader,
  fetchJson,
  runPool,
  sanitizeImageUrl,
  updateCoverUrl,
  urlExpiresMs,
} from './lib.mjs';
import { backfillScores } from './backfill-scores.mjs';

import {dailyQuality, readerWindow, reviewIds} from './reader-quality.mjs';
const scheduled = process.env.GITHUB_ACTIONS === 'true' || process.argv.includes('--scheduled');
const coversOnly = process.argv.includes('--covers-only');
const diagnostic = !coversOnly && process.argv.includes('--diagnostic-only');
const combinedReview = !coversOnly && process.env.TX_NEEDS_REVIEW === 'true';
const review = !coversOnly && (diagnostic || process.env.TX_REVIEW_ONLY === 'true' || process.argv.includes('--review-only'));
const catalogPath = process.argv[2] || 'catalog.gz';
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
const today = cnDay(startTime);
const daysDir = 'data/days';
const dayFile = path.join(daysDir, `${today}.json.gz`);

const usableReaderTime = (ms) => Number.isFinite(ms) && cnDay(ms) === today &&
  readerWindow({nowMs:Date.now(),scheduled,observedAtSec:ms/1000}) === 'keep';
const isInReaderWindow = (at) => usableReaderTime(Date.parse(at));
const currentSample = (book) => {
  const sample = readerSampleFor(book);
  return sample && isInReaderWindow(sample.at) ? sample : null;
};
if (!coversOnly && readerWindow({nowMs:startTime,scheduled})==='defer') {
  console.log('[observe] too early for daily readership');
  process.exit(0);
}
const yesterdayFile = path.join(daysDir, cnDay(startTime-86400000)+'.json.gz');
const previousSnapshot = !coversOnly && fs.existsSync(yesterdayFile) ? readGzJson(yesterdayFile) : undefined;
const previous = previousSnapshot?.rows || {};
const catalog = readGzJson(catalogPath);
const books = new Map(catalog.books.map((b) => [String(b.id), b]));
if (process.env.GITHUB_ACTIONS==='true' && !catalog.supplement && catalog.books.length>10000) {
  throw Error('Refusing to overwrite full catalog from a slim fallback without cursors');
}
let scrubbedAny = false;
for (const book of books.values()) {
  if (book.longCoverUrl && !sanitizeImageUrl(book.longCoverUrl)) {
    delete book.longCoverUrl;
    scrubbedAny = true;
  }
  if (book.freshCoverUrl && !sanitizeImageUrl(book.freshCoverUrl)) {
    delete book.freshCoverUrl;
    scrubbedAny = true;
  }
  if (book.coverUrl && !sanitizeImageUrl(book.coverUrl)) {
    delete book.coverUrl;
    scrubbedAny = true;
  }
}

// Gather today's rank IDs and exact rank batch snapshots so ranked books are pre-observed
const extraRankIds = new Set();
const histRows = new Map();
const histFile = path.join('history', `${today}.json.gz`);
if (fs.existsSync(histFile)) {
  const snap = readGzJson(histFile);
  for (const s of snap.scopes || []) {
    if (s.ok !== false) {
      const sObserved = s.observed;
      for (const r of s.rows || []) {
        const id = String(r.id);
        extraRankIds.add(id);
        const hasExact =
          Number.isSafeInteger(r.readers) && r.readers >= 0 &&
          Number.isSafeInteger(r.words) && r.words > 0 &&
          Number.isSafeInteger(r.lastUpdate) && r.lastUpdate > 946684800 &&
          (r.status === '已完结' || r.status === '连载中');
        if (hasExact && isInReaderWindow(sObserved)) {
          const prev = histRows.get(id);
          if (!prev || Date.parse(sObserved) >= Date.parse(prev.observed)) {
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
const forceDetail = new Set();
const verified = new Set();
let topIds = [];
let reviewTargets = [];
let beforeReview;
let reviewStarted = false;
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
  state.sourceById ??= {};
  if (review && (!Object.keys(state.rows).length || (!diagnostic &&
    (state.quality?.phase !== 'suspect' || state.quality?.attempts)))) {
    console.log('[observe] no outstanding quality review');
    process.exit(0);
  }
  topIds = state.quality?.topIds ?? [...books.values()]
    .filter(b => Number.isFinite(b.readers) && b.readers >= MIN_READERS && (b.unavailDays || 0) < UNAVAIL_HIDE_DAYS)
    .sort((a,b) => b.readers-a.readers || String(a.id).localeCompare(String(b.id)))
    .slice(0,100).map(b => String(b.id));
  if (scheduled && !review) {
    for (const id of topIds) {
      if (state.sourceById[id] !== 'detail') forceDetail.add(id);
    }
  }
  const pending = new Set(state.provisional || []);
  for (const [id,row] of Object.entries(state.rows)) {
    state.sourceById[id] ??= 'unknown';
    if (state.sourceById[id] === 'unknown' || (scheduled && !usableReaderTime(row[0] * 1000))) {
      forceDetail.add(id);
      pending.add(id);
    }
  }
  beforeReview = dailyQuality(state,previousSnapshot,topIds);
  const suspect = state.quality?.phase === 'suspect' || state.quality?.suspect || beforeReview.suspect;
  if (review || (combinedReview && suspect && !state.quality?.attempts)) {
    reviewTargets = reviewIds(state.rows,previous,diagnostic ? 100 : 300,topIds.length ? topIds : undefined);
    if (!diagnostic) {
      for (const id of reviewTargets) if (state.rows[id]) pending.add(id);
      for (const [id,row] of Object.entries(state.rows)) if (previous[id]?.[1] === row[1]) pending.add(id);
    }
  }
  state.provisional = [...pending];
  for (const book of books.values()) {
    const id = String(book.id);
    if (review || forceDetail.has(id) || state.rows[id]) continue;
    const sample = currentSample(book);
    if (sample?.source !== 'detail') continue;
    state.rows[id] = [Math.floor(Date.parse(sample.at) / 1000), sample.count, book.words ?? null];
    state.sourceById[id] = sample.source;
    state.unavailable = state.unavailable.filter((id) => String(id) !== String(book.id));
  }
}

const unavailableSet = new Set(state?.unavailable || []);
const recentUnavailable = new Set(unavailableSet);
const priorSnapshot = !coversOnly && fs.existsSync(daysDir)
  ? fs.readdirSync(daysDir).filter((name) => /^\d{4}-\d{2}-\d{2}\.json\.gz$/.test(name) && name < path.basename(dayFile)).sort().pop()
  : null;
if (priorSnapshot) {
  for (const id of readGzJson(path.join(daysDir, priorSnapshot)).unavailable || []) recentUnavailable.add(String(id));
}
const conflicts = coversOnly ? [] : [...extraRankIds].filter((id) => books.has(id) &&
  (recentUnavailable.has(id) || books.get(id).unavailDays > 0) && !state?.rows[id] &&
  currentSample(books.get(id))?.source !== 'detail');
const priority = new Set(conflicts);
const now = Date.now();
const coverWindowHours = argNum('--window-hours=', 16);
const COVER_REFRESH_WINDOW_MS = coverWindowHours * 3600 * 1000;
const needsCoverRefresh = (book) =>
  Boolean(book) &&
  (book.unavailDays || 0) < UNAVAIL_HIDE_DAYS &&
  bestCoverExpiryMs(book) - now < COVER_REFRESH_WINDOW_MS;

let rankPreObserved = 0;
if (!review && !coversOnly && !conflictsOnly && !missingUpdate && state) {
  for (const book of books.values()) {
    const id = String(book.id);
    if (
      state.rows[id] ||
      forceDetail.has(id) || priority.has(id) ||
      recentUnavailable.has(id) ||
      (book.unavailDays || 0) > 0 ||
      unavailableSet.has(id) ||
      !book.channelChecked
    ) {
      continue;
    }
    if (book.rankObservedDay !== today || currentSample(book)?.source !== 'rank') {
      const hr = histRows.get(id);
      if (hr) {
        writeReader(book, { count: hr.readers, at: hr.observed, source: 'rank' });
        book.words = hr.words;
        book.wordsObserved = hr.observed;
        if (!book.lastUpdate || hr.lastUpdate > book.lastUpdate) book.lastUpdate = hr.lastUpdate;
        book.status = hr.status;
        if (hr.coverUrl) updateCoverUrl(book, hr.coverUrl, now);
        if (bestCoverExpiryMs(book) > now + 24 * 3600 * 1000) book.rankObservedDay = today;
      }
    }
    const sample = currentSample(book);
    if (book.rankObservedDay !== today || sample?.source !== 'rank') continue;
    if (!Number.isSafeInteger(book.words) || book.words <= 0) continue;
    if (!Number.isSafeInteger(book.lastUpdate) || book.lastUpdate <= 946684800) continue;
    if (book.status !== '已完结' && book.status !== '连载中') continue;
    if (bestCoverExpiryMs(book) <= now + 24 * 3600 * 1000) continue;
    state.sourceById[id] = sample.source;
    state.rows[id] = [Math.floor(Date.parse(sample.at) / 1000), sample.count, book.words];
    delete book.unavailDays;
    delete book.unavailSince;
    delete book.unavailLastDate;
    delete book.unavailConfirmed;
    rankPreObserved++;
  }
}

let queue = [];
const coverOnlyIds = new Set();
if (review) {
  queue=reviewTargets;
} else if (!coversOnly && conflictsOnly) {
  queue = conflicts;
} else if (!coversOnly && missingUpdate) {
  queue = [...books.values()]
    .filter((b) => !Number.isFinite(b.lastUpdate))
    .sort((a, b) => (extraRankIds.has(String(b.id)) ? 1 : 0) - (extraRankIds.has(String(a.id)) ? 1 : 0) || (b.readers ?? 0) - (a.readers ?? 0))
    .map((b) => String(b.id));
} else if (coversOnly) {
  // Only refresh books whose best valid Web cover expires within 16 hours (skip quarantined),
  // prioritizing hot.json and ranked/board books first, then readers desc.
  const hotPos = new Map();
  if (fs.existsSync('data/hot.json')) {
    try {
      const hot = JSON.parse(fs.readFileSync('data/hot.json', 'utf8'));
      (hot.ids || []).forEach((bid, idx) => hotPos.set(String(bid), idx));
    } catch {}
  }
  const expiringIds = catalog.books
    .filter((b) => needsCoverRefresh(b))
    .sort((a, b) => {
      const ia = String(a.id), ib = String(b.id);
      const ha = hotPos.has(ia) ? hotPos.get(ia) : (extraRankIds.has(ia) ? 100000 : 1e9);
      const hb = hotPos.has(ib) ? hotPos.get(ib) : (extraRankIds.has(ib) ? 100000 : 1e9);
      return ha - hb || (b.readers ?? 0) - (a.readers ?? 0) || ia.localeCompare(ib);
    })
    .map((b) => String(b.id));
  queue = expiringIds;
} else {
  const allTargets = [...new Set([...books.keys(), ...extraRankIds])];
  state.targetsCount = allTargets.length;
  const missingObs = [];
  const refreshOnly = [];
  for (const id of allTargets) {
    if (priority.has(id) || unavailableSet.has(id)) continue;
    if (!state.rows[id] || forceDetail.has(id)) {
      missingObs.push(id);
    } else if (needsCoverRefresh(books.get(id))) {
      refreshOnly.push(id);
      coverOnlyIds.add(id);
    }
  }
  // Refresh already-expired covers first, then soonest-expiring covers within the window.
  refreshOnly.sort((a, b) => bestCoverExpiryMs(books.get(a)) - bestCoverExpiryMs(books.get(b)));
  queue = [...conflicts, ...missingObs, ...refreshOnly];
}

if (!review && !coversOnly && !conflictsOnly && !missingUpdate) {
  const priorityIds = topIds.filter(id => forceDetail.has(id) && queue.includes(id));
  const first = new Set(priorityIds);
  queue = [...priorityIds, ...queue.filter(id => !first.has(id))];
}
if (!review && reviewTargets.length) {
  // A formal observation of the same book also satisfies a selected review target.
  const reviewIdsSet = new Set(reviewTargets);
  queue = queue.filter(id => !coverOnlyIds.has(id) || !reviewIdsSet.has(id));
  for (const id of reviewTargets) coverOnlyIds.delete(id);
}
if (limit > 0) queue = queue.slice(0, limit);
const reviewSet = new Set(reviewTargets);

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
    const intervalMs = Math.ceil(1000 / Math.max(6, targetRps));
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
let unavail = 0;
let coversOk = 0;
let coversFailed = 0;
let coversUpdated = 0;
let transientErrs = 0;
let consecutiveErrs = 0;
let rateLimited = '';

function checkpoint() {
  if (!coversOnly && !diagnostic && state && cnDay(Date.now()) === today) {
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
  if (review || state?.rows[id]) return false;
  const vis = await checkSdkVisibility(id);
  if (vis !== 0) return false;
  applySdkUnavailable(id);
  return true;
}

const scoreBudgetMs = maxMs - 180_000;
const runParallelScores = !review && !coversOnly && !missingUpdate && !conflictsOnly && limit === 0 && scoreBudgetMs > 60_000;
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

const corrections = {};
const shouldStop = () => Boolean(rateLimited) || Date.now() - startTime > maxMs || cnDay(Date.now()) !== today;
async function observeBook(id, asReview = false) {
    if (shouldStop()) return;
    await acquireSlot();
    if (shouldStop()) return;
    if (asReview && !diagnostic) reviewStarted = true;

    const coverRequest = coversOnly || coverOnlyIds.has(id);
    try {
      const { data } = await fetchJson(
        `https://fanqienovel.com/api/book/info?bookId=${id}`,
        { timeoutMs: 14000, retries: 1 }
      );
      if (coverRequest) {
        const detail = data?.data;
        const book = books.get(id);
        if (data?.code !== 0 || !book || String(detail?.bookId) !== id) {
          throw new Error('invalid cover response');
        }
        const coverUrl = sanitizeImageUrl(detail.thumbUrl || detail.thumbUri);
        const receivedAt = Date.now();
        if (!coverUrl || urlExpiresMs(coverUrl) <= receivedAt) throw new Error('missing or expired cover');
        if (updateCoverUrl(book, coverUrl, receivedAt)) coversUpdated++;
        coversOk++;
        consecutiveErrs = 0;
        done++;
        return;
      }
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
      const rc = detailReaderCount(d, id);
      const wn = Number(d.wordNumber);
      if (rc === null) {
        throw new Error('missing readCount');
      }
      const receivedAt = Date.now();
      const ts = Math.floor(receivedAt / 1000);
      const iso = new Date(receivedAt).toISOString();

      if (!coversOnly && state) {
        if (cnDay(ts*1000)!==today) { rateLimited='day rollover'; return; }
        if (asReview && state.rows[id] && state.rows[id][1] !== rc) corrections[id]=[state.rows[id][1],rc,ts,state.sourceById[id]||'unknown'];
        verified.add(id);
        state.sourceById[id]='detail';
        state.rows[id] = [ts, rc, Number.isSafeInteger(wn) && wn > 0 ? wn : null];
        unavailableSet.delete(id);
      }

      const book = books.get(id);
      if (book) {
        applyDetailToBook(book, d, iso, receivedAt);
        delete book.unavailDays;
        delete book.unavailSince;
        delete book.unavailLastDate;
        delete book.unavailConfirmed;
      }

      ok++;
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
        checkpoint();
        const elapsed = Math.round((Date.now() - startTime) / 1000);
        const rate = (done / Math.max(1, elapsed)).toFixed(1);
        console.log(
          `[observe] progress=${done}/${queue.length} ok=${ok} unavail=${unavail} err=${transientErrs} rate=${rate}/s`
        );
      }
    } catch (e) {
      if (coverRequest) coversFailed++;
      if (e.status === 404 && !coverRequest) {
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
}
const joinedReview = !review && reviewTargets.length > 0;
const deferredCovers = joinedReview ? queue.filter(id => coverOnlyIds.has(id)) : [];
const businessQueue = joinedReview ? queue.filter(id => !coverOnlyIds.has(id)) : queue;
await runPool(businessQueue,effectiveConcurrency,id => observeBook(id,reviewSet.has(id)),{shouldStop});
if (joinedReview && !shouldStop()) {
  // Finish missing observations before the separate requests for the review.
  const attempted = new Set(businessQueue);
  const remaining = reviewTargets.filter(id => !attempted.has(id));
  await runPool(remaining,Math.min(effectiveConcurrency,6),id => observeBook(id,true),{shouldStop});
  await runPool(deferredCovers,effectiveConcurrency,id => observeBook(id),{shouldStop});
}

const scoresSummary = await scoresPromise;
if (diagnostic) {
  console.log(JSON.stringify({mode:'diagnostic-only',today,checked:verified.size,changed:Object.keys(corrections).length}));
  process.exit(0);
}
if (cnDay(Date.now()) !== today) {
  console.warn('[observe] crossed business day before save');
  process.exit(1);
}
if(state && !conflictsOnly && !missingUpdate) {
  const summary=dailyQuality(state,previousSnapshot,topIds);
  const attempts=reviewStarted ? 1 : state.quality?.attempts || 0;
  const checked=reviewTargets.filter(id=>verified.has(id)).length;
  const pending=new Set(state.provisional || []);
  if (summary.suspect && !attempts) {
    for (const [id,row] of Object.entries(state.rows)) {
      if (previous[id]?.[1] === row[1]) pending.add(id);
    }
  }
  for (const [id,row] of Object.entries(state.rows)) {
    if (scheduled && !usableReaderTime(row[0]*1000)) {
      pending.add(id);
    } else if (verified.has(id) && (reviewSet.has(id) || !summary.suspect)) {
      pending.delete(id);
    }
  }
  state.provisional=[...pending];
  const phase = reviewTargets.length && checked < reviewTargets.length && reviewStarted ? 'partial' :
    summary.suspect ? (attempts ? 'warning' : 'suspect') : 'complete';
  state.quality={...state.quality,...summary.raw,...summary,topIds,attempts,phase,
    ...(reviewTargets.length ? {
      before:state.quality?.before || beforeReview,
      checked, changed:Object.keys(corrections).length, corrections,
      reviewReason:checked===reviewTargets.length ? 'complete' :
        rateLimited ? 'paused' : shouldStop() ? 'time-budget' : 'unverified',
    } : {}),
  };
  console.log('[reader-quality]',JSON.stringify({...state.quality,corrections:undefined,topIds:undefined,provisional:pending.size}));
}
checkpoint();

// Save updated catalog.gz (keeping >= MIN_READERS, purging unavailable >= UNAVAIL_PURGE_DAYS)
let purged = 0;
const updatedBooks = coversOnly ? catalog.books : [...books.values()]
  .filter((b) => {
    if (coverOnlyIds.has(String(b.id))) return true;
    if (!Number.isFinite(b.readers) || b.readers < MIN_READERS) {
      if(Number.isFinite(b.readers)) {
        catalog.exitsV1 ??= {};
        catalog.exitsV1[today] ??= {};
        catalog.exitsV1[today][b.id] ??= {readers:b.readers,source:'observe',at:Date.now()};
      }
      return false;
    }
    if (b.unavailConfirmed === true && (b.unavailDays || 0) >= UNAVAIL_PURGE_DAYS) {
      purged++;
      return false;
    }
    return true;
  })
  .sort((a, b) => (b.readers ?? -1) - (a.readers ?? -1) || String(a.id).localeCompare(String(b.id)));
const quarantined = updatedBooks.filter((b) => (b.unavailDays || 0) >= UNAVAIL_HIDE_DAYS).length;
const catalogChanged = !coversOnly || done > 0 || purged > 0 || scrubbedAny || updatedBooks.length !== books.size;
if (catalogChanged) {
  catalog.books = updatedBooks;
  catalog.updated = new Date().toISOString();
  writeGzJson(catalogPath, catalog);
}

const nowEnd = Date.now();
const validCovers = updatedBooks.filter((b) => bestCoverExpiryMs(b) > nowEnd).length;
const expiredCovers = updatedBooks.filter(
  (b) => (b.unavailDays || 0) < UNAVAIL_HIDE_DAYS && bestCoverExpiryMs(b) <= nowEnd
).length;
const observedTotal = state ? Object.keys(state.rows).length : coversOk;
const targetTotal = state ? state.targetsCount : queue.length;

console.log(
  JSON.stringify({
    mode: coversOnly ? 'covers-only' : 'daily',
    date: today,
    coverWindowHours,
    catalogChanged,
    rankPreObserved,
    effectiveConcurrency,
    done,
    ok: coversOnly ? coversOk : ok,
    coversOk,
    coversFailed,
    coversUpdated,
    unavail,
    quarantined,
    purged,
    transientErrs,
    observedTotal,
    targetTotal,
    coveragePct: targetTotal ? Number(((100 * observedTotal) / targetTotal).toFixed(1)) : 100,
    catalogBooks: updatedBooks.length,
    validCovers,
    expiredCovers,
    validCoverPct: updatedBooks.length
      ? Number(((100 * validCovers) / updatedBooks.length).toFixed(1))
      : 0,
    scoresSummary,
    rateLimited: rateLimited || null,
    elapsedSec: Math.round((nowEnd - startTime) / 1000),
  })
);
