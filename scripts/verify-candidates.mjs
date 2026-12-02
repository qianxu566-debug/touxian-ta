import fs from 'node:fs';
import { MIN_READERS, applyDetailToBook, cnDay, decodeLibrary, fetchJson, parseCount } from './lib.mjs';

// Prioritize the diagnosis sample's missing high-read titles and a female category
// with repeated omissions. Keep both ongoing and completed slices for each.
const pilotCategories = new Set(['261', '748']); // 都市日常、豪门总裁
const reported = JSON.parse(fs.readFileSync(new URL('./reported-books.json', import.meta.url), 'utf8'));
const dayMs = 86_400_000;

export async function supplementCatalog(catalog, books, hotIds, taxonomy, { request = fetchJson, clock = Date.now } = {}) {
  const startedAt = clock();
  const today = cnDay(startedAt);
  const state = (catalog.supplement ??= { pending: {}, cursors: {} });
  if (state.date !== today) Object.assign(state, { date: today, requests: 0, pages: 0, checks: 0, elapsedMs: 0 });
  const deadline = startedAt + 300_000 - (state.elapsedMs ?? 0);
  const stats = {};
  let pause = false;
  const tally = (source) => (stats[source] ??= { requests: 0, found: 0, added: 0, below: 0, retry: 0 });
  const available = () => !pause && state.requests < 400 && clock() < deadline - 1000;
  const get = async (url, source) => {
    state.requests++;
    tally(source).requests++;
    try {
      return await request(url, { retries: 0, timeoutMs: Math.min(8000, deadline - clock()) });
    } catch (e) {
      if (e.rateLimited) pause = true;
      throw e;
    }
  };
  const enqueue = (id, source, readers) => {
    if (typeof id !== 'string' || !/^\d{10,24}$/.test(id) || books.has(id)) return;
    const existing = state.pending[id];
    if (existing) {
      if (existing.result === 'below' && readers >= MIN_READERS && existing.lastCheck < today) existing.nextCheck = today;
      return;
    }
    state.pending[id] = { source, foundAt: today, nextCheck: today };
    tally(source).found++;
  };
  for (const link of reported) {
    const match = /^https:\/\/fanqienovel\.com\/page\/(\d{10,24})$/.exec(link);
    if (match) enqueue(match[1], 'reported');
  }
  for (const id of hotIds) enqueue(id, 'hot');
  for (const id of Object.keys(state.pending)) {
    if (books.has(id)) delete state.pending[id];
  }

  const slices = taxonomy.filter((scope) => pilotCategories.has(scope.cid))
    .flatMap((scope) => [0, 1].map((status) => ({ ...scope, status })));
  if (slices.length && state.pages < 50) {
    const start = (state.sliceOffset ?? 0) % slices.length;
    for (let i = 0; i < slices.length && available() && state.pages < 50; i++) {
      const { gender, cid, status } = slices[(start + i) % slices.length];
      state.sliceOffset = (start + i + 1) % slices.length;
      const key = `${gender}/${cid}/${status}`;
      const cursor = (state.cursors[key] ??= { next: 3 });
      if (cursor.completed === today) continue;
      const first = cursor.next;
      // Revisit one page across day boundaries to catch small changes in hot order.
      let page = cursor.day && cursor.day !== today && first > 0 ? first - 1 : first;
      for (let count = 0; count < 7 && available() && state.pages < 50; count++, page++) {
        const query = new URLSearchParams({
          page_count: 18, page_index: page, gender, category_id: cid, creation_status: status,
          word_count: -1, book_type: -1, sort: 0,
        });
        state.pages++;
        try {
          const { data, headers } = await get(`https://fanqienovel.com/api/author/library/book_list/v0/?${query}`, 'rotation');
          const rows = data.data?.book_list;
          if (data.code !== 0 || !Array.isArray(rows)) break;
          const signature = rows.map((row) => row.book_id).join(',');
          if (page === cursor.next && signature && signature === cursor.signature) break;
          const font = headers?.get('x-tt-zhal') || '';
          for (const row of rows) {
            const readers = parseCount(decodeLibrary(row.read_count, font));
            if (readers == null || readers >= MIN_READERS) enqueue(row.book_id, 'rotation', readers);
          }
          cursor.day = today;
          if (data.data.has_more === false || data.data.has_more === 0) {
            Object.assign(cursor, { next: 0, completed: today, signature: '' });
            break;
          }
          if (!rows.length) break;
          Object.assign(cursor, { next: page + 1, signature });
        } catch (e) {
          console.log(`[supplement] slice=${key} page=${page} ${e.message}`);
          break;
        }
      }
    }
  }

  const due = Object.keys(state.pending).filter((id) => state.pending[id].nextCheck <= today);
  due.sort((a, b) => {
    const left = state.pending[a];
    const right = state.pending[b];
    return (left.source !== 'reported') - (right.source !== 'reported') ||
      left.nextCheck.localeCompare(right.nextCheck) || left.foundAt.localeCompare(right.foundAt);
  });
  for (const id of due) {
    if (!available() || state.checks >= 200) break;
    const item = state.pending[id];
    const sourceStats = tally(item.source);
    state.checks++;
    item.lastCheck = today;
    item.nextCheck = cnDay(clock() + dayMs);
    try {
      const { data } = await get(`https://fanqienovel.com/api/book/info?bookId=${id}`, item.source);
      const detail = data.data;
      if (data.code !== 0 || String(detail?.bookId) !== id || !String(detail.bookName || '').trim() ||
          detail.readCount == null || !/^\d+$/.test(String(detail.readCount)) ||
          !Number.isSafeInteger(Number(detail.readCount))) {
        item.result = 'retry';
        sourceStats.retry++;
        continue;
      }
      if (Number(detail.readCount) < MIN_READERS) {
        item.result = 'below';
        item.nextCheck = cnDay(clock() + 7 * dayMs);
        sourceStats.below++;
        continue;
      }
      const now = clock();
      const book = { id, detailVerifiedDay: today, discoveredVia: item.source };
      applyDetailToBook(book, detail, new Date(now).toISOString(), now);
      books.set(id, book);
      delete state.pending[id];
      sourceStats.added++;
    } catch (e) {
      item.result = 'retry';
      sourceStats.retry++;
    }
  }
  state.elapsedMs = (state.elapsedMs ?? 0) + clock() - startedAt;
  console.log(JSON.stringify({ mode: 'catalog-supplement', date: today, requests: state.requests,
    pages: state.pages, checks: state.checks, elapsedMs: state.elapsedMs,
    pending: Object.keys(state.pending).length, pause, sources: stats }));
  return { rateLimited: pause };
}
