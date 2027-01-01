import { recordExitAuditResult } from './audit-exits.mjs';
import { recordPhase } from './run-health.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { MIN_READERS, applyDetailToBook, cnDay, decodeLibrary, detailReaderCount, fetchJson, parseCount, updateCoverUrl } from './lib.mjs';

export const PILOT_CATEGORIES = new Set(['261', '748']); // Retained for compatibility
export const DEFAULT_LIMITS = {
  pageLimit: 460,
  sdkPageLimit: 120,
  sdkSliceLimit: 10,
  deepPageLimit: 180,
  deepSliceLimit: 10,
  midrangePageLimit: 160,
  checkLimit: 500,
  requestLimit: 1200,
  budgetMs: 600_000,
  delayMs: 180,
};

// ~2,186 tracked pages / 7 days = 313/day before the other scans refresh
// overlapping pages. Leave headroom to pay down overdue pages, not a minimum.
export const scheduledLimits = {
  sdkPageLimit:120, deepPageLimit:50, midrangePageLimit:360, pageLimit:530,
  delayMs:220, budgetMs:900_000, midReserveMs:360_000, midReserveRequests:360,
};

const MIDRANGE_START_PAGE = 3; // 0-based page_index for Page 4 (1-based)
const MIDRANGE_DUE_DAYS = 7;

const reported = JSON.parse(fs.readFileSync(new URL('./reported-books.json', import.meta.url), 'utf8'));
const dayMs = 86_400_000;

function dayDiff(fromDay, toDay) {
  if (typeof fromDay !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(fromDay)) return Infinity;
  const fromMs = Date.parse(`${fromDay}T00:00:00Z`);
  const toMs = Date.parse(`${toDay}T00:00:00Z`);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || new Date(fromMs).toISOString().slice(0, 10) !== fromDay) return Infinity;
  return Math.floor((toMs - fromMs) / dayMs);
}

function signatureHash(signature) {
  return crypto.createHash('sha1').update(signature).digest('hex').slice(0, 16);
}

function ensureSupplementState(catalog, today) {
  const state = (catalog.supplement ??= { pending: {}, cursors: {}, sdkCursors: {}, midrange: {} });
  state.pending ??= {};
  state.cursors ??= {};
  state.sdkCursors ??= {};
  state.midrange ??= {};
  if (state.date !== today || !state.midrangeNewDueBySlice) {
    const newDueBySlice = {};
    for (const [key, sliceState] of Object.entries(state.midrange)) {
      let count = 0;
      for (const [page, lastDay] of Object.entries(sliceState.pages ?? {})) {
        const index = Number(page);
        if (Number.isInteger(index) && index >= MIDRANGE_START_PAGE && index <= sliceState.deepest &&
            dayDiff(lastDay, today) === MIDRANGE_DUE_DAYS) count++;
      }
      if (count) newDueBySlice[key] = count;
    }
    state.midrangeNewDueBySlice = newDueBySlice;
  }
  if (state.date !== today) {
    Object.assign(state, {
      date: today,
      requests: 0,
      pages: 0,
      sdkPages: 0,
      deepPages: 0,
      deepBySlice: {},
      midrangePages: 0,
      checks: 0,
      exitChecks: 0,
      elapsedMs: 0,
      todaySignatures: {},
    });
  } else {
    state.requests ??= 0;
    state.pages ??= 0;
    state.sdkPages ??= 0;
    state.deepPages ??= state.pages;
    state.deepBySlice ??= {};
    state.midrangePages ??= 0;
    state.checks ??= 0;
    state.exitChecks ??= 0;
    state.elapsedMs ??= 0;
    state.todaySignatures ??= {};
  }
  return state;
}

function ensureMidrangeSlice(state, key) {
  if (!state.midrange[key]) {
    const cursor = state.cursors?.[key];
    // Legacy snapshots only stored the next deep-scan cursor; infer deepest scanned page when > Page 4.
    const deepest = cursor && Number.isInteger(cursor.next) && cursor.next > MIDRANGE_START_PAGE
      ? cursor.next - 1
      : -1;
    state.midrange[key] = { deepest, pages: {} };
  }
  const sliceState = state.midrange[key];
  sliceState.deepest ??= -1;
  sliceState.pages ??= {};
  return sliceState;
}

/**
 * Record a valid library list page read for an official category slice (regular, deep, and midrange scans).
 * Rejects same-day duplicate signatures across distinct pages so malformed/repeated pages stay due.
 */
export function recordSlicePageSuccess(catalog, slice, pageIndex, day = cnDay(), { hasMore = true, signature = '' } = {}) {
  const cid = String(slice?.cid ?? '');
  const gender = String(slice?.gender ?? '');
  const status = slice?.status;
  if (!/^\d+$/.test(cid) || !/^\d+$/.test(gender) || (status !== 0 && status !== 1) || !Number.isInteger(pageIndex) || pageIndex < 0) {
    return false;
  }
  const key = `${gender}/${cid}/${status}`;
  const state = ensureSupplementState(catalog, day);
  const sliceState = ensureMidrangeSlice(state, key);
  if (signature) {
    const sigHash = signatureHash(signature);
    const sliceSigs = (state.todaySignatures[key] ??= {});
    if (sliceSigs[sigHash] !== undefined && sliceSigs[sigHash] !== pageIndex) return false;
    sliceSigs[sigHash] = pageIndex;
  }
  if (pageIndex >= MIDRANGE_START_PAGE) sliceState.pages[pageIndex] = day;
  if (hasMore === false) sliceState.deepest = pageIndex;
  else if (pageIndex > sliceState.deepest) sliceState.deepest = pageIndex;
  return true;
}

function parseListResponse(res, state, key, pageIndex) {
  const data = res?.data;
  const headers = res?.headers;
  const rows = data?.data?.book_list;
  if (data?.code !== 0 || !data?.data || !Array.isArray(rows)) {
    return { ok: false, reason: 'bad-payload', hasMore: true };
  }
  const rawHasMore = data.data.has_more;
  if (typeof rawHasMore !== 'boolean' && rawHasMore !== 0 && rawHasMore !== 1) {
    return { ok: false, reason: 'bad-has-more', hasMore: true };
  }
  const hasMore = Boolean(rawHasMore);
  if (!rows.length) return { ok: false, reason: 'empty', hasMore };

  const font = headers?.get?.('x-tt-zhal') || '';
  const seenIds = new Set();
  const parsedRows = [];
  for (const row of rows) {
    const id = row?.book_id;
    if (typeof id !== 'string' || !/^\d{10,24}$/.test(id) || seenIds.has(id)) {
      return { ok: false, reason: 'bad-row', hasMore };
    }
    seenIds.add(id);
    let readers = null;
    try {
      readers = parseCount(decodeLibrary(row.read_count, font));
    } catch (e) {
      return { ok: false, reason: e.message || 'decode-error', hasMore };
    }
    parsedRows.push({ id, readers });
  }
  const signature = parsedRows.map((r) => r.id).join(',');
  const sigHash = signatureHash(signature);
  const prevPage = state.todaySignatures[key]?.[sigHash];
  if (prevPage !== undefined && prevPage !== pageIndex) {
    return { ok: false, reason: 'duplicate-page', hasMore, signature };
  }
  return { ok: true, hasMore, signature, rows: parsedRows };
}

// Known overdue pages use last-success age across all categories. Undated
// pages use a separate rotation so legacy cursors cannot starve known work.
export function orderDue(rows, offset = 0) {
  const keys = [...new Set(rows.map(({key}) => key))];
  const start = keys.length ? ((offset % keys.length) + keys.length) % keys.length : 0;
  const ranks = new Map(keys.map((key, index) => [key, (index + keys.length - start) % keys.length]));
  function rotateSlices(group) {
    const byKey = new Map();
    for (const row of group) {
      if (!byKey.has(row.key)) byKey.set(row.key, []);
      byKey.get(row.key).push(row);
    }
    const groups = [...byKey.keys()].sort((a, b) => ranks.get(a) - ranks.get(b))
      .map(key => byKey.get(key).sort((a, b) => a.page - b.page));
    const ordered = [];
    const longest = Math.max(0, ...groups.map(rows => rows.length));
    for (let i = 0; i < longest; i++) {
      for (const rows of groups) if (rows[i]) ordered.push(rows[i]);
    }
    return ordered;
  }
  const byAge = new Map();
  for (const row of rows) {
    if (!Number.isFinite(row.age) || row.age < MIDRANGE_DUE_DAYS) continue;
    if (!byAge.has(row.age)) byAge.set(row.age, []);
    byAge.get(row.age).push(row);
  }
  const known = [...byAge.keys()].sort((a, b) => b - a).flatMap(age => rotateSlices(byAge.get(age)));
  const undated = rotateSlices(rows.filter(row => row.age === null));
  const ordered = [];
  for (let i = 0; i < Math.max(known.length, undated.length); i++) {
    if (known[i]) ordered.push(known[i]);
    if (undated[i]) ordered.push(undated[i]);
  }
  return ordered;
}

export async function supplementCatalog(catalog, books, hotIds, taxonomy, options = {}) {
  const { request = fetchJson, clock = Date.now, limits = {}, sdkEnabled = request === fetchJson } = options;
  const lim = {
    ...DEFAULT_LIMITS,
    delayMs: request === fetchJson ? DEFAULT_LIMITS.delayMs : 0,
    ...limits,
  };
  const startedAt = clock();
  const today = cnDay(startedAt);
  const state = ensureSupplementState(catalog, today);
  const phases = options.phases ?? ['sdk','rotation','midrange'];
  const isolatedMid = phases.length === 1 && phases[0] === 'midrange';
  const isolatedRotation = phases.length === 1 && phases[0] === 'rotation';
  // Hold part of the shared daily budget back for the later slots.
  const reserveMid = !phases.includes('midrange') && !catalog.healthV1?.[today]?.midrange;
  const reserveRotation = !phases.includes('rotation') && !catalog.healthV1?.[today]?.rotation;
  lim.requestLimit -= (reserveMid ? (lim.midReserveRequests ?? 100) : 0) + (reserveRotation ? 50 : 0);
  const deadline = startedAt + lim.budgetMs - (state.elapsedMs ?? 0)
    - (reserveMid ? (lim.midReserveMs ?? 120000) : 0) - (reserveRotation ? 60000 : 0);
  const attempts = {sdk:0, rotation:0, midrange:0};
  const stats = {};
  const runSlice = {};
  let pause = false;

  const tally = (source) => (stats[source] ??= { requests: 0, found: 0, added: 0, below: 0, retry: 0 });
  const available = () => !pause && state.requests < lim.requestLimit &&
    clock() < deadline - 1000 && cnDay(clock()) === today;
  const get = async (url, source, sliceKey = '') => {
    if (lim.delayMs > 0) await sleep(lim.delayMs);
    if (!available()) throw new Error('supplement budget exhausted');
    state.requests++;
    tally(source).requests++;
    if (sliceKey && runSlice[sliceKey]) {
      runSlice[sliceKey].requests++;
      if (source === 'midrange') runSlice[sliceKey].midrangeRequests++;
    }
    try {
      return await request(url, { retries: 0, timeoutMs: Math.min(8000, deadline - clock()) });
    } catch (e) {
      if (e.rateLimited) pause = true;
      throw e;
    }
  };
  const enqueue = (id, source, readers, sliceKey = '', hintScore = undefined) => {
    if (typeof id !== 'string' || !/^\d{10,24}$/.test(id) || books.has(id)) return;
    const existing = state.pending[id];
    if (existing) {
      if (hintScore && !existing.hintScore) existing.hintScore = hintScore;
      if (existing.result === 'below' && readers >= MIN_READERS && existing.lastCheck < today) existing.nextCheck = today;
      return;
    }
    state.pending[id] = {
      source,
      ...(sliceKey ? { slice: sliceKey } : {}),
      ...(hintScore ? { hintScore } : {}),
      foundAt: today,
      nextCheck: today,
    };
    tally(source).found++;
  };

  for (const link of reported) {
    const match = /^https:\/\/fanqienovel\.com\/page\/(\d{10,24})$/.exec(link);
    if (match) enqueue(match[1], 'reported');
  }
  for (const id of hotIds) enqueue(id, 'hot');
  for (const [id, { readers, score }] of options.sdkBoardCandidates ?? []) {
    enqueue(id, 'sdk-board', readers, '', score);
  }
  const audits = catalog.exitAudit?.byId || {};
  const isAudit = id => ['pending','retry'].includes(audits[id]?.status);
  const isHistorical = id => isAudit(id) || state.pending[id]?.source === 'exit-audit';
  for (const id of Object.keys(state.pending)) {
    if (books.has(id) && !isAudit(id)) delete state.pending[id];
  }

  const slices = (taxonomy || [])
    .filter((scope) => /^\d+$/.test(String(scope?.cid ?? '')) && /^\d+$/.test(String(scope?.gender ?? '')))
    .flatMap((scope) => [0, 1].map((status) => ({
      ...scope,
      gender: String(scope.gender),
      cid: String(scope.cid),
      status,
      key: `${scope.gender}/${scope.cid}/${status}`,
    })));

  // Upgrade legacy cursors into midrange state before deep rotation advances cursor.next.
  for (const slice of slices) {
    ensureMidrangeSlice(state, slice.key);
    runSlice[slice.key] = {
      sdkPages: 0,
      deepOkPages: 0,
      midrangeOkPages: 0,
      requests: 0,
      midrangeRequests: 0,
      added: 0,
      midrangeAdded: 0,
    };
  }

  const getDueIds = () => {
    let exitBudget=100-state.exitChecks;
    return Object.keys(state.pending)
    .filter((id) => state.pending[id].nextCheck <= today)
    .sort((a, b) => {
      const left = state.pending[a];
      const right = state.pending[b];
      return (left.source !== 'reported') - (right.source !== 'reported') ||
        (isAudit(b) - isAudit(a)) || left.nextCheck.localeCompare(right.nextCheck) ||
        left.foundAt.localeCompare(right.foundAt);
    }).filter(id=>!isHistorical(id) || exitBudget-- > 0);
  };

  const verifyDueCandidates = async () => {
    for (const id of getDueIds()) {
      if (!available() || state.checks >= lim.checkLimit) break;
      const item = state.pending[id];
      const sourceStats = tally(item.source);
      state.checks++;
      const audit = isAudit(id);
      if (isHistorical(id)) state.exitChecks++;
      item.lastCheck = today;
      item.nextCheck = cnDay(clock() + dayMs);
      try {
        const { data } = await get(`https://fanqienovel.com/api/book/info?bookId=${id}`, item.source, item.slice || '');
        if (cnDay(clock()) !== today) break;
        const detail = data?.data;
        const readers = detailReaderCount(detail, id);
        if (audit && data?.code === -1 && available()) {
          const {data:visibility} = await get(
            'https://api.fanqiesdk.com/api/novel/book/page/data/v1/?device_platform=android&aid=13&book_id=' + id,
            item.source);
          if (cnDay(clock()) !== today) break;
          const visibilityId = visibility?.data?.book_id ?? visibility?.data?.bookId;
          if (visibility?.code === 0 && visibility.data?.visibility_status === 0 &&
              (visibilityId == null || String(visibilityId) === id)) {
            recordExitAuditResult(catalog,id,{day:today,status:'unavailable'});
            delete state.pending[id];
            continue;
          }
        }
        const existingBook = books.get(id);
        if (data?.code !== 0 || readers === null || (!existingBook && readers >= MIN_READERS && !String(detail.bookName || '').trim())) {
          throw new Error('detail not verified');
        }
        if (readers < MIN_READERS) {
          item.result = 'below';
          if (audit) {
            recordExitAuditResult(catalog,id,{day:today,status:'below',count:readers});
            if (item.source === 'exit-audit' || existingBook) delete state.pending[id];
            else item.nextCheck = cnDay(clock() + 7 * dayMs);
          } else {
            item.nextCheck = cnDay(clock() + 7 * dayMs);
          }
          sourceStats.below++;
          continue;
        }
        if (existingBook) {
          if (audit) recordExitAuditResult(catalog,id,{day:today,status:'recovered',count:readers});
          delete state.pending[id];
          continue;
        }
        const now = clock();
        const book = { id, discoveredVia: item.source };
        applyDetailToBook(book, detail, new Date(now).toISOString(), now);
        if (item.hintScore && !book.score) book.score = item.hintScore;
        books.set(id, book);
        if (audit) recordExitAuditResult(catalog,id,{day:today,status:'recovered',count:readers,restored:true});
        delete state.pending[id];
        sourceStats.added++;
        if (item.slice && runSlice[item.slice]) {
          runSlice[item.slice].added++;
          if (item.source === 'midrange') runSlice[item.slice].midrangeAdded++;
        }
      } catch {
        if (cnDay(clock()) !== today) break;
        if (audit) recordExitAuditResult(catalog,id,{day:today,status:'retry'});
        item.result = 'retry';
        sourceStats.retry++;
      }
    }
  };

  // Pass 1: Clear any existing due candidate backlog before spending list budget.
  if (!isolatedMid && !isolatedRotation) await verifyDueCandidates();

  // Stage A: App SDK Category Cruise (captures platform=1 third-party/channel books omitted from Web library).
  if (phases.includes('sdk') && sdkEnabled && slices.length && available() && state.pages < lim.pageLimit && state.sdkPages < lim.sdkPageLimit) {
    const start = (state.sdkSliceOffset ?? 0) % slices.length;
    for (let i = 0; i < slices.length && available() && state.pages < lim.pageLimit && state.sdkPages < lim.sdkPageLimit; i++) {
      const slice = slices[(start + i) % slices.length];
      const { gender, cid, status, key } = slice;
      state.sdkSliceOffset = (start + i + 1) % slices.length;
      const sdkCursor = (state.sdkCursors[key] ??= { offset: 0, wc: 0, belowStreak: 0 });
      if (sdkCursor.completed === today) continue;
      for (let count = 0; count < lim.sdkSliceLimit && available() && state.pages < lim.pageLimit && state.sdkPages < lim.sdkPageLimit; count++) {
        const offset = sdkCursor.offset ?? 0;
        const wc = sdkCursor.wc ?? 0;
        const query = new URLSearchParams({
          aid: 13,
          category_id: cid,
          gender,
          creation_status: status,
          offset,
          limit: 100,
          ...(wc > 0 ? { word_count: wc } : {}),
        });
        state.pages++;
        state.sdkPages++; attempts.sdk++;
        try {
          const res = await get(
            `https://api-lf.fanqiesdk.com/api/novel/channel/homepage/new_category/book_list/v1/?${query}`,
            'sdk-category',
            key
          );
          const payload = res?.data;
          const list = payload?.data?.data;
          if (payload?.code !== 0 || !Array.isArray(list)) break;
          const rawHasMore = payload.data.has_more;
          const hasMore = rawHasMore === true || rawHasMore === 1 || rawHasMore === '1';
          const decodedReads = [];
          for (const b of list) {
            const id = String(b?.book_id ?? '');
            if (!/^\d{10,24}$/.test(id)) continue;
            const readers = /^\d+$/.test(String(b?.read_count)) ? Number(b.read_count) : null;
            if (readers != null) decodedReads.push(readers);
            const rawScore = Number(b?.score);
            const hintScore = Number.isFinite(rawScore) && rawScore > 0 && rawScore <= 10
              ? Math.round(rawScore * 10) / 10
              : undefined;
            if (books.has(id)) {
              const existing = books.get(id);
              if (b?.thumb_url) updateCoverUrl(existing, b.thumb_url, clock());
              if (hintScore && !existing.score) existing.score = hintScore;
            } else if (readers == null || readers >= MIN_READERS) {
              enqueue(id, 'sdk-category', readers, key, hintScore);
            }
          }
          runSlice[key].sdkPages++;
          if (decodedReads.length > 0 && Math.max(...decodedReads) < MIN_READERS) {
            sdkCursor.belowStreak = (sdkCursor.belowStreak ?? 0) + 1;
          } else {
            sdkCursor.belowStreak = 0;
          }
          const nextOffset = offset + 100;
          if (!list.length || !hasMore || sdkCursor.belowStreak >= 2) {
            Object.assign(sdkCursor, { offset: 0, wc: 0, completed: today, belowStreak: 0 });
            break;
          }
          if (nextOffset >= 1000) {
            if (wc < 3) {
              Object.assign(sdkCursor, { offset: 0, wc: wc + 1, belowStreak: 0 });
            } else {
              Object.assign(sdkCursor, { offset: 0, wc: 0, completed: today, belowStreak: 0 });
              break;
            }
          } else {
            sdkCursor.offset = nextOffset;
          }
        } catch (e) {
          console.log(`[supplement-sdk] slice=${key} offset=${offset} ${e.message}`);
          break;
        }
      }
    }
  }

  // Stage B: Web Library deep rotation crawl (all slices, stops at 8,000-reader waterline).
  let webEmptyStreak = 0;
  if (phases.includes('rotation') && slices.length && available() && state.pages < lim.pageLimit && state.deepPages < lim.deepPageLimit) {
    const start = (state.sliceOffset ?? 0) % slices.length;
    for (let i = 0; i < slices.length && available() && state.pages < lim.pageLimit && state.deepPages < lim.deepPageLimit && webEmptyStreak < 5; i++) {
      const slice = slices[(start + i) % slices.length];
      const { gender, cid, status, key } = slice;
      state.sliceOffset = (start + i + 1) % slices.length;
      const cursor = (state.cursors[key] ??= { next: MIDRANGE_START_PAGE });
      if (cursor.completed === today) continue;
      const first = cursor.next;
      // Revisit one page across day boundaries to catch small changes in hot order (counts toward deep budget).
      let page = cursor.day && cursor.day !== today && first > 0 ? first - 1 : first;
      for (
        let count = 0;
        (state.deepBySlice[key] ?? 0) < lim.deepSliceLimit &&
          available() &&
          state.pages < lim.pageLimit &&
          state.deepPages < lim.deepPageLimit &&
          webEmptyStreak < 5;
        count++, page++
      ) {
        const query = new URLSearchParams({
          page_count: 18, page_index: page, gender, category_id: cid, creation_status: status,
          word_count: -1, book_type: -1, sort: 0,
        });
        state.pages++;
        state.deepPages++; attempts.rotation++;
        state.deepBySlice[key] = (state.deepBySlice[key] ?? 0) + 1;
        try {
          const res = await get(`https://fanqienovel.com/api/author/library/book_list/v0/?${query}`, 'rotation', key);
          webEmptyStreak = 0;
          const parsed = parseListResponse(res, state, key, page);
          if (!parsed.ok) {
            if (parsed.reason === 'empty' && count > 0 && parsed.hasMore === false && page > 0) {
              ensureMidrangeSlice(state, key).deepest = page - 1;
              Object.assign(cursor, { next: 0, completed: today, signature: '', belowStreak: 0 });
            }
            break;
          }
          if (page === cursor.next && parsed.signature && parsed.signature === cursor.signature) break;
          const decodedReads = parsed.rows.map((r) => r.readers).filter((n) => Number.isFinite(n));
          if (decodedReads.length > 0 && Math.max(...decodedReads) < MIN_READERS) {
            cursor.belowStreak = (cursor.belowStreak ?? 0) + 1;
          } else {
            cursor.belowStreak = 0;
          }
          const reachedEnd = !parsed.hasMore || cursor.belowStreak >= 2;
          for (const row of parsed.rows) {
            if (row.readers == null || row.readers >= MIN_READERS) enqueue(row.id, 'rotation', row.readers, key);
          }
          recordSlicePageSuccess(catalog, slice, page, today, {
            hasMore: !reachedEnd,
            signature: parsed.signature,
          });
          cursor.day = today;
          runSlice[key].deepOkPages++;
          if (reachedEnd) {
            Object.assign(cursor, { next: 0, completed: today, signature: '', belowStreak: 0 });
            break;
          }
          Object.assign(cursor, { next: page + 1, signature: parsed.signature });
        } catch (e) {
          console.log(`[supplement] slice=${key} page=${page} ${e.message}`);
          if (String(e.message || '').includes('空响应')) {
            webEmptyStreak++;
            if (webEmptyStreak >= 5) {
              console.log('[supplement] web list empty-body streak -> stop web rotation early');
              break;
            }
            if (request === fetchJson) await sleep(3000);
          } else {
            webEmptyStreak = 0;
          }
          break;
        }
      }
    }
  }

  // Pass 2: Verify due candidates queued by SDK & deep rotation before starting midrange rescan.
  if (!isolatedMid) await verifyDueCandidates();

  // Stage C: Midrange rescan (Pages 4..deepest due >= 7d, round-robin across all slices).
  if (phases.includes('midrange') && slices.length && (isolatedMid || getDueIds().length === 0) && webEmptyStreak < 5) {
    const offset = (state.midrangeOffset ?? 0) % slices.length;
    const sliceByKey = new Map(slices.map((slice, idx) => [slice.key, {slice, idx}]));
    const rows = [];
    for (let i = 0; i < slices.length; i++) {
      const {key} = slices[(offset + i) % slices.length];
      const sliceState = ensureMidrangeSlice(state, key);
      for (let page = MIDRANGE_START_PAGE; page <= sliceState.deepest; page++) {
        const elapsed = dayDiff(sliceState.pages[page], today);
        rows.push({key, page, age: Number.isFinite(elapsed) ? elapsed : null});
      }
    }
    // Each candidate occurs once, including errors. A newly observed last
    // page can shrink a slice, so check its current depth before using a row.
    for (const {key, page} of orderDue(rows)) {
      if (!(available() && state.pages < lim.pageLimit && state.midrangePages < lim.midrangePageLimit && webEmptyStreak < 5)) break;
      const dueNow = getDueIds().length;
      if (!isolatedMid && state.checks + dueNow >= lim.checkLimit) break;
      if (!isolatedMid && dueNow > 0 && clock() + Math.min(60_000, dueNow * 1000 + 2000) >= deadline) break;

      if (page > state.midrange[key].deepest) continue;
      const {idx, slice} = sliceByKey.get(key);
      const {gender, cid, status} = slice;
      const query = new URLSearchParams({
        page_count: 18, page_index: page, gender, category_id: cid, creation_status: status,
        word_count: -1, book_type: -1, sort: 0,
      });
      state.pages++;
      state.midrangePages++; attempts.midrange++;
      try {
        const res = await get(`https://fanqienovel.com/api/author/library/book_list/v0/?${query}`, 'midrange', key);
        if (cnDay(clock()) !== today) break;
        webEmptyStreak = 0;
        const parsed = parseListResponse(res, state, key, page);
        if (!parsed.ok) {
          console.log(`[supplement-midrange] slice=${key} page=${page} skipped=${parsed.reason}`);
          state.midrangeOffset = (idx + 1) % slices.length;
          continue;
        }
        state.midrangeOffset = (idx + 1) % slices.length;
        for (const row of parsed.rows) {
          if (row.readers == null || row.readers >= MIN_READERS) enqueue(row.id, 'midrange', row.readers, key);
        }
        recordSlicePageSuccess(catalog, slice, page, today, {
          hasMore: parsed.hasMore,
          signature: parsed.signature,
        });
        runSlice[key].midrangeOkPages++;
      } catch (e) {
        console.log(`[supplement-midrange] slice=${key} page=${page} ${e.message}`);
        if (e.rateLimited) {
          state.midrangeOffset = idx;
          break;
        }
        if (String(e.message || '').includes('空响应')) {
          webEmptyStreak++;
          if (webEmptyStreak >= 5) {
            console.log('[supplement-midrange] web list empty-body streak -> stop midrange early');
            state.midrangeOffset = idx;
            break;
          }
          if (request === fetchJson) await sleep(3000);
        } else {
          webEmptyStreak = 0;
        }
        state.midrangeOffset = (idx + 1) % slices.length;
      }
    }
  }

  // Pass 3: Verify candidates discovered during midrange rescan.
  await verifyDueCandidates();

  const sliceSummary = {};
  for (const slice of slices) {
    const sliceState = ensureMidrangeSlice(state, slice.key);
    let duePages = 0;
    let unknownPages = 0;
    let oldestKnownDays = null;
    for (let pg = MIDRANGE_START_PAGE; pg <= sliceState.deepest; pg++) {
      const lastDay = sliceState.pages[pg];
      const elapsed = dayDiff(lastDay, today);
      if (!Number.isFinite(elapsed)) {
        duePages++;
        unknownPages++;
        continue;
      }
      const age = Math.max(0, elapsed);
      if (age >= MIDRANGE_DUE_DAYS) duePages++;
      if (oldestKnownDays === null || age > oldestKnownDays) oldestKnownDays = age;
    }
    const rs = runSlice[slice.key];
    sliceSummary[slice.key] = {
      deepestPage: sliceState.deepest >= MIDRANGE_START_PAGE ? sliceState.deepest + 1 : 0,
      sdkPages: rs.sdkPages,
      okPages: rs.midrangeOkPages + rs.deepOkPages,
      midrangeOkPages: rs.midrangeOkPages,
      deepOkPages: rs.deepOkPages,
      duePages,
      unknownPages,
      oldestUnscannedDays: unknownPages > 0 ? 'unknown' : oldestKnownDays,
      oldestKnownDays,
      maxOverdueDays: oldestKnownDays != null ? Math.max(0, oldestKnownDays - MIDRANGE_DUE_DAYS) : null,
      requests: rs.requests,
      midrangeRequests: rs.midrangeRequests,
      added: rs.added,
      midrangeAdded: rs.midrangeAdded,
    };
  }

  state.elapsedMs = (state.elapsedMs ?? 0) + clock() - startedAt;
  const summary = {
    mode: 'catalog-supplement',
    date: today,
    requests: state.requests,
    pages: state.pages,
    sdkPages: state.sdkPages,
    deepPages: state.deepPages,
    midrangePages: state.midrangePages,
    checks: state.checks,
    elapsedMs: state.elapsedMs,
    pending: Object.keys(state.pending).length,
    pause,
    sources: stats,
    slices: sliceSummary,
  };
  console.log(JSON.stringify(summary));
  const sum = field => Object.values(sliceSummary).reduce((n, x) => n + x[field], 0);
  const duePages = sum('duePages');
  const knownAges = Object.values(sliceSummary).map(slice => slice.oldestKnownDays).filter(Number.isFinite);
  for (const [phase, field, offset, quota, used] of [
    ['sdk','sdkPages','sdkSliceOffset',lim.sdkPageLimit,state.sdkPages],
    ['rotation','deepOkPages','sliceOffset',lim.deepPageLimit,state.deepPages],
    ['midrange','midrangeOkPages','midrangeOffset',lim.midrangePageLimit,state.midrangePages],
  ]) {
    if (!phases.includes(phase) || (phase==='sdk' && !sdkEnabled)) continue;
    const okPages = sum(field);
    const prior = catalog.healthV1?.[today]?.[phase];
    if (!attempts[phase] && prior) continue;
    const backlog = phase==='midrange' ? duePages : 0;
    const errors = attempts[phase]-okPages;
    const reason = !slices.length ? 'empty-taxonomy' : errors ? (webEmptyStreak>=5 ? 'empty-streak' : 'page-error')
      : backlog && used>=quota ? 'quota-backlog' : (backlog || (used<quota && !available())) ? 'budget-or-pause' : '';
    recordPhase(catalog.healthV1 ??= {}, {day:today,phase,status:reason?'partial':'complete',
      reason,okPages:(prior?.okPages||0)+okPages,attemptedPages:used,cursor:state[offset]??0,
      ...(phase === 'midrange' ? {
        duePages,
        newDuePages: slices.reduce((count, {key}) => count + (state.midrangeNewDueBySlice[key] ?? 0), 0),
        unknownPages: sum('unknownPages'),
        oldestDays: knownAges.length ? Math.max(...knownAges) : null,
      } : {})});
  }
  return { rateLimited: pause, summary };
}
