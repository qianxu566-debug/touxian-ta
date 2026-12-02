import test from 'node:test';
import assert from 'node:assert/strict';
import { supplementCatalog } from '../verify-candidates.mjs';

const reported = '7535538904091331608';
const automatic = '7000000000000000001';
const below = '7000000000000000002';
const retry = '7000000000000000003';
const date = Date.parse('2026-12-02T05:00:00Z');

test('checks duplicate candidates once, keeps the waterline and resumes after a temporary failure', async () => {
  const state = {};
  const books = new Map();
  let now = date;
  const checked = [];
  const request = async (url) => {
    const query = new URL(url).searchParams;
    const id = query.get('bookId');
    if (!id) return { data: { code: 0, data: { book_list: [{ book_id: automatic }], has_more: false } } };
    checked.push(id);
    if (id === retry && now === date) throw new Error('timed out');
    const readCount = id === below ? 7999 : 8000;
    return { data: { code: 0, data: { bookId: id, bookName: '测试作品', readCount } } };
  };
  await supplementCatalog(state, books, [automatic, below, retry], [{ gender: '1', cid: '261' }], { request, clock: () => now });
  assert.deepEqual(checked, [reported, automatic, below, retry]);
  assert.equal(books.get(automatic).readers, 8000);
  assert.equal(books.get(reported).discoveredVia, 'reported');
  assert.equal(books.has(below), false);
  assert.equal(state.supplement.pending[below].nextCheck, '2026-12-09');
  assert.equal(state.supplement.pending[retry].nextCheck, '2026-12-03');
  now += 86_400_000;
  await supplementCatalog(state, books, [], [], { request, clock: () => now });
  assert.equal(books.get(retry).readers, 8000);
  assert.equal(state.supplement.pending[retry], undefined);
});

test('a rate limit leaves the unfinished page in place and stops extra traffic', async () => {
  const catalog = {};
  const books = new Map([[reported, {}]]);
  const calls = [];
  let now = date;
  const request = async (url) => {
    const page = Number(new URL(url).searchParams.get('page_index'));
    calls.push(page);
    if (page === 4) throw Object.assign(new Error('HTTP 429'), { rateLimited: true });
    return { data: { code: 0, data: { book_list: [{ book_id: automatic }], has_more: true } } };
  };
  const taxonomy = [{ gender: '1', cid: '261' }];
  await supplementCatalog(catalog, books, [], taxonomy, { request, clock: () => now });
  assert.deepEqual(calls, [3, 4]);
  assert.equal(catalog.supplement.cursors['1/261/0'].next, 4);
  assert.equal(catalog.supplement.pending[automatic].source, 'rotation');
});
