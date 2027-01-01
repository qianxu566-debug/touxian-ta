import { recordPhase, resumePage, claimSlot, finishSlot } from './run-health.mjs';
/**
 * Unified discovery + ranks + 7-day cover sweep for touxian-ta.
 * Uses adaptive watermark crawling (stop when 2 consecutive pages fall below 8,000 readers)
 * across all official male/female primary categories x (all / ongoing / finished).
 *
 * Usage:
 *   node scripts/discover.mjs <catalog.gz> [--deep] [--ranks-only] [--max-minutes=25]
 */
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { recordSlicePageSuccess, supplementCatalog, scheduledLimits } from './verify-candidates.mjs';
import {
  MIN_READERS,
  cnDay,
  readGzJson,
  writeGzJson,
  decodeLibrary,
  decodeRank,
  parseCount,
  sanitizeImageUrl,
  updateCoverUrl,
  bestCoverExpiryMs,
  fetchJson,
  runPool,
  writeReader,
} from './lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const catalogPath = process.argv[2] || 'catalog.gz';
const actions = process.env.GITHUB_ACTIONS==='true';
if (process.env.TX_REVIEW_ONLY==='true') {
  console.log('[discovery] readership review only');
  process.exit(0);
}
const slot = process.argv.find(a=>a.startsWith('--slot='))?.slice(7)
  || (actions && !['--deep','--ranks-only','--coverage-only'].some(arg=>process.argv.includes(arg)) ? 'primary' : '');
if (!['', 'primary','midrange','resume'].includes(slot)) throw Error('Unknown discovery slot');
const isolated = slot==='midrange' || slot==='resume';
const isDeep = process.argv.includes('--deep');
const ranksOnly = process.argv.includes('--ranks-only');
const coverageOnly = process.argv.includes('--coverage-only');
const maxMinArg = process.argv.find((a) => a.startsWith('--max-minutes='));
let maxMs = (maxMinArg ? Number(maxMinArg.split('=')[1]) : isDeep ? 35 : 15) * 60 * 1000;
const startTime = Date.now();
const today = cnDay(startTime);
const plan = process.env.TX_PLAN_STATUS;
if (plan === 'invalid' || (plan === 'scheduled' && process.env.TX_PLAN_DAY !== today)) {
  console.warn('[discovery] invalid business slot');
  process.exit(0);
}
const recoveryKey = process.env.TX_PLAN_KEY || slot;

const catalog = fs.existsSync(catalogPath)
  ? readGzJson(catalogPath)
  : { books: [], coverage: [], updated: new Date().toISOString() };
const books = new Map(catalog.books.map((b) => [String(b.id), b]));
if (process.env.GITHUB_ACTIONS==='true' && !catalog.supplement && catalog.books.length>10000) {
  throw Error('Refusing to overwrite full catalog from a slim fallback without cursors');
}
const initialCount = books.size;

const ledger = catalog.healthV1 ??= {};
if (isolated && (!initialCount || !catalog.supplement)) throw Error('Recovery requires full release with cursors');
if (isolated && !claimSlot(ledger,today,recoveryKey,startTime)) {
  console.log('Skipped duplicate recovery slot',slot);
  process.exit(0);
}
let rateLimited = '';
let explicitLimit = false;
function reportDiscovery(outcome) {
  if (process.env.TX_DISCOVERY_RESULT_FILE) {
    fs.writeFileSync(process.env.TX_DISCOVERY_RESULT_FILE, outcome + '\n');
  }
}
function stopDiscovery(outcome) {
  reportDiscovery(outcome);
  console.warn('[discovery] ' + outcome);
  process.exit(1);
}
let consecutiveErrors = 0;
let catalogMutated = false;
const sdkBoardCandidates = new Map();

function absorbBook(row) {
  if (!row || !/^\d+$/.test(String(row.id)) || !row.title) return false;
  const id = String(row.id);
  const old = books.get(id);
  const isNew = !old;
  const next = old ? { ...old } : { id };

  // Preserve verified official-detail channel & tags
  const hasDetailChannel =
    old?.channelEvidence?.kind === 'official-detail' &&
    (old.channel === '男频' || old.channel === '女频');

  for (const k of ['title', 'author', 'intro', 'status']) {
    if (row[k] != null && row[k] !== '') next[k] = row[k];
  }
  if (Number.isFinite(row.words) && row.words > 0) {
    next.words = row.words;
    if (row.observed) next.wordsObserved = row.observed;
  }
  if (Number.isSafeInteger(row.lastUpdate) && row.lastUpdate > 946684800) {
    if (!next.lastUpdate || row.lastUpdate > next.lastUpdate) next.lastUpdate = row.lastUpdate;
  }
  writeReader(next, { count: row.readers, at: row.observed, source: row.readerSource });
  if (row.primary?.length) {
    next.primary = [...new Set([...(old?.primary || []), ...row.primary])];
  }
  if (row.tags?.length) {
    next.tags = [...new Set([...(old?.tags || []), ...row.tags])];
  }
  if (!hasDetailChannel && row.channel) {
    if (!old?.channel || old.channel === '共用') {
      next.channel = row.channel;
    } else if (old.channel !== row.channel) {
      next.channel = '共用';
    }
  }
  if (row.shelfGender && row.shelfCategory) {
    const prevList = Array.isArray(old?.officialListings) ? old.officialListings : [];
    const key = `${row.shelfGender}:${row.shelfCategory}`;
    const filtered = prevList.filter((x) => `${x.gender}:${x.category}` !== key);
    filtered.push({
      gender: String(row.shelfGender),
      category: String(row.shelfCategory),
      observed: row.observed || new Date().toISOString(),
      kind: 'shelf',
    });
    next.officialListings = filtered.slice(-8);
  }
  if (Number.isFinite(row.score) && row.score > 0 && row.score <= 10) {
    next.score = row.score;
  }
  if (row.rankInfo) next.rankInfo = row.rankInfo;
  if (row.coverUrl) {
    const clean = sanitizeImageUrl(row.coverUrl);
    if (clean) {
      if (!next.coverUrl) next.coverUrl = clean;
      updateCoverUrl(next, clean);
    }
  }
  books.set(id, next);
  return isNew;
}

function applyExactRankObservation(book, { readers, words, lastUpdate, status, coverUrl, observed, now = Date.now() }) {
  if (!book) return false;
  const hasReaders = Number.isSafeInteger(readers) && readers >= 0;
  const hasWords = Number.isSafeInteger(words) && words > 0;
  const hasLpt = Number.isSafeInteger(lastUpdate) && lastUpdate > 946684800;
  const hasStatus = status === '已完结' || status === '连载中';
  if (hasReaders) writeReader(book, { count: readers, at: observed, source: 'rank' });
  if (hasWords) {
    book.words = words;
    if (observed) book.wordsObserved = observed;
  }
  if (hasLpt && (!book.lastUpdate || lastUpdate > book.lastUpdate)) {
    book.lastUpdate = lastUpdate;
  }
  if (hasStatus) book.status = status;
  if (coverUrl) {
    const clean = sanitizeImageUrl(coverUrl);
    if (clean) {
      if (!book.coverUrl) book.coverUrl = clean;
      updateCoverUrl(book, clean, now);
    }
  }
  const exact = hasReaders && hasWords && hasLpt && hasStatus && bestCoverExpiryMs(book) > now + 24 * 3600 * 1000;
  if (exact) book.rankObservedDay = today;
  return exact;
}

async function fetchTaxonomy() {
  const scopes = [];
  for (const g of ['1', '0']) {
    const { data, headers } = await fetchJson(
      `https://fanqienovel.com/api/author/book/category_list/v0/?gender=${g}`
    );
    if (data.code !== 0 || !Array.isArray(data.data)) {
      throw new Error(`分类列表异常 gender=${g} code=${data.code}`);
    }
    const font = headers.get('x-tt-zhal') || '';
    for (const item of data.data) {
      if (item.label === '主分类') {
        scopes.push({
          gender: g,
          channel: g === '1' ? '男频' : '女频',
          cid: String(item.category_id),
          name: decodeLibrary(item.name, font),
        });
      }
    }
  }
  return scopes;
}

async function fetchHotOrder() {
  const ids = new Set();
  let pages = 0;
  for (let pg = 0; pg < 30; pg++) {
    if (rateLimited) break;
    try {
      const q = new URLSearchParams({
        page_count: 18,
        page_index: pg,
        gender: -1,
        category_id: -1,
        creation_status: -1,
        word_count: -1,
        book_type: -1,
        sort: 0,
      });
      const { data } = await fetchJson(
        `https://fanqienovel.com/api/author/library/book_list/v0/?${q}`
      );
      const rows = data.data?.book_list;
      if (data.code !== 0 || !Array.isArray(rows) || !rows.length) break;
      const before = ids.size;
      for (const b of rows) {
        if (typeof b.book_id === 'string' && /^\d+$/.test(b.book_id)) ids.add(b.book_id);
      }
      pages++;
      if (!data.data.has_more || ids.size === before) break;
      await sleep(180);
    } catch (e) {
      if (e.rateLimited) { rateLimited = e.message; explicitLimit = true; }
      break;
    }
  }
  if (ids.size) {
    fs.mkdirSync('data', { recursive: true });
    const tmp = 'data/hot.json.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ observed: new Date().toISOString(), pages, ids: [...ids] }));
    fs.renameSync(tmp, 'data/hot.json');
  }
  console.log(`[hot] pages=${pages} ids=${ids.size}`);
  return ids;
}

async function fetchRanksAndBoards() {
  const scopesList = JSON.parse(
    fs.readFileSync(path.join(HERE, 'scopes.json'), 'utf8').replace(/^\uFEFF/, '')
  );
  const histDir = 'history';
  fs.mkdirSync(histDir, { recursive: true });
  const histFile = path.join(histDir, `${today}.json.gz`);
  const snap = fs.existsSync(histFile)
    ? readGzJson(histFile)
    : { date: today, scopes: [], boards: {}, catalogObservations: [] };
  snap.boards ??= {};
  snap.scopes ??= [];

  const rankJobs = [];
  for (const [gender, cid, category] of scopesList) {
    for (const mold of [2, 1]) {
      rankJobs.push({ gender, cid, category, mold, key: `${gender}/${cid}/${mold}` });
    }
  }

  let rankOk = 0;
  let rankNewBooks = 0;
  await runPool(
    rankJobs,
    4,
    async (job) => {
      if (rateLimited) return;
      const existing = snap.scopes.find((s) => s.key === job.key && s.ok && (s.rows?.length || 0) > 30);
      if (existing && !ranksOnly) {
        const snapNow = Date.now();
        const snapObserved = existing.observed;
        // Still absorb covers/exact rank observations from today's cached snapshot
        for (const r of existing.rows || []) {
          const b = books.get(String(r.id));
          if (b) {
            applyExactRankObservation(b, {
              readers: r.readers,
              words: r.words,
              lastUpdate: r.lastUpdate,
              status: r.status,
              coverUrl: r.coverUrl,
              observed: snapObserved,
              now: snapNow,
            });
          }
        }
        rankOk++;
        return;
      }
      await sleep(180);
      const entry = {
        key: job.key,
        gender: job.gender,
        cid: job.cid,
        category: job.category,
        mold: job.mold,
        ok: false,
      };
      try {
        const q = new URLSearchParams({
          app_id: 2503,
          rank_list_type: 3,
          offset: 0,
          limit: 100,
          category_id: job.cid,
          rank_version: '',
          gender: job.gender,
          rankMold: job.mold,
        });
        const { data, headers } = await fetchJson(
          `https://fanqienovel.com/api/rank/category/list?${q}`
        );
        if (data.code !== 0 || !Array.isArray(data.data?.book_list)) {
          throw new Error(`code=${data.code}`);
        }
        entry.observed = new Date(Date.now()).toISOString();
        const font = headers.get('x-tt-zhal') || '';
        entry.version = String(data.data.rankVersion || '');
        const rows = [];
        for (const b of data.data.book_list) {
          const id = String(b.bookId);
          const pos = /^\d+$/.test(String(b.currentPos)) ? Number(b.currentPos) : null;
          if (!/^\d+$/.test(id) || !pos) continue;
          const readers = /^\d+$/.test(String(b.read_count)) ? Number(b.read_count) : null;
          const words = /^\d+$/.test(String(b.wordNumber)) ? Number(b.wordNumber) : null;
          const rawLpt = /^\d+$/.test(String(b.lastChapterUpdateTime)) ? Number(b.lastChapterUpdateTime) : null;
          const lastUpdate = rawLpt && rawLpt > 946684800 ? rawLpt : undefined;
          const status = ({ '0': '已完结', '1': '连载中' })[String(b.creationStatus)] || '';
          const title = decodeRank(b.bookName, font);
          const author = decodeRank(b.author, font);
          const intro = decodeRank(b.abstract, font).trim();
          const coverUrl = sanitizeImageUrl(b.thumbUri);
          rows.push({ id, pos, readers, words, ...(lastUpdate ? { lastUpdate } : {}), status, title, author, intro, coverUrl });

          if ((readers ?? 0) >= MIN_READERS || books.has(id)) {
            const hadBook = books.has(id);
            if (ranksOnly && hadBook) {
              const existingBook = books.get(id);
              if (coverUrl && updateCoverUrl(existingBook, coverUrl, Date.now())) catalogMutated = true;
            } else {
              const added = absorbBook({
                id,
                title,
                author,
                intro,
                readers,
                readerSource: 'rank',
                words,
                ...(lastUpdate ? { lastUpdate } : {}),
                status,
                primary: [job.category],
                channel: job.gender === '1' ? '男频' : '女频',
                coverUrl,
                rankInfo: pos <= 30 ? `${job.category}${job.mold === 2 ? '阅读榜' : '新书榜'} · 第${pos}名 · ${today}` : undefined,
                observed: entry.observed,
              });
              if (added || !ranksOnly) catalogMutated = true;
              if (hadBook && books.has(id)) {
                applyExactRankObservation(books.get(id), {
                  readers,
                  words,
                  lastUpdate,
                  status,
                  coverUrl,
                  observed: entry.observed,
                  now: Date.now(),
                });
              }
              if (added) rankNewBooks++;
            }
          }
        }
        entry.rows = rows;
        entry.ok = rows.length > 0;
        if (entry.ok) rankOk++;
      } catch (e) {
        if (e.rateLimited) { rateLimited = e.message; explicitLimit = true; }
        entry.error = e.message;
      }
      snap.scopes = snap.scopes.filter((s) => s.key !== job.key);
      snap.scopes.push(entry);
    },
    { shouldStop: () => Boolean(rateLimited) }
  );

  // 2 special boards: 巅峰(3, top 30) & 黑马(4, 男频50 + 女频50 = up to 100)
  // (热搜=5 & 推荐=6 discontinued)
  delete snap.boards[5];
  delete snap.boards[6];
  if (!rateLimited) {
    try {
      await sleep(200);
      const { data } = await fetchJson('https://fanqienovel.com/api/author/misc/top_book_list/v1/?limit=30&offset=0');
      const list = data.book_list;
      if (data.code !== 0 || !Array.isArray(list) || !list.length) throw new Error(`code=${data.code}`);
      const observed = new Date().toISOString();
      const rows = list
        .filter((b) => typeof b.book_id === 'string' && /^\d+$/.test(b.book_id) && b.book_name)
        .map((b, i) => {
          const readers = /^\d+$/.test(String(b.read_count)) ? Number(b.read_count) : null;
          const rawScore = Number(b.score);
          const score = Number.isFinite(rawScore) && rawScore > 0 && rawScore <= 10 ? Math.round(rawScore * 10) / 10 : undefined;
          const coverUrl = sanitizeImageUrl(b.thumb_url);
          const primary = [b.category].filter(Boolean);
          if ((readers ?? 0) >= MIN_READERS || books.has(b.book_id)) {
            const hadBook = books.has(b.book_id);
            if (ranksOnly && hadBook) {
              if (coverUrl && updateCoverUrl(books.get(b.book_id), coverUrl, Date.now())) catalogMutated = true;
            } else {
              const added = absorbBook({
                id: b.book_id,
                title: b.book_name,
                author: b.author,
                intro: b.abstract,
                readers,
                readerSource: 'rank',
                score,
                coverUrl,
                primary,
                tags: [],
                observed,
              });
              if (added || !ranksOnly) catalogMutated = true;
            }
          }
          return {
            id: b.book_id,
            title: b.book_name,
            author: b.author,
            pos: i + 1,
            readers,
            ...(score !== undefined ? { score } : {}),
            coverUrl,
            intro: b.abstract,
            primary,
            tags: [],
          };
        });
      snap.boards[3] = { observed, rows };
    } catch (e) {
      if (e.rateLimited) { rateLimited = e.message; explicitLimit = true; }
      console.warn(`[board 3] ${e.message}`);
    }
  }

  if (!rateLimited) {
    try {
      const observed = new Date().toISOString();
      const byId = new Map();
      for (const [typeVal, chName] of [
        [1, '男频'],
        [0, '女频'],
      ]) {
        const seenCh = new Set();
        let chPos = 0;
        for (const offset of [0, 30]) {
          if (rateLimited) break;
          await sleep(180);
          const url = `https://api-lf.fanqiesdk.com/api/novel/channel/homepage/rank/rank_list/v2/?aid=13&limit=30&offset=${offset}&side_type=13&type=${typeVal}`;
          const { data } = await fetchJson(url);
          if (data.code !== 0) throw new Error(`type=${typeVal} off=${offset} code=${data.code}`);
          const list = data.data?.result;
          if (!Array.isArray(list) || !list.length) break;
          for (const b of list) {
            if (typeof b.book_id !== 'string' || !/^\d+$/.test(b.book_id) || !b.book_name) continue;
            if (seenCh.has(b.book_id)) continue;
            seenCh.add(b.book_id);
            chPos++;
            const readers = /^\d+$/.test(String(b.read_count)) ? Number(b.read_count) : null;
            const rawScore = Number(b.score);
            const score = Number.isFinite(rawScore) && rawScore > 0 && rawScore <= 10 ? Math.round(rawScore * 10) / 10 : undefined;
            const coverUrl = sanitizeImageUrl(b.thumb_url);
            const tags = Array.isArray(b.category_v2) ? b.category_v2 : [];
            if (!books.has(b.book_id) && (readers == null || readers >= MIN_READERS)) {
              sdkBoardCandidates.set(b.book_id, { readers, score });
            }
            const existing = byId.get(b.book_id);
            if (existing) {
              existing.pos = Math.min(existing.pos, chPos);
              if (existing.ch !== chName) existing.ch = '共用';
            } else {
              byId.set(b.book_id, {
                id: b.book_id,
                title: b.book_name,
                author: b.author,
                pos: chPos,
                ch: chName,
                ...(score !== undefined ? { score } : {}),
                coverUrl,
                intro: b.abstract,
                primary: [],
                tags,
              });
            }
          }
        }
      }
      if (byId.size) snap.boards[4] = { observed, rows: [...byId.values()] };
    } catch (e) {
      if (e.rateLimited) { rateLimited = e.message; explicitLimit = true; }
      console.warn(`[board 4] ${e.message}`);
    }
  }

  if (!ranksOnly) recordPhase(ledger,{day:today,phase:'ranks',status:rankOk===rankJobs.length?'complete':'partial',
    reason:rankOk===rankJobs.length?'':'missing-scopes',okPages:rankOk});
  delete snap.catalogObservations;
  if (cnDay(Date.now()) === today) writeGzJson(histFile, snap);
  console.log(
    `[ranks] ok=${rankOk}/${rankJobs.length} boards=${Object.keys(snap.boards).length} newFromRanks=${rankNewBooks}`
  );
}

async function watermarkCrawl(taxonomy,{phase,resume}) {
  const isDeep = phase==='deep';
  const progress = catalog.crawlProgress ??= {};
  if (!resume || !progress[phase]) progress[phase]={day:today,cursor:{}};
  const run=progress[phase];
  const keyOf=s=>[s.gender,s.cid,s.status,0].join('/');
  let okPages=0;
  // Check which category names are exclusive to one gender
  const nameGenders = new Map();
  for (const s of taxonomy) {
    if (!nameGenders.has(s.name)) nameGenders.set(s.name, new Set());
    nameGenders.get(s.name).add(s.gender);
  }

  // Build slices: official categories x (deep: ongoing/finished/all, daily: ongoing/finished)
  const statuses = isDeep ? [1, 0, -1] : [1, 0];
  const slices = [];
  for (const s of taxonomy) {
    const exclusive = nameGenders.get(s.name).size === 1;
    for (const status of statuses) {
      slices.push({ ...s, status, exclusive });
    }
  }

  let totalPages = 0;
  let totalAdded = 0;
  let totalSeen = 0;
  let slicesDone = 0;
  const maxPagesPerSlice = isDeep ? 220 : 25;

  await runPool(
    slices.filter(s=>!run.cursor[keyOf(s)]?.done),
    2,
    async (slice) => {
      if (rateLimited || Date.now() - startTime > maxMs) return;
      const cur=run.cursor[keyOf(slice)]??={nextPage:0,lastOkDay:'',signature:'',done:false};
      let belowStreak = 0;
      let noNewStreak = 0;
      const first=resumePage(cur,today);
      let lastSig = first===cur.nextPage?cur.signature:'';

      for (let pg = first; pg < first+maxPagesPerSlice; pg++) {
        if (rateLimited || Date.now() - startTime > maxMs) break;
        await sleep(220);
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
            `https://fanqienovel.com/api/author/library/book_list/v0/?${q}`
          );
          if (data.code === -100) break; // ambiguous upstream status: keep cursor pending
          if (data.code !== 0 || !Array.isArray(data.data?.book_list)) {
            throw new Error(`code=${data.code}`);
          }
          consecutiveErrors = 0;
          const rows = data.data.book_list;
          if (!rows.length) {cur.done=data.data.has_more===false || data.data.has_more===0; break;}
          if (rows.some(r=>!/^\d{10,24}$/.test(String(r.book_id))) ||
              new Set(rows.map(r=>r.book_id)).size!==rows.length ||
              ![true,false,0,1].includes(data.data.has_more)) break;
          const sig = rows.map((r) => r.book_id).join(',');
          if (sig === lastSig) break;
          lastSig = sig;
          totalPages++;

          const font = headers.get('x-tt-zhal') || '';
          const observed = new Date().toISOString();
          let maxReadersOnPage = -1;
          let addedOnPage = 0;

          for (const b of rows) {
            const readsText = decodeLibrary(b.read_count, font);
            const reads = parseCount(readsText);
            if (reads !== null && reads > maxReadersOnPage) maxReadersOnPage = reads;
            totalSeen++;

            if (reads !== null && reads >= MIN_READERS) {
              const wordsText = decodeLibrary(b.word_count, font);
              const words = parseCount(wordsText);
              const added = absorbBook({
                id: String(b.book_id),
                title: decodeLibrary(b.book_name, font),
                author: decodeLibrary(b.author, font),
                intro: decodeLibrary(b.abstract, font).trim(),
                readers: reads,
                readerSource: 'library',
                words,
                status: b.creation_status === 0 ? '已完结' : '连载中',
                primary: [slice.name],
                channel: slice.channel,
                shelfGender: slice.gender,
                shelfCategory: slice.cid,
                coverUrl: b.thumb_url || b.thumb_uri,
                observed,
              });
              if (added) {
                addedOnPage++;
                totalAdded++;
              }
            }
          }

          const valid=recordSlicePageSuccess(catalog, slice, pg, today, {
            hasMore: Boolean(data.data.has_more),
            signature: sig,
          });

          if (!valid && slice.status!==-1) break;
          Object.assign(cur,{lastOkDay:today,nextPage:pg+1,signature:sig});
          okPages++;
          if (maxReadersOnPage >= 0 && maxReadersOnPage < MIN_READERS) {
            belowStreak++;
            if (belowStreak >= 2) {cur.done=true; break;}
          } else {
            belowStreak = 0;
          }

          if (!isDeep) {
            if (addedOnPage === 0) noNewStreak++;
            else noNewStreak = 0;
            // In daily incremental mode, scan at least top 3 pages, then stop if 3 straight pages have 0 new books
            if (pg >= 2 && noNewStreak >= 3) {cur.done=true; break;}
          }

          if (!data.data.has_more) {cur.done=true; break;}
        } catch (e) {
          if (e.rateLimited) {
            explicitLimit = true;
            rateLimited = e.message;
            break;
          }
          if (String(e.message || '').includes('空响应')) {
            await sleep(4000);
          }
          consecutiveErrors++;
          if (consecutiveErrors >= 5) {
            rateLimited = `连续错误过多: ${e.message}`;
            break;
          }
          break; // Leave this failed page as the next cursor.
        }
      }
      slicesDone++;
      if (slicesDone % 20 === 0 || slicesDone === slices.length) {
        console.log(
          `[crawl] slices=${slicesDone}/${slices.length} pages=${totalPages} added=${totalAdded} totalBooks=${books.size}`
        );
      }
    },
    { shouldStop: () => Boolean(rateLimited) || Date.now() - startTime > maxMs }
  );

  run.done=slices.length>0 && slices.every(s=>run.cursor[keyOf(s)]?.done);
  const status=run.done?'complete':'partial';
  const reason=run.done?'':rateLimited || (Date.now()-startTime>=maxMs?'deadline':'unfinished-slices');
  const result={status,reason,okPages,cursor:run.cursor};
  recordPhase(ledger,{day:today,phase,...result,okPages:(ledger[today]?.[phase]?.okPages||0)+okPages,
    cursor:{completed:slices.filter(s=>run.cursor[keyOf(s)]?.done).length,total:slices.length}});
  if (run.done && isDeep) catalog.lastDeepDay=today;
  console.log(
    `[crawl done] mode=${isDeep ? 'deep' : 'daily'} pages=${totalPages} seen=${totalSeen} added=${totalAdded} stopped=${reason || 'complete'}`
  );
  return result;
}

async function sweepLongCovers() {
  const scopesList = JSON.parse(
    fs.readFileSync(path.join(HERE, 'scopes.json'), 'utf8').replace(/^\uFEFF/, '')
  );
  const lanes = scopesList.flatMap(([gender, cid, category]) =>
    [2, 1].map((mold) => ({ gender, cid, category, mold }))
  );
  let touched = 0;
  let observedBatch = 0;
  let added = 0;
  let reqs = 0;
  await runPool(
    lanes,
    6,
    async (lane) => {
      if (rateLimited || Date.now() - startTime > maxMs) return;
      let offset = 100;
      let version = '';
      let lastSig = '';
      let missStreak = 0;
      for (let round = 0; round < 4; round++) {
        if (rateLimited || Date.now() - startTime > maxMs) break;
        await sleep(80);
        try {
          reqs++;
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
          const { data, headers } = await fetchJson(`https://fanqienovel.com/api/rank/category/list?${q}`);
          if (data.code !== 0) break;
          const rows = data.data?.book_list || [];
          if (!rows.length) break;
          const sig = rows.map((r) => r.bookId).join(',');
          if (sig === lastSig) break;
          lastSig = sig;
          version = data.data.rankVersion || version;
          const font = headers.get('x-tt-zhal') || '';
          const obsNow = Date.now();
          const observed = new Date(obsNow).toISOString();
          let matched = false;
          for (const r of rows) {
            const id = String(r.bookId);
            const readers = /^\d+$/.test(String(r.read_count)) ? Number(r.read_count) : null;
            const words = /^\d+$/.test(String(r.wordNumber)) ? Number(r.wordNumber) : null;
            const rawLpt = /^\d+$/.test(String(r.lastChapterUpdateTime)) ? Number(r.lastChapterUpdateTime) : null;
            const lastUpdate = rawLpt && rawLpt > 946684800 ? rawLpt : null;
            const status = ({ '0': '已完结', '1': '连载中' })[String(r.creationStatus)] || '';
            const coverUrl = sanitizeImageUrl(r.thumbUri);
            const b = books.get(id);
            if (b) {
              matched = true;
              const prevExp = bestCoverExpiryMs(b);
              if (applyExactRankObservation(b, {
                readers,
                words,
                lastUpdate,
                status,
                coverUrl,
                observed,
                now: obsNow,
              })) {
                observedBatch++;
              }
              if (bestCoverExpiryMs(b) > prevExp) touched++;
              continue;
            }
            if ((readers ?? 0) >= MIN_READERS) {
              try {
                const title = decodeRank(r.bookName, font);
                const author = decodeRank(r.author, font);
                const intro = decodeRank(r.abstract, font).trim();
                if (absorbBook({
                  id,
                  title,
                  author,
                  intro,
                  readers,
                  readerSource: 'rank',
                  ...(words ? { words } : {}),
                  ...(lastUpdate ? { lastUpdate } : {}),
                  status,
                  primary: lane.category ? [lane.category] : [],
                  channel: lane.gender === '1' ? '男频' : '女频',
                  coverUrl,
                  observed,
                })) {
                  matched = true;
                  added++;
                }
              } catch {}
            }
          }
          missStreak = matched ? 0 : missStreak + 1;
          offset += rows.length;
          if (rows.length < 100 || missStreak >= 3) break;
        } catch (e) {
          if (e.rateLimited) { rateLimited = e.message; explicitLimit = true; }
          break;
        }
      }
    },
    { shouldStop: () => Boolean(rateLimited) || Date.now() - startTime > maxMs }
  );
  console.log(`[long-covers] reqs=${reqs} touched=${touched} observedBatch=${observedBatch} added=${added}`);
}

// Main execution
let taxonomy;
try {
  taxonomy = await fetchTaxonomy();
} catch (error) {
  if (!process.env.TX_DISCOVERY_RESULT_FILE) throw error;
  if (error.rateLimited) stopDiscovery('limited');
  if (error.status >= 500 && error.status <= 599) stopDiscovery('source-error');
  throw error;
}
console.log(`[taxonomy] ${taxonomy.length} official main categories`);

if (!taxonomy.length) {
  if (process.env.TX_DISCOVERY_RESULT_FILE) stopDiscovery('source-error');
  throw Error('Empty taxonomy');
}
const hotIds = isolated || isDeep ? [] : await fetchHotOrder();
if (!isolated && !isDeep) await fetchRanksAndBoards();
if (!ranksOnly && !coverageOnly && !rateLimited && !isolated) {
  if (!isDeep) await sweepLongCovers();
  const phase=isDeep?'deep':'watermark';
  const prior=catalog.crawlProgress?.[phase];
  if (!rateLimited) await watermarkCrawl(taxonomy,{phase,resume:!prior?.done && (isDeep || prior?.day===today)});
  catalogMutated=true;
}
const plannedRefreshSlot = plan === 'scheduled' ? process.env.TX_PLAN_SLOT :
  new Date(startTime + 8 * 3600000).toISOString().slice(11,13) + ':23';
const extraSlot=actions && ranksOnly && initialCount && catalog.supplement &&
  (plannedRefreshSlot==='13:23'?'midrange':plannedRefreshSlot==='17:23'?'resume':'');
const recoveryNeeded=extraSlot==='midrange'?ledger[today]?.midrange?.status!=='complete':
    ledger[today]?.rotation?.status!=='complete' || catalog.crawlProgress?.deep?.done===false ||
    (catalog.crawlProgress?.watermark?.day===today && !catalog.crawlProgress.watermark.done);
const extraKey = process.env.TX_PLAN_KEY || extraSlot;
const recovery=extraSlot && recoveryNeeded && claimSlot(ledger,today,extraKey,startTime) ? extraSlot : '';
const activeSlot=recovery||slot;
if (ranksOnly && !recovery && sdkBoardCandidates.size && catalog.supplement) {
  const pending = catalog.supplement.pending ??= {};
  for (const [id, {score}] of sdkBoardCandidates) {
    if (!/^\d{10,24}$/.test(id) || pending[id]) continue;
    pending[id] = {source:'sdk-board',foundAt:today,nextCheck:today,...(score ? {hintScore:score} : {})};
    catalogMutated = true;
  }
}
// Web listing empty bodies only stop this endpoint. An explicit rate limit still stops all requests.
const sdkAfterWebFailure=activeSlot==='primary' && rateLimited.startsWith('连续错误过多: 空响应');
if ((!ranksOnly || recovery) && !isDeep && (!rateLimited || sdkAfterWebFailure) && !process.argv.includes('--skip-coverage')) {
  if (activeSlot==='primary') {
    const {queueHistoricalExits}=await import('./audit-exits.mjs');
    await queueHistoricalExits(catalog,books,today);
  }
  const supplementStart = Date.now();
  const phases = activeSlot==='primary'?['sdk']:activeSlot==='midrange'?['midrange']:activeSlot==='resume'?['rotation']:undefined;
  const limits = phases ? scheduledLimits : {sdkPageLimit:120,deepPageLimit:50,midrangePageLimit:50,pageLimit:220,delayMs:220};
  const supplement = await supplementCatalog(catalog, books, hotIds, taxonomy, { limits,phases,sdkBoardCandidates });
  if (supplement.rateLimited) explicitLimit = true;
  if (supplement.rateLimited || ledger[today]?.rotation?.reason==='empty-streak') rateLimited = 'supplement-paused';
  maxMs += Date.now() - supplementStart;
  catalogMutated = true;
}
if (activeSlot==='resume' && !rateLimited) {
  if (recovery) maxMs=Math.min(maxMs, 9*60000, Date.now()-startTime+6*60000);
  const prior=catalog.crawlProgress;
  if (prior?.deep && !prior.deep.done) await watermarkCrawl(taxonomy,{phase:'deep',resume:true});
  else if (prior?.watermark?.day===today && !prior.watermark.done) await watermarkCrawl(taxonomy,{phase:'watermark',resume:true});
}
if (explicitLimit && process.env.TX_DISCOVERY_RESULT_FILE) stopDiscovery('limited');
if (cnDay(Date.now()) !== today) {
  console.warn('[discovery] crossed business day before catalog save');
  process.exit(1);
}
if (isolated || recovery) {
  const phase = activeSlot === 'midrange' ? 'midrange' : 'rotation';
  const unfinished = activeSlot === 'resume' && (catalog.crawlProgress?.deep?.done === false ||
    (catalog.crawlProgress?.watermark?.day === today && catalog.crawlProgress.watermark.done === false));
  finishSlot(ledger,today,recovery ? extraKey : recoveryKey,
    !rateLimited && !unfinished && ledger[today]?.[phase]?.status === 'complete' ? 'complete' : 'partial');
  catalogMutated = true;
}
console.log('[health]',JSON.stringify(ledger[today]||{}));

// Save catalog sorted by readers desc, keeping >= MIN_READERS
const exits=catalog.exitsV1 ??= {};
for(const day of Object.keys(exits)) if(Date.parse(today)-Date.parse(day)>=14*86400000) delete exits[day];
for(const b of books.values()) {
  if (Number.isFinite(b.readers) && b.readers<MIN_READERS) {
    (exits[today]??={})[b.id]={readers:b.readers,source:'discover',at:Date.now()};
  }
}
const kept = [...books.values()]
  .filter((b) => Number.isFinite(b.readers) && b.readers >= MIN_READERS)
  .sort((a, b) => (b.readers ?? -1) - (a.readers ?? -1) || String(a.id).localeCompare(String(b.id)));

const shouldWriteCatalog = !ranksOnly || catalogMutated || kept.length !== initialCount;
if (shouldWriteCatalog) {
  catalog.books = kept;
  catalog.coverage = taxonomy.map((s) => ({
    category: s.name,
    channel: s.channel,
    kind: '主分类',
  }));
  catalog.updated = new Date().toISOString();
  writeGzJson(catalogPath, catalog);
}

reportDiscovery('ok');
const ge10k = kept.filter((b) => b.readers >= 10000).length;
console.log(
  JSON.stringify({
    mode: ranksOnly ? 'ranks-only' : isDeep ? 'deep' : slot||'daily',
    catalogMutated: shouldWriteCatalog,
    before: initialCount,
    after: kept.length,
    ge10k,
    netAdded: kept.length - initialCount,
    rateLimited: rateLimited || null,
    elapsedSec: Math.round((Date.now() - startTime) / 1000),
  })
);
