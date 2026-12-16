import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readGzJson, writeGzJson } from '../lib.mjs';
import {
  createListRateController,
  debutSchedule,
  selectDebutPhases,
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
  assert.equal(b._t.d1, null);
  rawPool.books[0][27] = 'detail_pair';
  assert.equal(decodeDebutPool(rawPool).books[0]._t.d1, 650);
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

test('createListRateController backs off through cooldown rounds and resets after recovery', async () => {
  let fakeNow = 1000;
  const sleeps = [];
  const ctrl = createListRateController({
    baseDelayMs: 550,
    maxDelayMs: 1150,
    emptyThreshold: 2,
    maxCooldownRounds: 2,
    cooldownDurationsMs: [5000, 10000],
    shortBackoffMs: 100,
    sleepFn: async (ms) => {
      sleeps.push(ms);
      fakeNow += ms;
    },
    nowFn: () => fakeNow,
  });

  const deadline = 200000;
  // Empty #1 -> short backoff, no cooldown
  const e1 = await ctrl.onError(new Error('空响应'), deadline);
  assert.equal(e1.retry, true);
  assert.equal(e1.cooled, false);
  // Empty #2 -> triggers cooldown round 1 (5000ms) and bumps delay to 750ms
  const e2 = await ctrl.onError(new Error('空响应'), deadline);
  assert.equal(e2.retry, true);
  assert.equal(e2.cooled, true);
  assert.equal(ctrl.state.currentDelayMs, 750);
  assert.equal(ctrl.state.cooldownRounds, 1);

  // 3 consecutive successes reset cooldownRounds back to 0
  ctrl.onSuccess();
  ctrl.onSuccess();
  ctrl.onSuccess();
  assert.equal(ctrl.state.cooldownRounds, 0);

  // Explicit HTTP 429 breaks immediately
  const r429 = await ctrl.onError(Object.assign(new Error('HTTP 429'), { rateLimited: true }), deadline);
  assert.equal(r429.broken, true);
  assert.match(ctrl.state.brokenReason, /429/);
});

test('prepare.py exchanges fresher covers bidirectionally between catalog.gz and debut-pool.json.gz', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prep-cov-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const now = Math.floor(Date.now() / 1000);
  const expiredUrl = `https://p6-novel-sign.byteimg.com/old.image?x-expires=${now - 3600}`;
  const freshDebutUrl = `https://p6-novel-sign.byteimg.com/fresh.image?x-expires=${now + 20 * 3600}`;
  const longMainUrl = `https://p3-reading-sign.fqnovelpic.com/long.webp?x-expires=${now + 160 * 3600}`;

  const idHealMain = '7700000000000000101';
  const idHealDebut = '7700000000000000102';

  const catPath = path.join(dir, 'catalog.gz');
  const poolPath = path.join(dir, 'debut-pool.json.gz');
  const siteDir = path.join(dir, '_site');

  writeGzJson(catPath, {
    updated: new Date().toISOString(),
    books: [
      { id: idHealMain, title: '主库过期首秀救活', author: '甲', status: '连载中', words: 120000, readers: 12000, freshCoverUrl: expiredUrl },
      { id: idHealDebut, title: '主库7天封面同步首秀', author: '乙', status: '连载中', words: 130000, readers: 15000, longCoverUrl: longMainUrl },
    ],
  });
  writeGzJson(poolPath, {
    version: 1,
    baseDate: '2026-12-05',
    lastRunDay: '2026-12-05',
    books: {
      [idHealMain]: { state: 'debut', debutDate: '2026-12-05', title: '主库过期首秀救活', status: '连载中', words: 120000, readers: 12000, freshCoverUrl: freshDebutUrl, triggers: ['w100k'] },
      [idHealDebut]: { state: 'debut', debutDate: '2026-12-05', title: '主库7天封面同步首秀', status: '连载中', words: 130000, readers: 15000, freshCoverUrl: expiredUrl, triggers: ['w100k'] },
    },
  });

  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../..');
  fs.copyFileSync(path.join(repoRoot, 'index.html'), path.join(dir, 'index.html'));
  fs.cpSync(path.join(repoRoot, 'assets'), path.join(dir, 'assets'), { recursive: true });

  const pyCmd = process.platform === 'win32' ? 'python' : 'python3';
  const out = execFileSync(pyCmd, [path.join(repoRoot, 'scripts', 'prepare.py'), siteDir, catPath, poolPath], {
    cwd: dir,
    encoding: 'utf8',
  });
  const stats = JSON.parse(out.trim().split(/\r?\n/).pop());
  assert.equal(stats.coverHealth.valid, 2);
  assert.equal(stats.coverHealth.expired, 0);

  const mainCovers = readGzJson(path.join(siteDir, 'data', 'catalog-covers.json.gz'));
  assert.equal(mainCovers[idHealMain], freshDebutUrl);
  assert.equal(mainCovers[idHealDebut], longMainUrl);

  const compiledPool = readGzJson(path.join(siteDir, 'data', 'debut-pool.json.gz'));
  const byId = new Map(compiledPool.books.map((r) => [r[0], r]));
  assert.equal(byId.get(idHealMain)[11], freshDebutUrl);
  assert.equal(byId.get(idHealDebut)[11], longMainUrl);
});


test('debut cover renewals leave pool history, business metadata, and completion status intact', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debut-cover-only-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const today = '2026-12-15';
  const now = Date.parse(today + 'T07:23:00+08:00');
  const id = '7700000000000000301';
  const staleId = '7700000000000000302';
  const cover = 'https://p6-novel-sign.byteimg.com/debut.image?x-expires=' + (now / 1000 + 24 * 3600);
  const poolFile = path.join(dir, 'debut-pool.json.gz');
  const pool = {
    baseDate: '2026-12-10', lastRunDay: '2026-12-14', stats: {lastRun: {observed: 22}},
    healthV1: {'2026-12-14': {debutB: {status:'partial'}}},
    books: {
      [id]: {state:'debut', debutDate:'2026-12-14', readers:1100, words:100100, exactDay:'2026-12-14',
        hist:{'2026-12-14':[1100,100100]}, histSource:{'2026-12-14':'detail'}},
      [staleId]: {state:'debut', debutDate:'2025-01-01', readers:100, words:100020},
    },
  };
  writeGzJson(poolFile, pool);
  writeGzJson(path.join(dir, 'data', 'days', today + '.json.gz'), {
    date: today, rows: {[id]: [now / 1000, 18000, 900000]}, sourceById: {[id]:'detail'},
  });
  writeGzJson(path.join(dir, 'data', 'book-dates.json.gz'), {[id]: {start:'2026-12-01'}});
  writeGzJson(path.join(dir, 'catalog.gz'), {books:[{id, intro:'Main intro', tags:['new tag']}]});
  const mock = path.join(dir, 'mock.mjs');
  fs.writeFileSync(mock, `Date.now=()=>${now};
globalThis.fetch=async(url)=>{
  if(new URL(url).searchParams.get('bookId')!=='${id}') throw Error('Unexpected request: '+url);
  return Response.json({code:0,data:{bookId:'${id}',readCount:null,thumbUrl:'${cover}',abstract:'Changed intro'}});
};`);
  const script = fileURLToPath(new URL('../debut-radar.mjs', import.meta.url));
  const run = () => execFileSync(process.execPath,
    ['--import', pathToFileURL(mock).href, script, poolFile, '--covers-only', '--max-minutes=2'],
    {cwd:dir, encoding:'utf8'});
  run();
  const after = readGzJson(poolFile);
  assert.equal(after.books[id].freshCoverUrl, cover);
  assert.equal(after.stats.lastCovers.observed, 1);
  delete after.updated;
  delete after.stats.lastCovers;
  delete after.books[id].freshCoverUrl;
  assert.deepEqual(after, pool);
  const bytes = fs.readFileSync(poolFile);
  run();
  assert.deepEqual(fs.readFileSync(poolFile), bytes);
});

test('D imports verified in-window rows and observes unknown or provisional rows itself', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debut-proof-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const today = '2026-12-15';
  const now = Date.parse(today + 'T19:23:00+08:00');
  const startTs = Date.parse(today + 'T05:23:00+08:00') / 1000;
  const ids = ['7700000000000000401', '7700000000000000402', '7700000000000000403', '7700000000000000404'];
  const [verified, unknown, pending, early] = ids;
  const cover = 'https://p6-novel-sign.byteimg.com/debut.image?x-expires=' + (now / 1000 + 24 * 3600);
  const poolFile = path.join(dir, 'debut-pool.json.gz');
  const previous = '2026-12-14';
  const completed = {status:'complete'};
  const entries = ids.map(id=>[id,{
    state:'debut', title:'Fixture', intro:'Preview', ch:'Fixture', tags:['fixture'],
    debutDate:previous, readers:1700, words:100100, freshCoverUrl:cover,
    hist:{[previous]:[1700,100100]}, histSource:{[previous]:'detail'},
  }]);
  entries[1][1].hist[today]=[991,100100];
  writeGzJson(poolFile,{
    baseDate:previous, lastRunDay:previous,
    healthV1:{[today]:{debutA:completed,debutB:completed,debutC:completed}},
    books:Object.fromEntries(entries),
  });
  writeGzJson(path.join(dir,'data','days',today+'.json.gz'),{
    date:today,
    rows:Object.fromEntries(ids.map(id=>[id,[id===early?startTs-1:startTs,2200,120000]])),
    sourceById:{[verified]:'detail',[pending]:'detail',[early]:'detail'},
    provisional:[pending],
  });
  const mock = path.join(dir,'mock.mjs');
  fs.writeFileSync(mock,`Date.now=()=>${now};
globalThis.fetch=async(url)=>{
  const id=new URL(url).searchParams.get('bookId');
  if(!${JSON.stringify([unknown,pending,early])}.includes(id)) throw Error('Unexpected request: '+url);
  return Response.json({code:0,data:{bookId:id,bookName:'Fixture',readCount:id==='${pending}'?null:2600,wordNumber:120000}});
};`);
  const script = fileURLToPath(new URL('../debut-radar.mjs', import.meta.url));
  execFileSync(process.execPath,[
    '--import',pathToFileURL(mock).href,script,poolFile,'--slot=fallback','--date-limit=0','--observe-delay=0',
  ],{cwd:dir,encoding:'utf8'});
  const result=readGzJson(poolFile);
  assert.deepEqual(result.books[verified].hist[today],[2200,120000]);
  assert.deepEqual(result.books[unknown].hist[today],[2600,120000]);
  assert.equal(result.books[pending].hist[today],undefined);
  assert.equal(result.books[pending].readers,1700);
  assert.deepEqual(result.books[early].hist[today],[2600,120000]);
  assert.deepEqual(ids.map(id=>result.books[id].histSource[today]),['detail','detail',undefined,'detail']);
});


test('planned debut slots survive delayed start and prioritize C with D reserved', () => {
  const day = '2026-12-15';
  const startTime = Date.parse(day + 'T23:41:00+08:00');
  const plan = {day, startTime, planStatus:'scheduled', planDay:day, planSlot:'23:23', automatic:true};
  const schedule = debutSchedule(plan);
  assert.equal(schedule.slot, 'fallback');
  assert.equal(schedule.observationLimit, 8);
  assert.equal(schedule.cutoff - startTime, 17 * 60000);
  assert.equal(debutSchedule({...plan,planDay:'2026-12-14'}), null);
  assert.equal(debutSchedule({...plan,planSlot:'07:23'}), null);
  const pool = {healthV1:{[day]:{debutA:{status:'complete'},debutB:{status:'partial'}}}};
  assert.deepEqual(selectDebutPhases(pool,day,schedule.slot), ['debutC','debutD','debutB']);
  pool.healthV1[day].debutC = {status:'complete'};
  pool.healthV1[day].debutD = {status:'complete'};
  assert.deepEqual(selectDebutPhases(pool,day,schedule.slot), ['debutD','debutB']);
  pool.healthV1[day].debutB = {status:'complete'};
  assert.deepEqual(selectDebutPhases(pool,day,schedule.slot), []);
  delete pool.healthV1[day].debutC;
  assert.deepEqual(selectDebutPhases(pool,day,schedule.slot), ['debutC','debutD']);
});

test('late primary trigger keeps A and B even after fallback clock hour', () => {
  const day = '2026-12-15';
  const plan = {day, startTime:Date.parse(day + 'T22:05:00+08:00'), planStatus:'scheduled', planDay:day, planSlot:'19:23'};
  assert.equal(debutSchedule(plan).slot,'primary');
  assert.deepEqual(selectDebutPhases({},day,'primary'), ['debutA','debutB','debutD']);
});
