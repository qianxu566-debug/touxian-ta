/**
 * One-time / on-demand local full catalog backfill sweep across:
 *   1. App SDK category & theme streams (captures platform=1 channel books + platform=2)
 *   2. App SDK special boards
 *   3. Web library 80-slice waterline sweep (updates midrange state baseline)
 *   4. Extended category ranks #1..#500
 *   5. Concurrent /api/book/info verification & catalog.gz checkpointing
 *
 * Usage:
 *   node scripts/full-backfill.mjs <catalog.gz>
 */
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  MIN_READERS,
  applyDetailToBook,
  cnDay,
  decodeLibrary,
  fetchJson,
  parseCount,
  readGzJson,
  runPool,
  writeGzJson,
} from './lib.mjs';
import { recordSlicePageSuccess } from './verify-candidates.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const catalogPath = process.argv[2] || 'catalog.gz';
const startTime = Date.now();
const today = cnDay(startTime);

const catalog = readGzJson(catalogPath);
const books = new Map((catalog.books || []).map((b) => [String(b.id), b]));
const initialCount = books.size;

catalog.supplement ??= { pending: {}, cursors: {}, sdkCursors: {}, midrange: {} };
catalog.supplement.pending ??= {};
catalog.supplement.cursors ??= {};
catalog.supplement.sdkCursors ??= {};
catalog.supplement.midrange ??= {};

const candidates = new Map();
const candidateCounts = {};
let rateLimited = '';

function addCandidate(id, source, hintScore = undefined) {
  if (typeof id !== 'string' || !/^\d{10,24}$/.test(id) || books.has(id)) return false;
  const existing = candidates.get(id);
  if (existing) {
    if (hintScore && !existing.hintScore) existing.hintScore = hintScore;
    return false;
  }
  candidates.set(id, { source, ...(hintScore ? { hintScore } : {}) });
  candidateCounts[source] = (candidateCounts[source] || 0) + 1;
  return true;
}

async function fetchTaxonomyAll() {
  const mainScopes = [];
  const themeScopes = [];
  for (const g of ['1', '0']) {
    const { data, headers } = await fetchJson(
      `https://fanqienovel.com/api/author/book/category_list/v0/?gender=${g}`
    );
    if (data.code !== 0 || !Array.isArray(data.data)) {
      throw new Error(`category_list failed gender=${g} code=${data.code}`);
    }
    const font = headers.get('x-tt-zhal') || '';
    for (const item of data.data) {
      const entry = {
        gender: g,
        channel: g === '1' ? '男频' : '女频',
        cid: String(item.category_id),
        name: decodeLibrary(item.name, font),
      };
      if (item.label === '主分类') mainScopes.push(entry);
      else if (item.label === '主题') themeScopes.push(entry);
    }
  }
  return { mainScopes, themeScopes };
}

async function sweepSdkSlice(slice, wc, maxOffset, source) {
  let belowStreak = 0;
  let pages = 0;
  let hasMore = true;
  for (let offset = 0; offset <= maxOffset; offset += 100) {
    if (rateLimited) break;
    await sleep(60);
    const q = new URLSearchParams({
      aid: 13,
      category_id: slice.cid,
      gender: slice.gender,
      creation_status: slice.status,
      offset,
      limit: 100,
      ...(wc > 0 ? { word_count: wc } : {}),
    });
    try {
      const { data } = await fetchJson(
        `https://api-lf.fanqiesdk.com/api/novel/channel/homepage/new_category/book_list/v1/?${q}`,
        { timeoutMs: 12000, retries: 2 }
      );
      const list = data?.data?.data;
      if (data?.code !== 0 || !Array.isArray(list)) break;
      pages++;
      const rawHasMore = data.data.has_more;
      hasMore = rawHasMore === true || rawHasMore === 1 || rawHasMore === '1';
      const decodedReads = [];
      for (const b of list) {
        const id = String(b?.book_id ?? '');
        const readers = /^\d+$/.test(String(b?.read_count)) ? Number(b.read_count) : null;
        if (readers != null) decodedReads.push(readers);
        const rawScore = Number(b?.score);
        const hintScore = Number.isFinite(rawScore) && rawScore > 0 && rawScore <= 10
          ? Math.round(rawScore * 10) / 10
          : undefined;
        if (readers == null || readers >= MIN_READERS) addCandidate(id, source, hintScore);
      }
      if (decodedReads.length > 0 && Math.max(...decodedReads) < MIN_READERS) belowStreak++;
      else belowStreak = 0;
      if (!list.length || !hasMore || belowStreak >= 2) {
        return { stoppedAtWaterline: true, pages };
      }
    } catch (e) {
      if (e.rateLimited) rateLimited = e.message;
      break;
    }
  }
  return { stoppedAtWaterline: !hasMore || belowStreak >= 2, pages };
}

const { mainScopes, themeScopes } = await fetchTaxonomyAll();
const mainSlices = mainScopes.flatMap((s) => [0, 1].map((status) => ({ ...s, status, key: `${s.gender}/${s.cid}/${status}` })));
const themeSlices = themeScopes.flatMap((s) => [0, 1].map((status) => ({ ...s, status, key: `${s.gender}/${s.cid}/${status}` })));
console.log(`[backfill] start books=${initialCount} mainSlices=${mainSlices.length} themeSlices=${themeSlices.length}`);

// Stage 1: App SDK Main Categories (+ word_count splits for giant slices), Themes, and Boards
let sdkPages = 0;
await runPool(
  mainSlices,
  6,
  async (slice) => {
    if (rateLimited) return;
    const res0 = await sweepSdkSlice(slice, 0, 900, 'sdk-category');
    sdkPages += res0.pages;
    if (!res0.stoppedAtWaterline && !rateLimited) {
      for (const wc of [1, 2, 3]) {
        if (rateLimited) break;
        const r = await sweepSdkSlice(slice, wc, 900, 'sdk-category');
        sdkPages += r.pages;
      }
    }
    catalog.supplement.sdkCursors[slice.key] = { offset: 0, wc: 0, completed: today, belowStreak: 0 };
  },
  { shouldStop: () => Boolean(rateLimited) }
);
console.log(`[stage 1a sdk-main] pages=${sdkPages} candidates=${candidates.size}`);

let themePages = 0;
await runPool(
  themeSlices,
  6,
  async (slice) => {
    if (rateLimited) return;
    const r = await sweepSdkSlice(slice, 0, 500, 'sdk-theme');
    themePages += r.pages;
  },
  { shouldStop: () => Boolean(rateLimited) }
);
console.log(`[stage 1b sdk-theme] pages=${themePages} candidates=${candidates.size}`);

const sdkBoardJobs = [10, 12, 13, 15, 17].flatMap((side) =>
  [1, 0].flatMap((type) => [0, 30].map((offset) => ({ side, type, offset })))
);
await runPool(
  sdkBoardJobs,
  4,
  async ({ side, type, offset }) => {
    if (rateLimited) return;
    await sleep(60);
    try {
      const { data } = await fetchJson(
        `https://api-lf.fanqiesdk.com/api/novel/channel/homepage/rank/rank_list/v2/?aid=13&limit=30&offset=${offset}&side_type=${side}&type=${type}`,
        { timeoutMs: 10000, retries: 1 }
      );
      const list = data?.data?.result || [];
      for (const b of list) {
        const id = String(b?.book_id ?? '');
        const readers = /^\d+$/.test(String(b?.read_count)) ? Number(b.read_count) : null;
        const rawScore = Number(b?.score);
        const hintScore = Number.isFinite(rawScore) && rawScore > 0 && rawScore <= 10
          ? Math.round(rawScore * 10) / 10
          : undefined;
        if (readers == null || readers >= MIN_READERS) addCandidate(id, 'sdk-board', hintScore);
      }
    } catch (e) {
      if (e.rateLimited) rateLimited = e.message;
    }
  },
  { shouldStop: () => Boolean(rateLimited) }
);
console.log(`[stage 1c sdk-boards] candidates=${candidates.size}`);

// Stage 2: Web Library 80-Slice Waterline Sweep
let webPages = 0;
let webSlicesDone = 0;
await runPool(
  mainSlices,
  6,
  async (slice) => {
    if (rateLimited) return;
    let belowStreak = 0;
    let sliceErrors = 0;
    let lastSig = '';
    for (let pg = 0; pg < 220; pg++) {
      if (rateLimited) break;
      await sleep(80);
      try {
        const q = new URLSearchParams({
          page_count: 18,
          page_index: pg,
          gender: slice.gender,
          category_id: slice.cid,
          creation_status: slice.status,
          word_count: -1,
          book_type: -1,
          sort: 0,
        });
        const { data, headers } = await fetchJson(
          `https://fanqienovel.com/api/author/library/book_list/v0/?${q}`,
          { timeoutMs: 12000, retries: 2 }
        );
        if (data.code === -100) break;
        if (data.code !== 0 || !Array.isArray(data.data?.book_list)) throw new Error(`code=${data.code}`);
        const rows = data.data.book_list;
        if (!rows.length) {
          if (pg > 0) {
            catalog.supplement.midrange[slice.key] ??= { deepest: pg - 1, pages: {} };
            catalog.supplement.midrange[slice.key].deepest = pg - 1;
          }
          catalog.supplement.cursors[slice.key] = { next: 0, day: today, completed: today, signature: '', belowStreak: 0 };
          break;
        }
        const sig = rows.map((r) => r.book_id).join(',');
        if (sig === lastSig) break;
        lastSig = sig;
        webPages++;
        const font = headers.get('x-tt-zhal') || '';
        let maxReaders = -1;
        for (const b of rows) {
          const readers = parseCount(decodeLibrary(b.read_count, font));
          if (readers !== null && readers > maxReaders) maxReaders = readers;
          if (readers == null || readers >= MIN_READERS) addCandidate(String(b.book_id), 'web-backfill');
        }
        if (maxReaders >= 0 && maxReaders < MIN_READERS) belowStreak++;
        else belowStreak = 0;
        const hasMoreEffective = Boolean(data.data.has_more) && belowStreak < 2;
        recordSlicePageSuccess(catalog, slice, pg, today, { hasMore: hasMoreEffective, signature: sig });
        if (!hasMoreEffective) {
          catalog.supplement.cursors[slice.key] = { next: 0, day: today, completed: today, signature: '', belowStreak: 0 };
          break;
        }
      } catch (e) {
        if (e.rateLimited) {
          rateLimited = e.message;
          break;
        }
        sliceErrors++;
        if (sliceErrors >= 4) break;
      }
    }
    webSlicesDone++;
    if (webSlicesDone % 20 === 0 || webSlicesDone === mainSlices.length) {
      console.log(`[stage 2 web-library] slices=${webSlicesDone}/${mainSlices.length} pages=${webPages} candidates=${candidates.size}`);
    }
  },
  { shouldStop: () => Boolean(rateLimited) }
);

// Stage 3: Extended Official Ranks #1..#500
const scopesList = JSON.parse(fs.readFileSync(path.join(HERE, 'scopes.json'), 'utf8').replace(/^\uFEFF/, ''));
const rankLanes = scopesList.flatMap(([gender, cid]) => [2, 1].map((mold) => ({ gender, cid, mold })));
let rankPages = 0;
await runPool(
  rankLanes,
  5,
  async (lane) => {
    if (rateLimited) return;
    let version = '';
    let lastSig = '';
    for (let offset = 0; offset < 500; offset += 100) {
      if (rateLimited) break;
      await sleep(80);
      try {
        const q = new URLSearchParams({
          app_id: 2503,
          rank_list_type: 3,
          offset,
          limit: 100,
          category_id: lane.cid,
          gender: lane.gender,
          rankMold: lane.mold,
          rank_version: version,
        });
        const { data } = await fetchJson(`https://fanqienovel.com/api/rank/category/list?${q}`, { timeoutMs: 12000, retries: 2 });
        if (data.code !== 0) break;
        const rows = data.data?.book_list || [];
        if (!rows.length) break;
        const sig = rows.map((r) => r.bookId).join(',');
        if (sig === lastSig) break;
        lastSig = sig;
        version = data.data.rankVersion || version;
        rankPages++;
        for (const r of rows) {
          const readers = /^\d+$/.test(String(r.read_count)) ? Number(r.read_count) : null;
          if (readers == null || readers >= MIN_READERS) addCandidate(String(r.bookId), 'rank-backfill');
        }
        if (rows.length < 100) break;
      } catch (e) {
        if (e.rateLimited) rateLimited = e.message;
        break;
      }
    }
  },
  { shouldStop: () => Boolean(rateLimited) }
);
console.log(`[stage 3 ranks] pages=${rankPages} totalCandidates=${candidates.size}`);

// Stage 4: Concurrent Detail Verification & Checkpointing
const queue = [...candidates.entries()].filter(([id]) => !books.has(id));
const addedBySource = {};
let checked = 0;
let added = 0;
let below = 0;
let failed = 0;

function saveCatalog() {
  const kept = [...books.values()]
    .filter((b) => Number.isFinite(b.readers) && b.readers >= MIN_READERS)
    .sort((a, b) => (b.readers ?? -1) - (a.readers ?? -1) || String(a.id).localeCompare(String(b.id)));
  catalog.books = kept;
  catalog.updated = new Date().toISOString();
  writeGzJson(catalogPath, catalog);
  return kept.length;
}

await runPool(
  queue,
  5,
  async ([id, meta]) => {
    if (rateLimited) return;
    await sleep(120);
    try {
      const { data } = await fetchJson(`https://fanqienovel.com/api/book/info?bookId=${id}`, { timeoutMs: 12000, retries: 2 });
      const detail = data?.data;
      if (data?.code !== 0 || String(detail?.bookId) !== id || !String(detail.bookName || '').trim() ||
          detail.readCount == null || !/^\d+$/.test(String(detail.readCount)) ||
          !Number.isSafeInteger(Number(detail.readCount))) {
        failed++;
      } else if (Number(detail.readCount) < MIN_READERS) {
        below++;
      } else {
        const now = Date.now();
        const book = { id, detailVerifiedDay: today, discoveredVia: meta.source };
        applyDetailToBook(book, detail, new Date(now).toISOString(), now);
        if (meta.hintScore && !book.score) book.score = meta.hintScore;
        books.set(id, book);
        delete catalog.supplement.pending[id];
        added++;
        addedBySource[meta.source] = (addedBySource[meta.source] || 0) + 1;
      }
    } catch (e) {
      if (e.rateLimited) rateLimited = e.message;
      else failed++;
    }
    checked++;
    if (checked % 1000 === 0) {
      saveCatalog();
      console.log(`[stage 4 verify] checked=${checked}/${queue.length} added=${added} below=${below} failed=${failed}`);
    }
  },
  { shouldStop: () => Boolean(rateLimited) }
);

const finalCount = saveCatalog();
console.log(JSON.stringify({
  mode: 'full-backfill',
  date: today,
  before: initialCount,
  after: finalCount,
  netAdded: finalCount - initialCount,
  candidateCounts,
  totalQueued: queue.length,
  checked,
  added,
  addedBySource,
  below,
  failed,
  rateLimited: rateLimited || null,
  elapsedSec: Math.round((Date.now() - startTime) / 1000),
}, null, 2));
