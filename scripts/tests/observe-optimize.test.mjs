import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  bestCoverExpiryMs,
  cnDay,
  fetchJson,
  readGzJson,
  sanitizeImageUrl,
  updateCoverUrl,
  writeGzJson,
} from '../lib.mjs';
import { backfillScores } from '../backfill-scores.mjs';
import { supplementCatalog } from '../verify-candidates.mjs';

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
  const now = Date.now();
  const iso = new Date(now).toISOString();
  const exp7d = `https://p3-reading-sign.fqnovelpic.com/cover7d.webp?x-expires=${Math.floor((now + 168 * 3600 * 1000) / 1000)}`;
  const exp6h = `https://p6-novel-sign.byteimg.com/cover6h.image?x-expires=${Math.floor((now + 6 * 3600 * 1000) / 1000)}`;

  const idSkip = '7000000000000000011';
  const idNoChannel = '7000000000000000012';
  const idConflict = '7000000000000000013';
  const idExpiring = '7000000000000000014';

  const catalog = path.join(dir, 'catalog.gz');
  writeGzJson(catalog, {
    books: [
      {
        id: idSkip,
        title: 'PreObserved',
        readers: 50000,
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
    ],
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
        readCount: '61000',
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
  assert.deepEqual(calledIds, [idNoChannel, idConflict, idExpiring].sort());

  const snap = readGzJson(path.join(dir, 'data', 'days', `${date}.json.gz`));
  assert.equal(snap.rows[idSkip][1], 50000);
  assert.equal(snap.rows[idSkip][2], 300000);
  assert.equal(snap.rows[idNoChannel][1], 61000);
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

  const catalog = path.join(dir, 'catalog.gz');
  writeGzJson(catalog, {
    books: [
      { id: idLegacySdk, title: 'LegacySdk', readers: 40000, longCoverUrl: expSdk },
      { id: idExpiring, title: 'WebExpiring', readers: 30000, freshCoverUrl: exp1h },
      { id: idConflict, title: 'ConflictBook', readers: 25000, unavailDays: 1, freshCoverUrl: exp1h },
    ],
  });
  writeGzJson(path.join(dir, 'history', `${date}.json.gz`), {
    scopes: [{ ok: true, rows: [{ id: idConflict }] }],
  });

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
    return Response.json({
      code: 0,
      data: {
        bookId: id,
        bookName: 'Book ' + id,
        readCount: '31000',
        thumbUrl: 'https://p9-novel-sign.byteimg.com/' + id + '.image?x-expires=${exp24h}',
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
  assert.deepEqual(infoIds, [idLegacySdk, idExpiring, idConflict].sort());

  const updated = new Map(readGzJson(catalog).books.map((b) => [b.id, b]));
  const bLegacy = updated.get(idLegacySdk);
  assert.equal(bLegacy.longCoverUrl, undefined);
  assert.match(bLegacy.freshCoverUrl, /byteimg\.com/);

  const bFb = updated.get(idExpiring);
  assert.equal(bFb.readers, 31000);
  assert.match(bFb.freshCoverUrl, /byteimg\.com/);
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
