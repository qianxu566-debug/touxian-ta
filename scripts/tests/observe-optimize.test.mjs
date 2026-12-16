import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  applyDetailToBook,
  bestCoverExpiryMs,
  cnDay,
  coverAssetKey,
  fetchJson,
  readGzJson,
  sanitizeImageUrl,
  updateCoverUrl,
  writeGzJson,
  writeReader,
} from '../lib.mjs';
import { backfillScores } from '../backfill-scores.mjs';
import { supplementCatalog } from '../verify-candidates.mjs';
import { evaluateRunNeeded } from '../check-run-needed.mjs';

test('readership writes keep the count, timestamp, and source together', () => {
  const book = { id: '7000000000000000001' };
  const rank = { count: 4049985, at: '2026-12-14T05:24:00+08:00', source: 'rank' };
  const library = { count: 4050000, at: '2026-12-14T05:24:55+08:00', source: 'library' };
  assert.equal(writeReader(book, rank), true);
  assert.equal(writeReader(book, library), false);
  assert.deepEqual(book.readerSample, rank);
  assert.equal(book.readers, rank.count);
  assert.equal(book.observed, rank.at);

  const detail = { count: 3929003, at: '2026-12-14T05:25:00+08:00', source: 'detail' };
  assert.equal(writeReader(book, detail), true);
  assert.equal(writeReader(book, {...rank, at: '2026-12-14T05:26:00+08:00'}), false);
  assert.deepEqual(book.readerSample, detail);
  assert.equal(writeReader(book, {...library, at: '2026-12-15T05:24:55+08:00'}), true);
  assert.equal(book.detailVerifiedDay, undefined);
});

test('reader samples prioritize the official window and validate raw detail counts', () => {
  const book = { id: '7000000000000000001' };
  const early = { count: 3987654, at: '2026-12-14T00:24:00+08:00', source: 'detail' };
  const rank = { count: 4049985, at: '2026-12-14T05:24:00+08:00', source: 'rank' };
  assert.equal(writeReader(book, early), true);
  assert.equal(writeReader(book, rank), true);
  assert.equal(writeReader(book, {...rank, count: 4050001, at: '2026-12-14T05:25:00'}), false);
  assert.deepEqual(book.readerSample, rank);

  const at = '2026-12-14T05:25:00+08:00';
  for (const readCount of [null, '', true, [], -1, '9007199254740992']) {
    applyDetailToBook(book, {bookId: book.id, readCount}, at);
  }
  applyDetailToBook(book, {bookId: '7000000000000000002', readCount: '0'}, at);
  assert.deepEqual(book.readerSample, rank);
  applyDetailToBook(book, {bookId: book.id, readCount: '4050000'}, at);
  assert.deepEqual(book.readerSample, {count: 4050000, at, source: 'detail'});
});

test('lib rejects fanqiesdkpic.com covers, strips legacy ones, and prioritizes 7-day fqnovelpic.com over 24h links', () => {
  const now = Date.now();
  const exp24h = Math.floor((now + 24 * 3600 * 1000) / 1000);
  const exp168h = Math.floor((now + 168 * 3600 * 1000) / 1000);
  const exp720h = Math.floor((now + 720 * 3600 * 1000) / 1000);
  const sdkUrl = `https://p3-fanqiesdk-sign.fanqiesdkpic.com/novel-pic/abc~tplv-resize:225:0.webp?x-expires=${exp720h}`;
  const webLongUrl = `https://p3-reading-sign.fqnovelpic.com/novel-pic/abc.image?x-expires=${exp168h}`;
  const webShortUrl = `https://p6-novel-sign.byteimg.com/novel-pic/abc.image?x-expires=${exp24h}`;

  assert.equal(sanitizeImageUrl(sdkUrl), '');
  assert.equal(sanitizeImageUrl(webLongUrl), webLongUrl);
  assert.equal(sanitizeImageUrl(webShortUrl), webShortUrl);
  assert.equal(sanitizeImageUrl('https://evil.example.com/pic.jpg'), '');

  const legacyBook = { id: '7000000000000000001', longCoverUrl: sdkUrl };
  assert.equal(bestCoverExpiryMs(legacyBook), 0);
  assert.equal(updateCoverUrl(legacyBook, webShortUrl, now), true);
  assert.equal(legacyBook.longCoverUrl, undefined);
  assert.equal(legacyBook.freshCoverUrl, webShortUrl);
  assert.equal(bestCoverExpiryMs(legacyBook), exp24h * 1000);

  assert.equal(updateCoverUrl(legacyBook, webLongUrl, now), true);
  assert.equal(legacyBook.longCoverUrl, webLongUrl);
  assert.equal(bestCoverExpiryMs(legacyBook), exp168h * 1000);
});

test('observe.mjs skips exact rank pre-observed books while keeping incomplete, conflict, and expiring books', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observe-preobs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const date = cnDay();
  const now = Date.parse(date + 'T06:23:00+08:00');
  const iso = new Date(now).toISOString();
  const exp7d = `https://p3-reading-sign.fqnovelpic.com/cover7d.webp?x-expires=${Math.floor((now + 168 * 3600 * 1000) / 1000)}`;
  const exp6h = `https://p6-novel-sign.byteimg.com/cover6h.image?x-expires=${Math.floor((now + 6 * 3600 * 1000) / 1000)}`;

  const idSkip = '7000000000000000011';
  const idNoChannel = '7000000000000000012';
  const idConflict = '7000000000000000013';
  const idExpiring = '7000000000000000014';
  const idAlreadyObsExpiring = '7000000000000000015';

  const catalog = path.join(dir, 'catalog.gz');
  writeGzJson(catalog, {
    books: [
      {
        id: idSkip,
        title: 'PreObserved',
        readers: 50000,
        readerSample: {count: 50000, at: iso, source: 'rank'},
        words: 300000,
        lastUpdate: 1750000000,
        status: '连载中',
        observed: iso,
        channelChecked: iso,
        rankObservedDay: date,
        longCoverUrl: exp7d,
      },
      {
        id: idNoChannel,
        title: 'NoChannel',
        readers: 40000,
        words: 200000,
        lastUpdate: 1750000000,
        status: '连载中',
        observed: iso,
        rankObservedDay: date,
        longCoverUrl: exp7d,
      },
      {
        id: idConflict,
        title: 'Conflict',
        readers: 30000,
        words: 150000,
        lastUpdate: 1750000000,
        status: '已完结',
        observed: iso,
        channelChecked: iso,
        rankObservedDay: date,
        unavailDays: 1,
        longCoverUrl: exp7d,
      },
      {
        id: idExpiring,
        title: 'ExpiringCover',
        readers: 20000,
        words: 120000,
        lastUpdate: 1750000000,
        status: '已完结',
        observed: iso,
        channelChecked: iso,
        rankObservedDay: date,
        freshCoverUrl: exp6h,
      },
      {
        id: idAlreadyObsExpiring,
        title: 'AlreadyObservedTodayButExpiringCover',
        readers: 18000,
        words: 110000,
        lastUpdate: 1750000000,
        status: '已完结',
        observed: iso,
        channelChecked: iso,
        detailVerifiedDay: date,
        freshCoverUrl: exp6h,
      },
    ],
  });
  writeGzJson(path.join(dir, 'data', 'days', `${date}.json.gz`), {
    date,
    sourceById: { [idAlreadyObsExpiring]: 'detail' },
    rows: { [idAlreadyObsExpiring]: [Math.floor(now / 1000) - 3600, 18000, 110000] },
    unavailable: [],
  });
  writeGzJson(path.join(dir, 'history', `${date}.json.gz`), {
    scopes: [{ ok: true, rows: [{ id: idConflict }] }],
  });

  const callsLog = path.join(dir, 'calls.log');
  const mock = path.join(dir, 'mock-fetch.mjs');
  fs.writeFileSync(
    mock,
    `
import fs from 'node:fs';
Date.now = () => ${now};
globalThis.fetch = async (url) => {
  const u = new URL(url);
  if (u.pathname.includes('/api/book/info')) {
    const id = u.searchParams.get('bookId');
    fs.appendFileSync(${JSON.stringify(callsLog)}, id + '\\n');
    return Response.json({
      code: 0,
      data: {
        bookId: id,
        bookName: 'Book ' + id,
        readCount: id === '${idAlreadyObsExpiring}' ? '7999' : '61000',
        thumbUrl: 'https://p3-reading-sign.fqnovelpic.com/cover.jpg',
        wordNumber: '250000',
        lastPublishTime: '1750001000',
        creationStatus: '1',
      },
    });
  }
  return Response.json({ code: 0, data: { visibility_status: 1 } });
};
`
  );

  const script = fileURLToPath(new URL('../observe.mjs', import.meta.url));
  const out = execFileSync(
    process.execPath,
    ['--import', pathToFileURL(mock).href, script, catalog, '--max-minutes=1', '--delay=0'],
    { cwd: dir, encoding: 'utf8' }
  );
  const summaryLine = out.trim().split(/\r?\n/).pop();
  const summary = JSON.parse(summaryLine);
  assert.equal(summary.rankPreObserved, 1);

  const calledIds = fs.readFileSync(callsLog, 'utf8').trim().split(/\r?\n/).sort();
  assert.deepEqual(calledIds, [idNoChannel, idConflict, idExpiring, idAlreadyObsExpiring].sort());

  const snap = readGzJson(path.join(dir, 'data', 'days', `${date}.json.gz`));
  assert.equal(snap.rows[idSkip][1], 50000);
  assert.equal(snap.sourceById[idSkip], 'rank');
  assert.equal(readGzJson(catalog).books.find(book => book.id === idSkip).detailVerifiedDay, undefined);
  assert.equal(snap.rows[idSkip][2], 300000);
  assert.equal(snap.rows[idNoChannel][1], 61000);
  assert.deepEqual(snap.rows[idAlreadyObsExpiring], [Math.floor(now / 1000) - 3600, 18000, 110000]);
  assert.equal(snap.sourceById[idAlreadyObsExpiring], 'detail');
  const refreshOnlyBook = readGzJson(catalog).books.find(book => book.id === idAlreadyObsExpiring);
  assert.equal(refreshOnlyBook.readers, 18000);
  assert.equal(refreshOnlyBook.longCoverUrl, 'https://p3-reading-sign.fqnovelpic.com/cover.jpg');
});

test('observe.mjs --covers-only scrubs legacy fanqiesdkpic.com covers and refreshes directly via Web book/info', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observe-covers-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const date = cnDay();
  const now = Date.now();
  const exp720h = Math.floor((now + 720 * 3600 * 1000) / 1000);
  const exp1h = `https://p6-novel-sign.byteimg.com/old1h.image?x-expires=${Math.floor((now + 3600 * 1000) / 1000)}`;
  const expSdk = `https://p6-fanqiesdk-sign.fanqiesdkpic.com/legacy.webp?x-expires=${exp720h}`;
  const exp24h = Math.floor((now + 24 * 3600 * 1000) / 1000);

  const idLegacySdk = '7000000000000000021';
  const idExpiring = '7000000000000000022';
  const idConflict = '7000000000000000023';
  const idBadCover = '7000000000000000024';

  const catalog = path.join(dir, 'catalog.gz');
  writeGzJson(catalog, {
    books: [
      { id: idLegacySdk, title: 'LegacySdk', readers: 40000, longCoverUrl: expSdk },
      { id: idExpiring, title: 'WebExpiring', readers: 9001, freshCoverUrl: exp1h },
      { id: idConflict, title: 'ConflictBook', readers: 25000, unavailDays: 1, freshCoverUrl: exp1h },
      { id: idBadCover, title: 'Invalid image', readers: 27000, freshCoverUrl: exp1h },
    ],
  });
  writeGzJson(path.join(dir, 'history', `${date}.json.gz`), {
    scopes: [{ ok: true, rows: [{ id: idConflict }] }],
  });

  const dayFile = path.join(dir, 'data', 'days', date + '.json.gz');
  writeGzJson(dayFile, {date, rows: {[idConflict]: [Math.floor(now / 1000), 25000, 1]}, unavailable: []});
  const dayBefore = fs.readFileSync(dayFile);
  const before = readGzJson(catalog);
  const infoCalls = path.join(dir, 'info-calls.log');
  const mock = path.join(dir, 'mock-covers.mjs');
  fs.writeFileSync(
    mock,
    `
import fs from 'node:fs';
globalThis.fetch = async (url) => {
  const u = new URL(url);
  if (u.pathname.includes('/page/data/v1/')) {
    throw new Error('SDK page/data/v1 must not be called during --covers-only: ' + url);
  }
  if (u.pathname.includes('/api/book/info')) {
    const id = u.searchParams.get('bookId');
    fs.appendFileSync(${JSON.stringify(infoCalls)}, id + '\\n');
    if (id === '${idConflict}') return new Response('', {status: 404});
    return Response.json({
      code: 0,
      data: {
        bookId: id,
        bookName: 'Book ' + id,
        readCount: id === '${idExpiring}' ? '7999' : null,
        thumbUrl: id === '${idBadCover}' ? 'https://example.com/invalid.jpg'
          : 'https://p9-novel-sign.byteimg.com/' + id + '.image?x-expires=${exp24h}',
      },
    });
  }
  throw new Error('unexpected url: ' + url);
};
`
  );

  const script = fileURLToPath(new URL('../observe.mjs', import.meta.url));
  execFileSync(
    process.execPath,
    ['--import', pathToFileURL(mock).href, script, catalog, '--covers-only', '--max-minutes=1', '--delay=0'],
    { cwd: dir, encoding: 'utf8' }
  );

  const infoIds = fs.readFileSync(infoCalls, 'utf8').trim().split(/\r?\n/).sort();
  assert.deepEqual(infoIds, [idLegacySdk, idExpiring, idConflict, idBadCover].sort());

  const updated = new Map(readGzJson(catalog).books.map((b) => [b.id, b]));
  const bLegacy = updated.get(idLegacySdk);
  assert.equal(bLegacy.longCoverUrl, undefined);
  assert.match(bLegacy.freshCoverUrl, /byteimg\.com/);

  const bFb = updated.get(idExpiring);
  assert.equal(bFb.readers, 9001);
  assert.match(bFb.freshCoverUrl, /byteimg\.com/);
  assert.deepEqual(fs.readFileSync(dayFile), dayBefore);
  const withoutCover = ({coverUrl, freshCoverUrl, longCoverUrl, ...business}) => business;
  assert.deepEqual([...updated.values()].map(withoutCover), before.books.map(withoutCover));
  assert.equal(updated.get(idBadCover).freshCoverUrl, exp1h);
  assert.equal(readGzJson(catalog).exitsV1, undefined);
});

test('backfillScores enriches in-memory booksMap scores without fanqiesdkpic covers or disk catalog writes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scores-mem-'));
  const prevFetch = globalThis.fetch;
  const prevCwd = process.cwd();
  process.chdir(dir);
  t.after(() => {
    process.chdir(prevCwd);
    globalThis.fetch = prevFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const today = cnDay();
  const now = Date.now();
  const exp720h = Math.floor((now + 720 * 3600 * 1000) / 1000);
  const exp24h = Math.floor((now + 24 * 3600 * 1000) / 1000);
  const metaFile = path.join(dir, 'book-dates.json.gz');
  const idScored = '7000000000000000031';
  const idTier1 = '7000000000000000032';

  writeGzJson(metaFile, {
    [idScored]: { score: 9.0, sc: 100, su: today },
  });

  const booksMap = new Map([
    [idScored, { id: idScored, readers: 12000, freshCoverUrl: `https://p6-novel-sign.byteimg.com/a.image?x-expires=${exp24h}` }],
    [idTier1, { id: idTier1, readers: 15000, freshCoverUrl: `https://p6-novel-sign.byteimg.com/b.image?x-expires=${exp24h}` }],
  ]);
  const diskCatalogPath = path.join(dir, 'catalog.gz');
  const catalogObj = { books: [...booksMap.values()] };

  globalThis.fetch = async () => {
    return Response.json({
      code: 0,
      data: {
        read_count: 999999,
        thumb_url: `https://p9-fanqiesdk-sign.fanqiesdkpic.com/sdk.webp?x-expires=${exp720h}`,
        book_score: { average_score: '9.5', score_count: 555 },
      },
    });
  };

  const summary = await backfillScores({
    catalogPath: diskCatalogPath,
    catalog: catalogObj,
    booksMap,
    writeCatalog: false,
    metaFile,
    limit: 10,
    concurrency: 2,
    delayMs: 0,
  });

  assert.equal(summary.checked, 1);
  assert.equal(summary.coversUpgraded, 0);
  assert.equal(fs.existsSync(diskCatalogPath), false);
  assert.equal(booksMap.get(idTier1).readers, 15000);
  assert.equal(booksMap.get(idTier1).score, 9.5);
  assert.equal(booksMap.get(idTier1).longCoverUrl, undefined);
  assert.match(booksMap.get(idTier1).freshCoverUrl, /byteimg\.com/);
});

test('supplementCatalog Stage A fills missing score without changing readers and ignores fanqiesdkpic.com thumb_url', async () => {
  const now = Date.parse('2026-12-03T06:00:00Z');
  const exp720h = Math.floor((now + 720 * 3600 * 1000) / 1000);
  const existingId = '7000000000000000041';
  const catalog = {
    books: [{ id: existingId, title: 'OldBook', readers: 22000 }],
  };
  const books = new Map(catalog.books.map((b) => [b.id, b]));
  const taxonomy = [{ gender: '1', channel: '男频', cid: '261', name: '都市日常' }];

  const mockRequest = async (url) => {
    if (url.includes('new_category/book_list/v1/')) {
      return {
        data: {
          code: 0,
          data: {
            has_more: '0',
            data: [
              {
                book_id: existingId,
                read_count: '99999',
                score: '9.2',
                thumb_url: `https://p6-fanqiesdk-sign.fanqiesdkpic.com/stagea.webp?x-expires=${exp720h}`,
              },
            ],
          },
        },
        headers: new Headers(),
      };
    }
    return {
      data: { code: 0, data: { has_more: false, book_list: [] } },
      headers: new Headers(),
    };
  };

  await supplementCatalog(catalog, books, new Set(), taxonomy, {
    request: mockRequest,
    clock: () => now,
    sdkEnabled: true,
    limits: { sdkPageLimit: 2, deepPageLimit: 0, midrangePageLimit: 0, checkLimit: 0 },
  });

  const existing = books.get(existingId);
  assert.equal(existing.readers, 22000);
  assert.equal(existing.score, 9.2);
  assert.equal(existing.longCoverUrl, undefined);
});

test('fetchJson throws immediately on HTTP 444 without retrying', async (t) => {
  const prevFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response('', { status: 444 });
  };
  t.after(() => {
    globalThis.fetch = prevFetch;
  });

  await assert.rejects(
    () => fetchJson('https://fanqienovel.com/api/book/info?bookId=123', { retries: 2 }),
    (err) => err.status === 444
  );
  assert.equal(calls, 1);
});

test('updateCoverUrl keeps 7-day fqnovelpic URL stable while >72h remains on same asset and updates when <72h or asset changes', () => {
  const now = Date.now();
  const exp96h = Math.floor((now + 96 * 3600 * 1000) / 1000);
  const exp168h = Math.floor((now + 168 * 3600 * 1000) / 1000);
  const exp48h = Math.floor((now + 48 * 3600 * 1000) / 1000);

  const uSameOld = `https://p3-reading-sign.fqnovelpic.com/novel-pic/assetA~tplv-a.webp?x-expires=${exp96h}`;
  const uSameNewSig = `https://p9-reading-sign.fqnovelpic.com/novel-pic/assetA~tplv-b.webp?x-expires=${exp168h}`;
  const uDiffAsset = `https://p3-reading-sign.fqnovelpic.com/novel-pic/assetB~tplv-a.webp?x-expires=${exp168h}`;
  const uExpiring = `https://p3-reading-sign.fqnovelpic.com/novel-pic/assetA~tplv-a.webp?x-expires=${exp48h}`;

  assert.equal(coverAssetKey(uSameOld), '/novel-pic/assetA');
  assert.equal(coverAssetKey(uSameNewSig), '/novel-pic/assetA');

  const book = { id: '7000000000000000051', longCoverUrl: uSameOld };
  assert.equal(updateCoverUrl(book, uSameNewSig, now), true);
  assert.equal(book.longCoverUrl, uSameOld);
  assert.equal(book.alternateCoverUrl, uSameNewSig);
  assert.equal(updateCoverUrl(book, uSameNewSig, now), false);
  assert.equal(updateCoverUrl(book, uSameNewSig.replace('https://', 'https://user@'), now), false);
  assert.equal(book.alternateCoverUrl, uSameNewSig);

  // Author changed cover asset -> updates immediately even when >72h remained
  assert.equal(updateCoverUrl(book, uDiffAsset, now), true);
  assert.equal(book.longCoverUrl, uDiffAsset);
  assert.equal(book.alternateCoverUrl, undefined);

  // When remaining TTL is <=72h on same asset, fresher >3d URL updates
  const bookLowTtl = { id: '7000000000000000052', longCoverUrl: uExpiring };
  assert.equal(updateCoverUrl(bookLowTtl, uSameNewSig, now), true);
  assert.equal(bookLowTtl.longCoverUrl, uSameNewSig);
});

test('observe.mjs --covers-only uses 16h window and avoids rewriting catalog.updated when queue is empty', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observe-window-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const now = Date.now();
  const originalUpdated = '2026-12-01T00:00:00.000Z';
  const exp18h = `https://p6-novel-sign.byteimg.com/ok18h.image?x-expires=${Math.floor((now + 18 * 3600 * 1000) / 1000)}`;
  const catalog = path.join(dir, 'catalog.gz');
  writeGzJson(catalog, {
    updated: originalUpdated,
    books: [{ id: '7000000000000000061', title: 'Healthy18h', readers: 20000, freshCoverUrl: exp18h }],
  });

  const mock = path.join(dir, 'mock-noop.mjs');
  fs.writeFileSync(
    mock,
    `globalThis.fetch = async (url) => { throw new Error('unexpected fetch: ' + url); };`
  );
  const script = fileURLToPath(new URL('../observe.mjs', import.meta.url));
  const out = execFileSync(
    process.execPath,
    ['--import', pathToFileURL(mock).href, script, catalog, '--covers-only', '--max-minutes=1', '--delay=0'],
    { cwd: dir, encoding: 'utf8' }
  );
  const summary = JSON.parse(out.trim().split(/\r?\n/).pop());
  assert.equal(summary.done, 0);
  assert.equal(summary.catalogChanged, false);
  assert.equal(readGzJson(catalog).updated, originalUpdated);
});

test('evaluateRunNeeded enforces idempotent daily/deep schedule checks cleanly', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-needed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const now = Date.parse('2026-12-04T02:23:00Z'); // 10:23 CST -> today = 2026-12-04
  const today = cnDay(now);
  const exp18h = `https://p6-novel-sign.byteimg.com/cov.image?x-expires=${Math.floor((now + 18 * 3600 * 1000) / 1000)}`;
  const exp14h = `https://p6-novel-sign.byteimg.com/cov-exp.image?x-expires=${Math.floor((now + 14 * 3600 * 1000) / 1000)}`;

  const books = Array.from({ length: 10 }, (_, i) => ({
    id: `700000000000000010${i}`,
    readers: 15000 + i,
    freshCoverUrl: exp18h,
  }));
  const catalogPath = path.join(dir, 'catalog.gz');
  writeGzJson(catalogPath, { books });

  const daysDir = path.join(dir, 'data', 'days');
  const histDir = path.join(dir, 'history');
  const completeRows = Object.fromEntries(books.map((b) => [b.id, [Math.floor(now / 1000), b.readers, 100000]]));
  writeGzJson(path.join(daysDir, `${today}.json.gz`), { date: today, rows: completeRows });
  writeGzJson(path.join(histDir, `${today}.json.gz`), {
    date: today,
    scopes: Array.from({ length: 75 }, (_, i) => ({ ok: true, key: `1/${i}/2`, rows: [{ id: books[0].id }] })),
  });

  // 1. All complete -> schedule+daily skips
  const resComplete = evaluateRunNeeded({ catalogPath, event: 'schedule', mode: 'daily', daysDir, historyDir: histDir, now });
  assert.equal(resComplete.skip, true);
  assert.equal(resComplete.reason, 'daily-complete');

  // 2. Manual dispatch never skips
  const resManual = evaluateRunNeeded({ catalogPath, event: 'workflow_dispatch', mode: 'daily', daysDir, historyDir: histDir, now });
  assert.equal(resManual.skip, false);

  // 3. Deep mode skips only if lastDeepDay === today
  const resDeep = evaluateRunNeeded({ catalogPath, event: 'schedule', mode: 'deep', daysDir, historyDir: histDir, now });
  assert.equal(resDeep.skip, false);
  writeGzJson(catalogPath, { lastDeepDay: today, books });
  const resDeepDone = evaluateRunNeeded({ catalogPath, event: 'schedule', mode: 'deep', daysDir, historyDir: histDir, now });
  assert.equal(resDeepDone.skip, true);

  // 4. Expiring covers (<15h default window) prevent skip even if snapshots exist
  const expiringBooks = books.map((b) => ({ ...b, freshCoverUrl: exp14h }));
  writeGzJson(catalogPath, { books: expiringBooks });
  const resExp = evaluateRunNeeded({
    catalogPath,
    event: 'schedule',
    mode: 'daily',
    daysDir,
    historyDir: histDir,
    now,
    maxExpiringCovers: 5,
  });
  assert.equal(resExp.skip, false);
  assert.match(resExp.reason, /covers-expiring/);
});
