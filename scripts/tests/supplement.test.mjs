import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_LIMITS, orderDue, recordSlicePageSuccess, supplementCatalog } from '../verify-candidates.mjs';

const LEGACY_PILOT_LIMITS = {
  pageLimit: 50,
  deepPageLimit: 28,
  deepSliceLimit: 7,
  midrangePageLimit: 22,
  checkLimit: 200,
  requestLimit: 400,
};

const reported = '7535538904091331608';
const automatic = '7000000000000000001';
const below = '7000000000000000002';
const retry = '7000000000000000003';
const date = Date.parse('2026-12-02T05:00:00Z');
const DAY = 86_400_000;

function makeBookId(n) {
  return String(7100000000000000000n + BigInt(n));
}

function makeSlicePages(deepest, lastDay, knownMap) {
  const pages = {};
  for (let pg = 3; pg <= deepest; pg++) {
    pages[pg] = typeof lastDay === 'function' ? lastDay(pg) : lastDay;
  }
  if (knownMap) Object.assign(pages, knownMap);
  return pages;
}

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
  now += DAY;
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

test('midrange rescan catches a book rising from page 150 yesterday to page 80 today and adds it once', async () => {
  const risingBook = makeBookId(15080);
  const placeholder = makeBookId(99999);
  const day6 = Date.parse('2026-12-09T05:00:00Z'); // 2026-12-09 (Page 80 read on 2026-12-03 -> age 6d)
  const day7 = Date.parse('2026-12-10T05:00:00Z'); // 2026-12-10 (Page 80 read on 2026-12-03 -> age 7d, due!)
  let now = day6;
  const books = new Map([[reported, {}], [placeholder, { readers: 10000 }]]);
  const catalog = {
    supplement: {
      pending: {},
      cursors: {
        '1/261/0': { next: 0, completed: '2026-12-09', day: '2026-12-09', signature: '' },
        '1/261/1': { next: 0, completed: '2026-12-09', day: '2026-12-09', signature: '' },
      },
      midrange: {
        '1/261/0': {
          deepest: 149,
          pages: makeSlicePages(149, (pg) => (pg === 79 ? '2026-12-03' : '2026-12-08')),
        },
        '1/261/1': { deepest: -1, pages: {} },
      },
    },
  };
  const listPagesRead = [];
  const detailChecks = [];
  const taxonomy = [{ gender: '1', cid: '261' }];
  const request = async (url) => {
    const q = new URL(url).searchParams;
    const bookId = q.get('bookId');
    if (bookId) {
      detailChecks.push(bookId);
      return { data: { code: 0, data: { bookId, bookName: '飙升书', readCount: '12000' } } };
    }
    const page = Number(q.get('page_index'));
    listPagesRead.push(page);
    if (now === day6) {
      return {
        data: {
          code: 0,
          data: { book_list: [{ book_id: page === 149 ? risingBook : placeholder }], has_more: page < 149 },
        },
      };
    }
    return {
      data: {
        code: 0,
        data: { book_list: [{ book_id: page === 79 ? risingBook : placeholder }], has_more: true },
      },
    };
  };

  // Yesterday (day 6): Page 80 (index 79) is not due yet -> 0 midrange reads, risingBook still undiscovered.
  await supplementCatalog(catalog, books, [], taxonomy, { request, clock: () => now });
  assert.deepEqual(listPagesRead, []);
  assert.equal(books.has(risingBook), false);

  // Today (day 7): Page 80 (index 79) turns 7 days old -> rescanned, risingBook verified and added once.
  now = day7;
  catalog.supplement.cursors['1/261/0'].completed = '2026-12-10';
  catalog.supplement.cursors['1/261/1'].completed = '2026-12-10';
  await supplementCatalog(catalog, books, [], taxonomy, { request, clock: () => now });
  assert.deepEqual(listPagesRead, [79]);
  assert.deepEqual(detailChecks, [risingBook]);
  assert.equal(books.get(risingBook).discoveredVia, 'midrange');
  assert.equal(catalog.supplement.midrange['1/261/0'].pages[79], '2026-12-10');

  // Even if risingBook later appears on another due page, it is not re-enqueued or re-checked.
  catalog.supplement.midrange['1/261/0'].pages[80] = '2026-12-03';
  const requestRepeat = async (url) => {
    const q = new URL(url).searchParams;
    const bookId = q.get('bookId');
    if (bookId) {
      detailChecks.push(bookId);
      return { data: { code: 0, data: { bookId, bookName: '飙升书', readCount: '12000' } } };
    }
    return { data: { code: 0, data: { book_list: [{ book_id: risingBook }, { book_id: placeholder }], has_more: true } } };
  };
  await supplementCatalog(catalog, books, [], taxonomy, { request: requestRepeat, clock: () => now });
  assert.deepEqual(detailChecks, [risingBook]);
  assert.equal(catalog.supplement.pending[risingBook], undefined);
});

test('regular scan stopping at page 3 leaves pages 4-25 due and shares same-day reads', async () => {
  const catalog = {
    supplement: {
      pending: {},
      cursors: {
        '1/261/0': { next: 0, completed: '2026-12-10', day: '2026-12-10', signature: '' },
        '1/261/1': { next: 0, completed: '2026-12-10', day: '2026-12-10', signature: '' },
      },
      midrange: {
        '1/261/0': { deepest: 24, pages: makeSlicePages(24, '2026-12-01') },
        '1/261/1': { deepest: -1, pages: {} },
      },
    },
  };
  // Invalid cid or status=-1 should be ignored, while all official numeric categories (e.g. 246) are accepted.
  assert.equal(recordSlicePageSuccess(catalog, { gender: '1', cid: '', status: 0 }, 3, '2026-12-10'), false);
  assert.equal(recordSlicePageSuccess(catalog, { gender: '1', cid: '261', status: -1 }, 3, '2026-12-10'), false);
  assert.equal(recordSlicePageSuccess(catalog, { gender: '0', cid: '246', status: 0 }, 3, '2026-12-10'), true);
  assert.equal(catalog.supplement.midrange['0/246/0'].deepest, 3);

  // Regular daily scan reads pages 1..3 (index 0..2) and stops early at page 3 with hasMore=true.
  for (let pg = 0; pg <= 2; pg++) {
    assert.equal(
      recordSlicePageSuccess(catalog, { gender: '1', cid: '261', status: 0 }, pg, '2026-12-10', {
        hasMore: true,
        signature: makeBookId(pg + 1),
      }),
      true
    );
  }
  // Regular scan also read page 4 (index 3) in another run/case; midrange must skip index 3 today.
  assert.equal(
    recordSlicePageSuccess(catalog, { gender: '1', cid: '261', status: 0 }, 3, '2026-12-10', {
      hasMore: true,
      signature: makeBookId(100),
    }),
    true
  );
  assert.equal(catalog.supplement.midrange['1/261/0'].deepest, 24);

  const books = new Map([[reported, {}]]);
  const readPages = [];
  const request = async (url) => {
    const q = new URL(url).searchParams;
    const page = Number(q.get('page_index'));
    readPages.push(page);
    const id = makeBookId(500 + page);
    books.set(id, { readers: 9000 });
    return { data: { code: 0, data: { book_list: [{ book_id: id }], has_more: true } } };
  };

  await supplementCatalog(catalog, books, [], [{ gender: '1', cid: '261' }], {
    request,
    clock: () => Date.parse('2026-12-10T05:00:00Z'),
  });
  assert.equal(readPages.includes(3), false);
  assert.equal(readPages[0], 4); // Starts at Page 5 (index 4), skipping index 3 read by regular scan
  assert.equal(readPages.length, 21); // Remaining 4..24 = 21 pages, leaving 1 idle midrange budget
});

test('upgrades legacy cursors and preserves midrange history after deep scan resets to 0', async () => {
  const books = new Map([[reported, {}]]);
  for (let i = 0; i < 30; i++) books.set(makeBookId(1000 + i), { readers: 10000 });
  const catalog = {
    supplement: {
      pending: {},
      cursors: {
        '1/261/0': { next: 7, day: '2026-12-01', signature: 'old' },
        '1/261/1': { next: 0, completed: '2026-12-01', day: '2026-12-01', signature: '' },
      },
    },
  };
  const calls = [];
  const request = async (url) => {
    const q = new URL(url).searchParams;
    const status = Number(q.get('creation_status'));
    const page = Number(q.get('page_index'));
    calls.push(`${status}:${page}`);
    // Deep scan on 1/261/0 hits end of list on page 7 (index 7) and resets cursor.next -> 0.
    const hasMore = !(status === 0 && page === 7);
    return {
      data: {
        code: 0,
        data: { book_list: [{ book_id: makeBookId(1000 + status * 10 + page) }], has_more: hasMore },
      },
    };
  };

  await supplementCatalog(catalog, books, [], [{ gender: '1', cid: '261' }], {
    request,
    clock: () => Date.parse('2026-12-03T05:00:00Z'),
    limits: LEGACY_PILOT_LIMITS,
  });
  // Legacy cursor next=7 upgraded to deepest=6 (pages 3..6), deep scan revisited 6 then read 7 (has_more=false -> reset next=0),
  // then midrange filled remaining unknown-date pages 3, 4, 5 in ascending order!
  assert.equal(catalog.supplement.cursors['1/261/0'].next, 0);
  assert.equal(catalog.supplement.midrange['1/261/0'].deepest, 7);
  assert.deepEqual(calls.filter((c) => c.startsWith('0:')), ['0:6', '0:7', '0:3', '0:4', '0:5']);
  assert.equal(catalog.supplement.midrange['1/261/0'].pages[3], '2026-12-03');
  assert.equal(catalog.supplement.midrange['1/261/0'].pages[6], '2026-12-03');
  assert.equal(catalog.supplement.midrange['1/261/0'].pages[7], '2026-12-03');
  // 1/261/1 started from completed reset cursor (0) -> builds midrange history starting from deep scan pages >= 3.
  assert.equal(catalog.supplement.midrange['1/261/1'].deepest, 6);
  assert.equal(catalog.supplement.midrange['1/261/1'].pages[3], '2026-12-03');
});

test('all-known midrange page still updates its read date and advances', async () => {
  const knownId = makeBookId(2001);
  const books = new Map([[reported, {}], [knownId, { readers: 15000 }]]);
  const catalog = {
    supplement: {
      pending: {},
      cursors: {
        '1/261/0': { next: 0, completed: '2026-12-10', day: '2026-12-10', signature: '' },
        '1/261/1': { next: 0, completed: '2026-12-10', day: '2026-12-10', signature: '' },
      },
      midrange: {
        '1/261/0': { deepest: 4, pages: { 3: '2026-12-01', 4: '2026-12-02' } },
        '1/261/1': { deepest: -1, pages: {} },
      },
    },
  };
  let detailCalls = 0;
  const request = async (url) => {
    const q = new URL(url).searchParams;
    if (q.get('bookId')) {
      detailCalls++;
      return { data: { code: 0, data: {} } };
    }
    const page = Number(q.get('page_index'));
    return {
      data: {
        code: 0,
        data: { book_list: [{ book_id: page === 3 ? knownId : makeBookId(2000 + page) }], has_more: true },
      },
    };
  };
  for (let pg = 4; pg <= 4; pg++) books.set(makeBookId(2000 + pg), { readers: 15000 });

  await supplementCatalog(catalog, books, [], [{ gender: '1', cid: '261' }], {
    request,
    clock: () => Date.parse('2026-12-10T05:00:00Z'),
  });
  assert.equal(detailCalls, 0);
  assert.equal(catalog.supplement.midrange['1/261/0'].pages[3], '2026-12-10');
  assert.equal(catalog.supplement.midrange['1/261/0'].pages[4], '2026-12-10');
});

test('skips duplicate, empty, malformed, and failed midrange pages within a run while preserving due state for next run', async () => {
  const books = new Map([[reported, {}]]);
  for (let i = 0; i < 20; i++) books.set(makeBookId(3000 + i), { readers: 12000 });
  const catalog = {
    supplement: {
      pending: {},
      cursors: {
        '1/261/0': { next: 0, completed: '2026-12-10', day: '2026-12-10', signature: '' },
        '1/261/1': { next: 0, completed: '2026-12-10', day: '2026-12-10', signature: '' },
      },
      midrange: {
        '1/261/0': {
          deepest: 7,
          pages: { 3: '2026-12-01', 4: '2026-12-01', 5: '2026-12-01', 6: '2026-12-01', 7: '2026-12-01' },
        },
        '1/261/1': { deepest: -1, pages: {} },
      },
    },
  };
  let run = 1;
  const attemptsRun1 = [];
  const attemptsRun2 = [];
  const request = async (url) => {
    const page = Number(new URL(url).searchParams.get('page_index'));
    (run === 1 ? attemptsRun1 : attemptsRun2).push(page);
    if (run === 1) {
      if (page === 3) return { data: { code: 0, data: { book_list: [{ book_id: makeBookId(3001) }], has_more: true } } };
      if (page === 4) return { data: { code: 0, data: { book_list: [{ book_id: makeBookId(3001) }], has_more: true } } }; // duplicate of page 3
      if (page === 5) return { data: { code: 0, data: { book_list: [], has_more: true } } }; // empty
      if (page === 6) return { data: { code: 0, data: { book_list: [{ book_id: makeBookId(3002) }] } } }; // missing has_more
      if (page === 7) throw new Error('network timeout'); // failed
    }
    return { data: { code: 0, data: { book_list: [{ book_id: makeBookId(3000 + page) }], has_more: true } } };
  };

  await supplementCatalog(catalog, books, [], [{ gender: '1', cid: '261' }], {
    request,
    clock: () => Date.parse('2026-12-10T05:00:00Z'),
  });
  assert.deepEqual(attemptsRun1, [3, 4, 5, 6, 7]);
  assert.equal(catalog.supplement.midrange['1/261/0'].pages[3], '2026-12-10');
  assert.equal(catalog.supplement.midrange['1/261/0'].pages[4], '2026-12-01');
  assert.equal(catalog.supplement.midrange['1/261/0'].pages[5], '2026-12-01');
  assert.equal(catalog.supplement.midrange['1/261/0'].pages[6], '2026-12-01');
  assert.equal(catalog.supplement.midrange['1/261/0'].pages[7], '2026-12-01');

  run = 2;
  catalog.supplement.cursors['1/261/0'].completed = '2026-12-11';
  catalog.supplement.cursors['1/261/1'].completed = '2026-12-11';
  await supplementCatalog(catalog, books, [], [{ gender: '1', cid: '261' }], {
    request,
    clock: () => Date.parse('2026-12-11T05:00:00Z'),
  });
  assert.deepEqual(attemptsRun2, [4, 5, 6, 7]);
  for (const pg of [4, 5, 6, 7]) assert.equal(catalog.supplement.midrange['1/261/0'].pages[pg], '2026-12-11');
});

test('explicit rate limit during midrange stops extra traffic and keeps the interrupted page due', async () => {
  const newBook = makeBookId(4003);
  const books = new Map([[reported, {}], [makeBookId(4000), { readers: 9000 }]]);
  const catalog = {
    supplement: {
      pending: {},
      cursors: {
        '1/261/0': { next: 0, completed: '2026-12-10', day: '2026-12-10', signature: '' },
        '1/261/1': { next: 0, completed: '2026-12-10', day: '2026-12-10', signature: '' },
      },
      midrange: {
        '1/261/0': { deepest: 5, pages: { 3: '2026-12-01', 4: '2026-12-01', 5: '2026-12-01' } },
        '1/261/1': { deepest: -1, pages: {} },
      },
    },
  };
  const calls = [];
  const request = async (url) => {
    const q = new URL(url).searchParams;
    if (q.get('bookId')) {
      calls.push(`detail:${q.get('bookId')}`);
      return { data: { code: 0, data: { bookId: q.get('bookId'), bookName: 'x', readCount: '9000' } } };
    }
    const page = Number(q.get('page_index'));
    calls.push(`page:${page}`);
    if (page === 4) throw Object.assign(new Error('HTTP 429'), { rateLimited: true });
    return { data: { code: 0, data: { book_list: [{ book_id: newBook }], has_more: true } } };
  };

  const res = await supplementCatalog(catalog, books, [], [{ gender: '1', cid: '261' }], {
    request,
    clock: () => Date.parse('2026-12-10T05:00:00Z'),
  });
  assert.equal(res.rateLimited, true);
  assert.deepEqual(calls, ['page:3', 'page:4']); // Detail check for newBook also paused on 429
  assert.equal(catalog.supplement.midrange['1/261/0'].pages[3], '2026-12-10');
  assert.equal(catalog.supplement.midrange['1/261/0'].pages[4], '2026-12-01');
  assert.equal(catalog.supplement.pending[newBook].source, 'midrange');
});

test('same-day rerun enforces the daily 22-page midrange and 28-page deep caps without re-granting budget', async () => {
  const books = new Map([[reported, {}]]);
  for (let i = 0; i < 60; i++) books.set(makeBookId(5000 + i), { readers: 9000 });
  const catalog = {
    supplement: {
      pending: {},
      cursors: {
        '1/261/0': { next: 3, day: '2026-12-09', signature: '' },
        '1/261/1': { next: 3, day: '2026-12-09', signature: '' },
        '0/748/0': { next: 3, day: '2026-12-09', signature: '' },
        '0/748/1': { next: 3, day: '2026-12-09', signature: '' },
      },
      midrange: {
        '1/261/0': { deepest: 30, pages: makeSlicePages(30, '2026-12-01') },
        '1/261/1': { deepest: 30, pages: makeSlicePages(30, '2026-12-01') },
        '0/748/0': { deepest: 30, pages: makeSlicePages(30, '2026-12-01') },
        '0/748/1': { deepest: 30, pages: makeSlicePages(30, '2026-12-01') },
      },
    },
  };
  let listCalls = 0;
  const taxonomy = [{ gender: '1', cid: '261' }, { gender: '0', cid: '748' }];
  const request = async (url) => {
    listCalls++;
    const q = new URL(url).searchParams;
    const tag = `${q.get('category_id')}${q.get('creation_status')}${q.get('page_index')}`;
    const id = String(7500000000000000000n + BigInt(Number(tag)));
    books.set(id, { readers: 9000 });
    return { data: { code: 0, data: { book_list: [{ book_id: id }], has_more: true } } };
  };
  const now = Date.parse('2026-12-10T05:00:00Z');
  const first = await supplementCatalog(catalog, books, [], taxonomy, { request, clock: () => now, limits: LEGACY_PILOT_LIMITS });
  assert.equal(first.summary.deepPages, 28);
  assert.equal(first.summary.midrangePages, 22);
  assert.equal(first.summary.pages, 50);
  assert.equal(listCalls, 50);

  const second = await supplementCatalog(catalog, books, [], taxonomy, { request, clock: () => now + 60_000, limits: LEGACY_PILOT_LIMITS });
  assert.equal(listCalls, 50);
  assert.equal(second.summary.pages, 50);
  assert.equal(second.summary.midrangePages, 22);
});

test('shrinks deepest page when list ends early and re-expands when deep scan extends further later', async () => {
  const books = new Map([[reported, {}]]);
  for (let i = 0; i < 40; i++) books.set(makeBookId(6000 + i), { readers: 9000 });
  const catalog = {
    supplement: {
      pending: {},
      cursors: {
        '1/261/0': { next: 0, completed: '2026-12-10', day: '2026-12-10', signature: '' },
        '1/261/1': { next: 0, completed: '2026-12-10', day: '2026-12-10', signature: '' },
      },
      midrange: {
        '1/261/0': {
          deepest: 135,
          pages: makeSlicePages(135, '2026-12-08', { 20: '2026-12-01', 120: '2026-12-01' }),
        },
        '1/261/1': { deepest: -1, pages: {} },
      },
    },
  };
  const readPages = [];
  let expanded = false;
  const request = async (url) => {
    const page = Number(new URL(url).searchParams.get('page_index'));
    readPages.push(page);
    const id = makeBookId(6000 + (page % 30));
    if (!expanded) {
      // Page index 20 (1-based 21) returns has_more=false -> shrinks deepest from 135 to 20.
      return { data: { code: 0, data: { book_list: [{ book_id: id }], has_more: page !== 20 } } };
    }
    return { data: { code: 0, data: { book_list: [{ book_id: id }], has_more: true } } };
  };

  const res1 = await supplementCatalog(catalog, books, [], [{ gender: '1', cid: '261' }], {
    request,
    clock: () => Date.parse('2026-12-10T05:00:00Z'),
  });
  assert.deepEqual(readPages, [20]); // 120 excluded after shrink!
  assert.equal(catalog.supplement.midrange['1/261/0'].deepest, 20);
  assert.equal(res1.summary.slices['1/261/0'].duePages, 0);

  // Later deep scan discovers pages 21..22 -> expands deepest back outward to 22.
  expanded = true;
  assert.equal(
    recordSlicePageSuccess(catalog, { gender: '1', cid: '261', status: 0 }, 21, '2026-12-11', {
      hasMore: true,
      signature: makeBookId(6021),
    }),
    true
  );
  assert.equal(
    recordSlicePageSuccess(catalog, { gender: '1', cid: '261', status: 0 }, 22, '2026-12-11', {
      hasMore: true,
      signature: makeBookId(6022),
    }),
    true
  );
  assert.equal(catalog.supplement.midrange['1/261/0'].deepest, 22);
});

test('distributes midrange quota fairly across 4 slices by round-robin and preserves backlog priority', async () => {
  const books = new Map([[reported, {}]]);
  const catalog = {
    supplement: {
      pending: {},
      cursors: {
        '1/261/0': { next: 0, completed: '2026-12-10', day: '2026-12-10', signature: '' },
        '1/261/1': { next: 0, completed: '2026-12-10', day: '2026-12-10', signature: '' },
        '0/748/0': { next: 0, completed: '2026-12-10', day: '2026-12-10', signature: '' },
        '0/748/1': { next: 0, completed: '2026-12-10', day: '2026-12-10', signature: '' },
      },
      midrange: {
        '1/261/0': { deepest: 30, pages: makeSlicePages(30, '2026-12-01', { 12: '2026-11-28', 15: '2026-11-28' }) },
        '1/261/1': { deepest: 30, pages: makeSlicePages(30, '2026-12-01') },
        '0/748/0': { deepest: 4, pages: makeSlicePages(4, '2026-12-01') }, // Small finished slice: only 2 due pages
        '0/748/1': { deepest: 30, pages: makeSlicePages(30, '2026-12-01') },
      },
    },
  };
  const pickedBySlice = { '1/261/0': [], '1/261/1': [], '0/748/0': [], '0/748/1': [] };
  const taxonomy = [{ gender: '1', cid: '261' }, { gender: '0', cid: '748' }];
  const request = async (url) => {
    const q = new URL(url).searchParams;
    const key = `${q.get('gender')}/${q.get('category_id')}/${q.get('creation_status')}`;
    const page = Number(q.get('page_index'));
    pickedBySlice[key].push(page);
    const id = String(7600000000000000000n + BigInt(Number(`${q.get('category_id')}${q.get('creation_status')}${page}`)));
    books.set(id, { readers: 9000 });
    return { data: { code: 0, data: { book_list: [{ book_id: id }], has_more: true } } };
  };

  // Day 1: 0/748/0 gets its 2 pages immediately in rounds 1 & 2 instead of starving; remaining quota splits fairly.
  await supplementCatalog(catalog, books, [], taxonomy, {
    request,
    clock: () => Date.parse('2026-12-10T05:00:00Z'),
    limits: LEGACY_PILOT_LIMITS,
  });
  assert.equal(pickedBySlice['1/261/0'][0], 12); // Oldest lastDay (2026-11-28) picked before 2026-12-01, ascending page
  assert.equal(pickedBySlice['1/261/0'][1], 15);
  assert.deepEqual(pickedBySlice['0/748/0'], [3, 4]);
  assert.equal(pickedBySlice['1/261/0'].length, 8);
  assert.equal(pickedBySlice['1/261/1'].length, 6);
  assert.equal(pickedBySlice['0/748/1'].length, 6);

  // Day 2 with equal large backlogs across all 4 slices: 22 pages split 6, 6, 5, 5 from saved offset, then 5, 5, 6, 6.
  const catalog2 = {
    supplement: {
      pending: {},
      cursors: {
        '1/261/0': { next: 0, completed: '2026-12-10', day: '2026-12-10', signature: '' },
        '1/261/1': { next: 0, completed: '2026-12-10', day: '2026-12-10', signature: '' },
        '0/748/0': { next: 0, completed: '2026-12-10', day: '2026-12-10', signature: '' },
        '0/748/1': { next: 0, completed: '2026-12-10', day: '2026-12-10', signature: '' },
      },
      midrange: {
        '1/261/0': { deepest: 30, pages: makeSlicePages(30, '2026-12-01') },
        '1/261/1': { deepest: 30, pages: makeSlicePages(30, '2026-12-01') },
        '0/748/0': { deepest: 30, pages: makeSlicePages(30, '2026-12-01') },
        '0/748/1': { deepest: 30, pages: makeSlicePages(30, '2026-12-01') },
      },
    },
  };
  const counts1 = await supplementCatalog(catalog2, books, [], taxonomy, {
    request,
    clock: () => Date.parse('2026-12-10T05:00:00Z'),
    limits: LEGACY_PILOT_LIMITS,
  });
  assert.deepEqual(
    ['1/261/0', '1/261/1', '0/748/0', '0/748/1'].map((k) => counts1.summary.slices[k].midrangeOkPages),
    [6, 6, 5, 5]
  );
  catalog2.supplement.cursors['1/261/0'].completed = '2026-12-11';
  catalog2.supplement.cursors['1/261/1'].completed = '2026-12-11';
  catalog2.supplement.cursors['0/748/0'].completed = '2026-12-11';
  catalog2.supplement.cursors['0/748/1'].completed = '2026-12-11';
  const counts2 = await supplementCatalog(catalog2, books, [], taxonomy, {
    request,
    clock: () => Date.parse('2026-12-11T05:00:00Z'),
    limits: LEGACY_PILOT_LIMITS,
  });
  assert.deepEqual(
    ['1/261/0', '1/261/1', '0/748/0', '0/748/1'].map((k) => counts2.summary.slices[k].midrangeOkPages),
    [5, 5, 6, 6]
  );

  // Backlog priority: when 205 pending candidates already consume the 200-check budget, midrange leaves its quota idle.
  const backlogCatalog = {
    supplement: {
      pending: Object.fromEntries(
        Array.from({ length: 205 }, (_, i) => [makeBookId(8000 + i), { source: 'hot', foundAt: '2026-12-01', nextCheck: '2026-12-10' }])
      ),
      cursors: {
        '1/261/0': { next: 0, completed: '2026-12-10', day: '2026-12-10', signature: '' },
        '1/261/1': { next: 0, completed: '2026-12-10', day: '2026-12-10', signature: '' },
      },
      midrange: {
        '1/261/0': { deepest: 10, pages: makeSlicePages(10, '2026-12-01') },
        '1/261/1': { deepest: -1, pages: {} },
      },
    },
  };
  let backlogListCalls = 0;
  const backlogRes = await supplementCatalog(backlogCatalog, books, [], [{ gender: '1', cid: '261' }], {
    request: async (url) => {
      const id = new URL(url).searchParams.get('bookId');
      if (!id) {
        backlogListCalls++;
        return { data: { code: 0, data: { book_list: [], has_more: true } } };
      }
      return { data: { code: 0, data: { bookId: id, bookName: '积压书', readCount: '9000' } } };
    },
    clock: () => Date.parse('2026-12-10T05:00:00Z'),
    limits: LEGACY_PILOT_LIMITS,
  });
  assert.equal(backlogRes.summary.checks, 200);
  assert.equal(backlogRes.summary.midrangePages, 0);
  assert.equal(backlogListCalls, 0);
});

test('all-category waterline stop halts deep scan below 8000 readers and shrinks deepest page', async () => {
  const books = new Map([[reported, {}]]);
  const catalog = {
    supplement: {
      pending: {},
      cursors: {
        '0/246/0': { next: 5, day: '2026-12-09', signature: '' },
        '0/246/1': { next: 0, completed: '2026-12-10', day: '2026-12-10', signature: '' },
      },
      midrange: {
        '0/246/0': { deepest: 12, pages: makeSlicePages(12, '2026-12-09') },
        '0/246/1': { deepest: -1, pages: {} },
      },
    },
  };
  const pagesRead = [];
  const request = async (url) => {
    const q = new URL(url).searchParams;
    const bookId = q.get('bookId');
    if (bookId) return { data: { code: 0, data: { bookId, bookName: '宫斗书', readCount: '9000' } } };
    const page = Number(q.get('page_index'));
    pagesRead.push(page);
    const id = makeBookId(9000 + page);
    books.set(id, { readers: 9000 });
    const reads = page >= 5 ? '7500人在读' : '9000人在读';
    return { data: { code: 0, data: { book_list: [{ book_id: id, read_count: reads }], has_more: true } } };
  };
  await supplementCatalog(catalog, books, [], [{ gender: '0', cid: '246' }], {
    request,
    clock: () => Date.parse('2026-12-10T05:00:00Z'),
  });
  // Cross-day revisit pg=4 (9000 >= 8000), pg=5 (7500 -> streak 1), pg=6 (7500 -> streak 2 -> stop & shrink deepest to 6!)
  assert.deepEqual(pagesRead, [4, 5, 6]);
  assert.equal(catalog.supplement.cursors['0/246/0'].next, 0);
  assert.equal(catalog.supplement.cursors['0/246/0'].completed, '2026-12-10');
  assert.equal(catalog.supplement.midrange['0/246/0'].deepest, 6);
});

test('sdk-category stream discovers platform=1 books, respects string has_more, and advances word_count', async () => {
  const sdkBook = makeBookId(9501);
  const tailBook = makeBookId(9502);
  const books = new Map([[reported, {}]]);
  const catalog = {};
  const sdkRequests = [];
  const request = async (url) => {
    if (url.includes('/api/book/info')) {
      const id = new URL(url).searchParams.get('bookId');
      return { data: { code: 0, data: { bookId: id, bookName: '渠道高在读书', readCount: '130862' } } };
    }
    if (url.includes('new_category/book_list/v1')) {
      const q = new URL(url).searchParams;
      const offset = Number(q.get('offset'));
      const wc = Number(q.get('word_count') || 0);
      const status = Number(q.get('creation_status'));
      sdkRequests.push({ status, wc, offset });
      if (status === 0 && wc === 0 && offset === 900) {
        return { data: { code: 0, data: { has_more: '1', data: [{ book_id: sdkBook, read_count: '130862', score: '9.4' }] } } };
      }
      if (status === 0 && wc === 1) {
        return { data: { code: 0, data: { has_more: '0', data: [{ book_id: tailBook, read_count: '5000', score: '8.1' }] } } };
      }
      return { data: { code: 0, data: { has_more: '0', data: [] } } };
    }
    return { data: { code: 0, data: { book_list: [], has_more: false } } };
  };

  // Pre-seed cursor at offset=900 so nextOffset=1000 triggers word_count=1 rollover on next request.
  catalog.supplement = {
    pending: {},
    cursors: { '1/261/0': { next: 0, completed: '2026-12-10' }, '1/261/1': { next: 0, completed: '2026-12-10' } },
    sdkCursors: { '1/261/0': { offset: 900, wc: 0, belowStreak: 0 }, '1/261/1': { offset: 0, wc: 0, completed: '2026-12-10' } },
    midrange: {},
  };

  const res = await supplementCatalog(catalog, books, [], [{ gender: '1', cid: '261' }], {
    request,
    clock: () => Date.parse('2026-12-10T05:00:00Z'),
    sdkEnabled: true,
    limits: { sdkSliceLimit: 3 },
  });
  assert.deepEqual(sdkRequests, [
    { status: 0, wc: 0, offset: 900 },
    { status: 0, wc: 1, offset: 0 },
  ]);
  assert.equal(books.get(sdkBook).discoveredVia, 'sdk-category');
  assert.equal(books.get(sdkBook).score, 9.4);
  assert.equal(books.has(tailBook), false);
  assert.equal(catalog.supplement.sdkCursors['1/261/0'].completed, '2026-12-10');
  assert.equal(res.summary.sdkPages, 2);
});

test('default cloud cruise limits enforce sdk=120, deep=180, midrange=160, page=460, check=500', async () => {
  assert.deepEqual(
    [DEFAULT_LIMITS.sdkPageLimit, DEFAULT_LIMITS.deepPageLimit, DEFAULT_LIMITS.midrangePageLimit, DEFAULT_LIMITS.pageLimit, DEFAULT_LIMITS.checkLimit],
    [120, 180, 160, 460, 500]
  );
  const books = new Map([[reported, {}]]);
  const taxonomy = Array.from({ length: 20 }, (_, i) => ({ gender: i < 10 ? '1' : '0', cid: String(100 + i) }));
  const catalog = {
    supplement: {
      pending: {},
      cursors: {},
      sdkCursors: {},
      midrange: {},
    },
  };
  for (const s of taxonomy) {
    for (const status of [0, 1]) {
      const k = `${s.gender}/${s.cid}/${status}`;
      catalog.supplement.cursors[k] = { next: 3, day: '2026-12-09', signature: '' };
      catalog.supplement.midrange[k] = { deepest: 30, pages: makeSlicePages(30, '2026-12-01') };
    }
  }
  let seq = 1;
  const request = async (url) => {
    const id = makeBookId(100000 + seq++);
    books.set(id, { readers: 12000 });
    if (url.includes('new_category/book_list/v1')) {
      return { data: { code: 0, data: { has_more: '1', data: [{ book_id: id, read_count: '12000' }] } } };
    }
    return { data: { code: 0, data: { book_list: [{ book_id: id, read_count: '12000' }], has_more: true } } };
  };
  const res = await supplementCatalog(catalog, books, [], taxonomy, {
    request,
    clock: () => Date.parse('2026-12-10T05:00:00Z'),
    sdkEnabled: true,
  });
  assert.equal(res.summary.sdkPages, 120);
  assert.equal(res.summary.deepPages, 180);
  assert.equal(res.summary.midrangePages, 160);
  assert.equal(res.summary.pages, 460);
});

test('oldest known pages lead across slices while undated pages rotate', () => {
  const rows = [
    {key:'a', page:3, age:7},
    {key:'b', page:4, age:12},
    {key:'b', page:5, age:11},
    {key:'c', page:3, age:null},
    {key:'d', page:3, age:6},
    {key:'c', page:4, age:null},
    {key:'d', page:4, age:null},
  ];
  assert.deepEqual(orderDue(rows).map(({key, page}) => key + page), ['b4','c3','b5','d4','a3','c4']);
  const ties = [{key:'a',page:3,age:12},{key:'b',page:3,age:12}];
  assert.deepEqual(orderDue(ties, 1).map(({key}) => key), ['b','a']);
});

test('midrange keeps original newly due count and moves past a failed oldest page', async () => {
  const today = '2026-12-16';
  const now = Date.parse(today + 'T05:00:00Z');
  const books = new Map([[reported, {}]]);
  const catalog = {supplement:{midrange:{
    '1/261/0':{deepest:3,pages:{3:'2026-12-09'}},
    '1/261/1':{deepest:3,pages:{3:'2026-12-04'}},
    '1/262/0':{deepest:3,pages:{3:'2026-99-01'}},
    '1/263/0':{deepest:3,pages:{3:'2026-12-09'}}, // Inactive category excluded from the due count.
  }}};
  const reads = [];
  const options = {
    phases:['midrange'], clock:()=>now, limits:{midrangePageLimit:3},
    async request(url) {
      const q = new URL(url).searchParams;
      const key = [q.get('gender'),q.get('category_id'),q.get('creation_status')].join('/');
      reads.push(key);
      if (key === '1/261/1') throw new Error('page unavailable');
      const book_id = makeBookId(500 + reads.length);
      books.set(book_id, {});
      return {data:{code:0,data:{book_list:[{book_id}],has_more:true}}};
    },
  };
  const taxonomy = [261,262].map(cid=>({gender:1,cid}));
  await supplementCatalog(catalog, books, [], taxonomy, options);
  assert.deepEqual(reads, ['1/261/1','1/262/0','1/261/0']);
  assert.equal(catalog.supplement.midrange['1/261/1'].pages[3], '2026-12-04');
  const result = catalog.healthV1[today].midrange;
  assert.equal(result.newDuePages, 1);
  assert.equal(result.unknownPages, 0);
  assert.equal(result.duePages, 1);
  assert.equal(result.oldestDays, 12);
  assert.equal(result.okPages, 2);
  await supplementCatalog(catalog, books, [], taxonomy, options);
  assert.equal(reads.length, 3);
  assert.equal(catalog.healthV1[today].midrange.newDuePages, 1);
});

test('midrange drops a result that arrives across the Beijing business day boundary', async () => {
  const day = '2026-12-16';
  const past = '2026-12-07';
  const catalog = {supplement:{midrange:{'1/261/0':{deepest:4,pages:{3:past,4:past}}}}};
  const books = new Map([[reported, {}]]);
  const candidate = makeBookId(999);
  let now = Date.parse(day + 'T23:59:59+08:00');
  let requests = 0;
  await supplementCatalog(catalog, books, [], [{gender:1,cid:261}], {
    phases:['midrange'], clock:()=>now,
    async request() {
      requests++;
      now += 1_000;
      return {data:{code:0,data:{book_list:[{book_id:candidate}],has_more:true}}};
    },
  });
  assert.equal(requests,1);
  assert.equal(catalog.supplement.midrange['1/261/0'].pages[3],past);
  assert.equal(catalog.supplement.pending[candidate],undefined);
  assert.equal(catalog.healthV1[day].midrange.okPages,0);
});
