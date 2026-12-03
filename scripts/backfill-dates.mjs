/**
 * Progressive concurrent backfill of book first-chapter publish dates (开书时长).
 * Each book's start date is permanent, so once fetched it is cached forever in data/book-dates.json.gz.
 * Preserves existing score/sc/su metadata stored on the same entry.
 *
 * Usage:
 *   node scripts/backfill-dates.mjs <catalog.gz> [limit=1500] [--concurrency=4] [--delay=220] [--max-rps=0] [--max-minutes=0]
 */
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cnDay, readGzJson, writeGzJson, fetchJson, runPool } from './lib.mjs';

function argVal(prefix) {
  const hit = process.argv.slice(2).find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

const posArgs = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const catalogPath = posArgs[0] || 'catalog.gz';
const rawLimit = Number(argVal('--limit=') ?? posArgs[1] ?? 1500);
const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.trunc(rawLimit) : 1500;
const requestedConcurrency = Number(argVal('--concurrency=') ?? 4);
const concurrency = Math.max(1, Math.min(Number.isFinite(requestedConcurrency) ? Math.trunc(requestedConcurrency) : 4, 12));
const rawDelay = Number(argVal('--delay=') ?? 220);
const delayMs = Number.isFinite(rawDelay) && rawDelay >= 0 ? Math.trunc(rawDelay) : 220;
const rawMaxRps = Number(argVal('--max-rps=') ?? 0);
const maxRps = Number.isFinite(rawMaxRps) && rawMaxRps > 0 ? rawMaxRps : 0;
const rawMaxMin = Number(argVal('--max-minutes=') ?? 0);
const maxMs = Number.isFinite(rawMaxMin) && rawMaxMin > 0 ? rawMaxMin * 60 * 1000 : Infinity;

const metaFile = 'data/book-dates.json.gz';
const today = cnDay();
const catalog = readGzJson(catalogPath);
const meta = fs.existsSync(metaFile) ? readGzJson(metaFile) : {};

// Prioritize today's ranked/board books first, then catalog books by readers desc
const priorityIds = [];
const seenIds = new Set();
const histFile = path.join('history', `${today}.json.gz`);
if (fs.existsSync(histFile)) {
  try {
    const snap = readGzJson(histFile);
    for (const targetMold of [1, 2]) {
      for (const s of snap.scopes || []) {
        if ((targetMold === 1 ? s.mold === 1 : s.mold !== 1)) {
          for (const r of s.rows || []) {
            const id = String(r.id || '');
            if (id && !seenIds.has(id)) {
              seenIds.add(id);
              priorityIds.push(id);
            }
          }
        }
      }
    }
    for (const b of Object.values(snap.boards || {})) {
      for (const r of b.rows || []) {
        const id = String(r.id || '');
        if (id && !seenIds.has(id)) {
          seenIds.add(id);
          priorityIds.push(id);
        }
      }
    }
  } catch {}
}

for (const b of [...catalog.books].sort((a, b) => (b.readers || 0) - (a.readers || 0))) {
  const id = String(b.id);
  if (id && !seenIds.has(id)) {
    seenIds.add(id);
    priorityIds.push(id);
  }
}

const queue = priorityIds
  .filter((id) => !meta[id]?.start && !meta[id]?.na)
  .slice(0, limit);

const useSlotPacing = maxRps > 0;
const floorRps = useSlotPacing ? Math.max(4, Math.floor(maxRps * 0.4)) : 0;
let targetRps = maxRps;
let nextSlotMs = 0;
let cleanStreak = 0;

let ok = 0;
let na = 0;
let errs = 0;
let done = 0;
let consecutiveErrs = 0;
let cooldownUntil = 0;
let cooldownCount = 0;
let rateLimited = '';
const startTime = Date.now();

console.log(
  `[dates] existing=${Object.keys(meta).length} concurrency=${concurrency} queue=${queue.length} delay=${delayMs}ms maxRps=${maxRps}`
);

async function acquireSlot() {
  if (!useSlotPacing) {
    while (Date.now() < cooldownUntil) {
      if (rateLimited || Date.now() - startTime > maxMs) return;
      await sleep(500);
    }
    if (rateLimited || Date.now() - startTime > maxMs) return;
    if (delayMs > 0) await sleep(delayMs + Math.floor(Math.random() * 120));
    return;
  }
  while (true) {
    if (rateLimited || Date.now() - startTime > maxMs) return;
    const nowT = Date.now();
    const base = Math.max(nowT, cooldownUntil, nextSlotMs);
    const intervalMs = Math.ceil(1000 / Math.max(floorRps, targetRps));
    nextSlotMs = base + intervalMs;
    const wait = base - nowT;
    if (wait > 0) await sleep(wait);
    if (Date.now() >= cooldownUntil) return;
  }
}

await runPool(
  queue,
  concurrency,
  async (id) => {
    if (rateLimited || Date.now() - startTime > maxMs) return;
    await acquireSlot();
    if (rateLimited || Date.now() - startTime > maxMs) return;

    try {
      const { data } = await fetchJson(
        `https://fanqienovel.com/api/reader/directory/detail?bookId=${id}`,
        { timeoutMs: 14000, retries: 1 }
      );
      if (data.code === -1) {
        meta[id] = { ...(meta[id] || {}), na: true, checked: today };
        na++;
      } else {
        if (data.code !== 0 || !Array.isArray(data.data?.chapterListWithVolume)) {
          throw new Error(`code=${data.code}`);
        }
        const chapters = data.data.chapterListWithVolume.flat();
        let first = chapters.find((c) => String(c.realChapterOrder) === '1' && Number(c.firstPassTime) > 0);
        if (!first) {
          const valid = chapters.filter((c) => Number(c.firstPassTime) > 0);
          valid.sort((a, b) => Number(a.firstPassTime) - Number(b.firstPassTime));
          first = valid[0];
        }
        if (!first) {
          meta[id] = { ...(meta[id] || {}), na: true, checked: today };
          na++;
        } else {
          meta[id] = { ...(meta[id] || {}), start: cnDay(Number(first.firstPassTime) * 1000), checked: today };
          ok++;
        }
      }
      consecutiveErrs = 0;
      if (useSlotPacing) {
        cleanStreak++;
        if (cleanStreak >= 400) {
          cleanStreak = 0;
          targetRps = Math.min(maxRps, targetRps + 1);
        }
      }
      if ((ok + na) % 250 === 0) writeGzJson(metaFile, meta);
    } catch (e) {
      if (e.rateLimited) {
        rateLimited = e.message;
      } else {
        errs++;
        consecutiveErrs++;
        const nowT = Date.now();
        const inCooldown = nowT < cooldownUntil;
        if (e.status === 444) {
          if (!inCooldown) {
            cooldownCount++;
            cooldownUntil = nowT + 10000;
            cleanStreak = 0;
            if (useSlotPacing) {
              targetRps = Math.max(floorRps, Math.floor(targetRps * 0.65));
            }
            console.log(
              `[dates] HTTP 444 backoff #${cooldownCount} -> targetRps=${useSlotPacing ? targetRps : 'delay'} cooldown=10s`
            );
          }
          if (consecutiveErrs >= 25 || cooldownCount >= 15) {
            rateLimited = `HTTP 444 连续限流 (consecutive=${consecutiveErrs}, cooldowns=${cooldownCount})`;
          }
        } else {
          if (consecutiveErrs >= 12 && !inCooldown) {
            if (cooldownCount < 15) {
              cooldownCount++;
              consecutiveErrs = 0;
              cooldownUntil = nowT + 10000;
              cleanStreak = 0;
              console.log(`[dates] cooldown #${cooldownCount} for 10s after: ${e.message}`);
            } else {
              rateLimited = `连续失败: ${e.message}`;
            }
          } else if (consecutiveErrs >= 25) {
            rateLimited = `连续失败: ${e.message}`;
          }
        }
      }
    } finally {
      done++;
      if (done % 500 === 0) {
        const elapsed = Math.round((Date.now() - startTime) / 1000);
        const rate = (done / Math.max(1, elapsed)).toFixed(1);
        console.log(
          `[dates] progress=${done}/${queue.length} ok=${ok} na=${na} errs=${errs} rate=${rate}/s rps=${useSlotPacing ? targetRps : 'delay'}`
        );
      }
    }
  },
  { shouldStop: () => Boolean(rateLimited) || Date.now() - startTime > maxMs }
);

writeGzJson(metaFile, meta);
const withStart = Object.values(meta).filter((v) => v && v.start).length;
const remaining = priorityIds.filter((id) => !meta[id]?.start && !meta[id]?.na).length;
console.log(
  JSON.stringify({
    added: ok,
    na,
    errs,
    cooldowns: cooldownCount,
    totalWithStart: withStart,
    remaining,
    catalogSize: catalog.books.length,
    rateLimited: rateLimited || null,
    elapsedSec: Math.round((Date.now() - startTime) / 1000),
  })
);
