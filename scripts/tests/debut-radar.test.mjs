import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { writeGzJson } from '../lib.mjs';
import {
  evaluateDebutTransition,
  pruneDebutPool,
  sanitizeDurableCover,
} from '../debut-radar.mjs';
import { evaluateDebutRunNeeded } from '../check-debut-needed.mjs';
import {
  decodeDebutPool,
  decodeDebutPre,
  evaluateDebutBook,
} from '../../assets/daily.js';

test('bootstrap day isolates >115k existing books into baseline while admitting pre & fresh debuts', () => {
  const today = '2026-12-05';
  const nowMs = Date.parse('2026-12-05T11:23:00Z');
  const recentLpt = Math.floor((nowMs - 2 * 3600 * 1000) / 1000);

  // 50k..99.9k (<1000 readers) -> pre
  const preRes = evaluateDebutTransition(null, {
    id: '7700000000000000001',
    title: '潜伏期新苗',
    status: '连载中',
    words: 72000,
    readers: 420,
    lpt: recentLpt,
  }, { today, nowMs, isBootstrapDay: true });
  assert.equal(preRes.state, 'pre');

  // 80k+ and >=1000 readers -> debut (w80k_r1k)
  const w80r1k = evaluateDebutTransition(null, {
    id: '7700000000000000002',
    title: '八万起量神书',
    status: '连载中',
    words: 86000,
    readers: 1450,
    lpt: recentLpt,
  }, { today, nowMs, isBootstrapDay: true });
  assert.equal(w80r1k.state, 'debut');
  assert.equal(w80r1k.debutDate, today);
  assert.deepEqual(w80r1k.triggers, ['w80k_r1k']);

  // 100k..115k recent -> debut (w100k)
  const w100 = evaluateDebutTransition(null, {
    id: '7700000000000000003',
    title: '十万刚首秀',
    status: '连载中',
    words: 105000,
    readers: 350,
    lpt: recentLpt,
  }, { today, nowMs, isBootstrapDay: true });
  assert.equal(w100.state, 'debut');
  assert.equal(w100.debutDate, today);
  assert.deepEqual(w100.triggers, ['w100k']);

  // >115k on bootstrap day -> baseline (even if on official newrank)
  const oldBook = evaluateDebutTransition(null, {
    id: '7700000000000000004',
    title: '二十万老连载',
    status: '连载中',
    words: 220000,
    readers: 3200,
    lpt: recentLpt,
  }, { today, nowMs, isBootstrapDay: true });
  assert.equal(oldBook.state, 'baseline');

  const oldNewRankBootstrap = evaluateDebutTransition(null, {
    id: '7700000000000000005',
    title: '首日榜单20万老新书',
    status: '连载中',
    words: 200000,
    readers: 3200,
    start: '2026-11-01',
    isNewRank: true,
    newRankPos: 45,
    newRankCat: '都市脑洞',
  }, { today, nowMs, isBootstrapDay: true });
  assert.equal(oldNewRankBootstrap.state, 'baseline');
});

test('steady-state pre -> debut locks immutable debutDate and isolates >125k unseen books', () => {
  const day1 = '2026-12-05';
  const day2 = '2026-12-06';
  const day3 = '2026-12-07';
  const now2 = Date.parse('2026-12-06T11:23:00Z');
  const now3 = Date.parse('2026-12-07T11:23:00Z');

  const preEntry = evaluateDebutTransition(null, {
    id: '7700000000000000010',
    title: '测试成长书',
    status: '连载中',
    words: 92000,
    readers: 680,
    lpt: Math.floor(now2 / 1000) - 86400,
  }, { today: day1, nowMs: now2 - 86400000, isBootstrapDay: false });
  assert.equal(preEntry.state, 'pre');

  // Crosses 100k on day2
  const debutEntry = evaluateDebutTransition(preEntry, {
    id: '7700000000000000010',
    words: 102500,
    readers: 1120,
    lpt: Math.floor(now2 / 1000) - 3600,
    exactToday: true,
  }, { today: day2, nowMs: now2, isBootstrapDay: false });
  assert.equal(debutEntry.state, 'debut');
  assert.equal(debutEntry.debutDate, day2);
  assert.deepEqual(debutEntry.hist[day2], [1120, 102500]);

  // Day3 keeps day2 as debutDate and adds day3 hist
  const day3Entry = evaluateDebutTransition(debutEntry, {
    id: '7700000000000000010',
    words: 114000,
    readers: 2300,
    exactToday: true,
  }, { today: day3, nowMs: now3, isBootstrapDay: false });
  assert.equal(day3Entry.debutDate, day2);
  assert.deepEqual(day3Entry.hist[day3], [2300, 114000]);

  // Unseen >125k book -> baseline, unless official newrank <=300k & age <=120d
  const unseenLarge = evaluateDebutTransition(null, {
    id: '7700000000000000011',
    title: '漏扫老书',
    status: '连载中',
    words: 180000,
    readers: 2000,
    lpt: Math.floor(now2 / 1000) - 3600,
  }, { today: day2, nowMs: now2, isBootstrapDay: false });
  assert.equal(unseenLarge.state, 'baseline');

  const newRankBook = evaluateDebutTransition(null, {
    id: '7700000000000000012',
    title: '新书榜冲榜作',
    status: '连载中',
    words: 180000,
    readers: 4500,
    start: '2026-11-15',
    isNewRank: true,
    newRankPos: 88,
    newRankCat: '都市脑洞',
    exactToday: true,
  }, { today: day2, nowMs: now2, isBootstrapDay: false });
  assert.equal(newRankBook.state, 'debut');
  assert.equal(newRankBook.debutDate, day2);
  assert.equal(newRankBook.bestNewPos, 88);
});

test('sanitizeDurableCover rejects fanqiesdkpic.com and 0.2h library URLs while keeping 24h & 7d Web CDN URLs', () => {
  const now = Date.now();
  const exp12m = Math.floor((now + 12 * 60 * 1000) / 1000);
  const exp24h = Math.floor((now + 24 * 3600 * 1000) / 1000);
  const exp7d = Math.floor((now + 168 * 3600 * 1000) / 1000);

  const sdkUrl = `https://p3-fanqiesdk-sign.fanqiesdkpic.com/novel-pic/x.webp?x-expires=${exp7d}`;
  const shortLibUrl = `https://p3-reading-sign.fqnovelpic.com/novel-pic/x.webp?x-expires=${exp12m}`;
  const byte24Url = `https://p6-novel-sign.byteimg.com/novel-pic/x.webp?x-expires=${exp24h}`;
  const rank7dUrl = `https://p3-reading-sign.fqnovelpic.com/novel-pic/x.webp?x-expires=${exp7d}`;

  const book = { id: '7700000000000000020', longCoverUrl: sdkUrl };
  assert.equal(sanitizeDurableCover(book, shortLibUrl, now), true);
  assert.equal(book.longCoverUrl, undefined);
  assert.equal(book.freshCoverUrl, undefined);

  assert.equal(sanitizeDurableCover(book, byte24Url, now), true);
  assert.equal(book.freshCoverUrl, byte24Url);

  assert.equal(sanitizeDurableCover(book, rank7dUrl, now), true);
  assert.equal(book.longCoverUrl, rank7dUrl);
});

test('pruneDebutPool retains 35d debut, 14d pre, and 60d minimal baseline entries', () => {
  const today = '2026-12-05';
  const pool = {
    books: {
      '1': { state: 'debut', debutDate: '2026-11-10', lastSeen: today }, // 25d -> keep
      '2': { state: 'debut', debutDate: '2026-10-20', lastSeen: '2026-10-20' }, // 46d -> prune
      '3': { state: 'pre', firstSeen: '2026-11-25', lastSeen: '2026-11-25' }, // 10d -> keep
      '4': { state: 'pre', firstSeen: '2026-11-10', lastSeen: '2026-11-10' }, // 25d -> prune
      '5': { state: 'baseline', lastSeen: '2026-11-01', title: 'bloat', words: 200000 }, // 34d -> strip
      '6': { state: 'baseline', lastSeen: '2026-09-20' }, // 76d -> prune
    },
  };
  const removed = pruneDebutPool(pool, today);
  assert.equal(removed, 3);
  assert.ok(pool.books['1']);
  assert.ok(pool.books['3']);
  assert.deepEqual(pool.books['5'], { state: 'baseline', lastSeen: '2026-11-01' });
  assert.equal(pool.books['2'], undefined);
  assert.equal(pool.books['4'], undefined);
  assert.equal(pool.books['6'], undefined);
});

test('evaluateDebutRunNeeded handles schedule guard properly', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debut-guard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const poolPath = path.join(dir, 'debut-pool.json.gz');
  const now = Date.parse('2026-12-05T15:23:00Z'); // 23:23 CST on 2026-12-05

  assert.equal(evaluateDebutRunNeeded({ poolPath, event: 'workflow_dispatch', mode: 'full', now }).skip, false);
  assert.equal(evaluateDebutRunNeeded({ poolPath, event: 'schedule', mode: 'covers-only', now }).skip, false);
  assert.equal(evaluateDebutRunNeeded({ poolPath, event: 'schedule', mode: 'full', now }).skip, false);

  writeGzJson(poolPath, {
    lastRunDay: '2026-12-05',
    stats: { lastRun: { newDebuts: 850, observedRatio: 0.92 } },
  });
  const okRes = evaluateDebutRunNeeded({ poolPath, event: 'schedule', mode: 'full', now });
  assert.equal(okRes.skip, true);
  assert.equal(okRes.reason, 'debut-complete');

  writeGzJson(poolPath, {
    lastRunDay: '2026-12-05',
    stats: { lastRun: { newDebuts: 12, observedRatio: 0.25 } },
  });
  const failRes = evaluateDebutRunNeeded({ poolPath, event: 'schedule', mode: 'full', now });
  assert.equal(failRes.skip, false);
  assert.equal(failRes.reason, 'debut-incomplete');
});

test('decodeDebutPool, decodeDebutPre, and evaluateDebutBook support new triggers & pre scope', () => {
  const rawPool = {
    latestDate: '2026-12-05',
    dates: ['2026-12-04', '2026-12-05'],
    cats: ['都市脑洞'],
    tags: ['系统', '神豪'],
    triggers: ['w100k', 'w80k_r1k', 'newrank', 'hotrank', 'broke10k'],
    counts: { total: 1, today: 1, todayMale: 1, todayFemale: 0 },
    catStats: {},
    benchmarks: {},
    books: [[
      '7700000000000000030', '测试首秀书', '作者甲', 1, 0, [0, 1],
      104000, 1800, 1, 1796400000, '2026-11-26',
      'https://p6-novel-sign.byteimg.com/cover.webp?x-expires=9999999999',
      '一句话简介预览', '2026-12-05', 1, 3, '8 万字起量破千',
      650, 650, null, 8.6, 120, 650, null, 5000,
      [[0, 1150], [1, 1800]], [[0, 99000], [1, 104000]],
    ]],
  };
  const decoded = decodeDebutPool(rawPool);
  assert.equal(decoded.books.length, 1);
  const b = decoded.books[0];
  assert.equal(b.channel, '男频');
  assert.deepEqual(b.primary, ['都市脑洞']);
  assert.deepEqual(b.tags, ['系统', '神豪']);
  assert.equal(b._t.d1, 650);
  assert.equal(b._t.series.length, 2);

  assert.ok(evaluateDebutBook(b, b.id, { winDays: 7, kind: 'w100k', refDate: '2026-12-05' }));
  assert.ok(evaluateDebutBook(b, b.id, { winDays: 7, kind: 'w80k_r1k', refDate: '2026-12-05' }));
  assert.equal(evaluateDebutBook(b, b.id, { winDays: 7, kind: 'newrank', refDate: '2026-12-05' }), null);

  const preDecoded = decodeDebutPre({
    latestDate: '2026-12-05',
    cats: ['都市脑洞'],
    tags: ['系统'],
    books: [[
      '7700000000000000031', '潜伏期书', '作者乙', 1, 0, [0],
      78000, 620, 1, 1796400000, '2026-11-28',
      '', '潜伏预览', '2026-12-04', '2026-12-05',
    ]],
  });
  const preB = preDecoded.books[0];
  assert.equal(evaluateDebutBook(preB, preB.id, { scope: 'debuted', winDays: 7, refDate: '2026-12-05' }), null);
  assert.ok(evaluateDebutBook(preB, preB.id, { scope: 'with_pre', winDays: 7, refDate: '2026-12-05' }));
});
