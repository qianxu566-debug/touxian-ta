/**
 * Independent Debut Radar collector & state machine for touxian-ta.
 * Tracks Fanqie new books meeting the debut threshold:
 *   - ongoing, words >= 80,000 && readers >= 1,000, OR
 *   - ongoing, words >= 100,000, OR
 *   - official 40-category New Book Rank (1..300+) entry (<= 300k words, age <= 120d)
 *
 * Usage:
 *   node scripts/debut-radar.mjs <debut-pool.json.gz> [--catalog=catalog.gz] [--covers-only]
 *     [--window-hours=16] [--max-minutes=65] [--observe-minutes=22] [--concurrency=1]
 *     [--observe-concurrency=8] [--delay=550] [--observe-delay=80] [--date-limit=400]
 *     [--max-slices=0] [--skip-observe]
 */
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  cnDay,
  readGzJson,
  writeGzJson,
  decodeLibrary,
  decodeRank,
  detailReaderCount,
  parseCount,
  sanitizeImageUrl,
  urlExpiresMs,
  bestCoverExpiryMs,
  updateCoverUrl,
  parseCategoryV2,
  fetchJson,
  runPool,
} from './lib.mjs';
import { readerWindow } from './reader-quality.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DAY_MS = 86_400_000;
export const MIN_DURABLE_COVER_TTL_MS = 3600 * 1000;
export const DEBUT_RETENTION_DAYS = 35;
export const PRE_RETENTION_DAYS = 14;
export const BASELINE_RETENTION_DAYS = 60;

export function dayDiff(fromDay, toDay) {
  if (typeof fromDay !== 'string' || typeof toDay !== 'string') return Infinity;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDay) || !/^\d{4}-\d{2}-\d{2}$/.test(toDay)) return Infinity;
  return Math.floor((Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / DAY_MS);
}

export function trimIntro(raw, maxLen = 600) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  return text.length > maxLen ? `${text.slice(0, maxLen).trimEnd()}…` : text;
}

/**
 * Scrub any invalid/expired/fanqiesdkpic covers and accept only durable (>1h TTL) Web CDN URLs.
 * Rejects 0.2h library/book_list/v0 thumb_url links so they never enter debut-pool.json.gz.
 */
export function sanitizeDurableCover(book, rawUrl = '', now = Date.now(), minTtlMs = MIN_DURABLE_COVER_TTL_MS) {
  let changed = false;
  for (const field of ['longCoverUrl', 'freshCoverUrl', 'coverUrl']) {
    const val = book[field];
    if (!val) continue;
    const clean = sanitizeImageUrl(val);
    const exp = clean ? urlExpiresMs(clean) : 0;
    if (!clean || exp <= now) {
      delete book[field];
      changed = true;
    } else if (val !== clean) {
      book[field] = clean;
      changed = true;
    }
  }
  if (rawUrl) {
    const clean = sanitizeImageUrl(rawUrl);
    if (clean) {
      const exp = urlExpiresMs(clean);
      if (exp - now > minTtlMs) {
        if (updateCoverUrl(book, clean, now)) changed = true;
      }
    }
  }
  return changed;
}

function mergeTags(oldTags = [], newTags = [], cat = '') {
  const out = [];
  const seen = new Set();
  for (const raw of [...(oldTags || []), ...(newTags || [])]) {
    const t = String(raw || '').trim();
    if (!t || t === '全部分类' || t === cat || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= 16) break;
  }
  return out;
}

function mergeTriggers(oldList = [], addList = []) {
  const out = [];
  const seen = new Set();
  for (const k of [...(oldList || []), ...(addList || [])]) {
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(k);
  }
  return out;
}

function computeDebutTriggers({ status, words, readers, isNewRank, ageDays }) {
  if (status === '已完结') return [];
  const triggers = [];
  if (Number.isFinite(words) && words >= 100000) triggers.push('w100k');
  if (Number.isFinite(words) && words >= 80000 && Number.isFinite(readers) && readers >= 1000) {
    triggers.push('w80k_r1k');
  }
  if (isNewRank && (words == null || words <= 300000) && (ageDays == null || ageDays <= 120)) {
    triggers.push('newrank');
  }
  return triggers;
}

function hasDebutDetail(entry, day) {
  const value = entry.hist?.[day]?.[0];
  return entry.histSource?.[day] === 'detail' && Number.isSafeInteger(value) && value >= 0;
}

function recordDebutDetail(entry, day, readers, words) {
  entry.exactDay = day;
  entry.hist ??= {};
  entry.histSource ??= {};
  entry.hist[day] = Number.isFinite(words) ? [readers, words] : [readers];
  entry.histSource[day] = 'detail';
}

/**
 * Pure state machine transition for a single book in debut-pool.json.gz.
 * States:
 *   - 'pre': 50k..99,999 words and not yet triggered debut
 *   - 'debut': triggered debut on `debutDate`, tracked closely for 14 days and retained 35 days
 *   - 'baseline': pre-existing/old book (>115k on bootstrap, >125k steady, or >120d old), isolated from debuts
 */
export function evaluateDebutTransition(existing, incoming, ctx = {}) {
  const today = ctx.today || cnDay();
  const nowMs = ctx.nowMs ?? Date.now();
  const isBootstrapDay = Boolean(ctx.isBootstrapDay);
  const mainBook = ctx.mainCatalogBook || null;
  const knownStart = ctx.knownStart || '';

  const id = String(incoming?.id || existing?.id || '').trim();
  if (!/^\d+$/.test(id)) return null;

  if (existing?.state === 'baseline') {
    if (existing.lastSeen === today) return existing;
    return { state: 'baseline', lastSeen: today };
  }

  const next = existing ? { ...existing } : { firstSeen: today };
  if (existing?.hist) next.hist = { ...existing.hist };
  if (existing?.histSource) next.histSource = { ...existing.histSource };
  const validReaders = Number.isSafeInteger(incoming.readers) && incoming.readers >= 0;
  const exactToday = incoming.exactToday === true && validReaders;

  if (incoming.title && (!next.title || incoming.preferMeta)) next.title = String(incoming.title).trim();
  if (incoming.author && (!next.author || incoming.preferMeta)) next.author = String(incoming.author).trim();
  const incIntro = trimIntro(incoming.intro);
  if (incIntro && (!next.intro || incIntro.length > next.intro.length || incoming.preferMeta)) {
    next.intro = incIntro;
  }
  if (incoming.ch && (!next.ch || next.ch === '共用' || incoming.preferCh)) {
    next.ch = incoming.ch;
  }
  if (incoming.cat && (!next.cat || incoming.preferCat)) {
    next.cat = incoming.cat;
  }
  if (incoming.tags?.length) {
    next.tags = mergeTags(next.tags, incoming.tags, next.cat);
  } else if (!next.tags) {
    next.tags = [];
  }
  if (incoming.status === '已完结' || incoming.status === '连载中') {
    next.status = incoming.status;
  }
  if (Number.isFinite(incoming.words) && incoming.words > 0) {
    if (!next.words || incoming.words >= next.words || exactToday) {
      next.words = Math.round(incoming.words);
    }
  }
  if (validReaders) {
    if (exactToday || next.readers == null || !hasDebutDetail(next, today)) {
      next.readers = incoming.readers;
    }
  }
  if (Number.isSafeInteger(incoming.lpt) && incoming.lpt > 946684800) {
    if (!next.lpt || incoming.lpt > next.lpt) next.lpt = incoming.lpt;
  }
  const resolvedStart = incoming.start || knownStart || next.start || '';
  if (resolvedStart && /^\d{4}-\d{2}-\d{2}$/.test(resolvedStart)) next.start = resolvedStart;

  if (incoming.coverUrl) {
    sanitizeDurableCover(next, incoming.coverUrl, nowMs);
  } else {
    sanitizeDurableCover(next, '', nowMs);
  }

  if (Number.isFinite(incoming.newRankPos) && incoming.newRankPos > 0) {
    if (!next.bestNewPos || incoming.newRankPos < next.bestNewPos) {
      next.bestNewPos = incoming.newRankPos;
      if (incoming.newRankCat) next.bestNewCat = incoming.newRankCat;
    }
  }

  next.lastSeen = today;
  if (exactToday) recordDebutDetail(next, today, incoming.readers, incoming.words ?? next.words);

  const effWords = Number.isFinite(next.words) ? next.words : null;
  const effReaders = Number.isFinite(next.readers) ? next.readers : null;
  const effStatus = next.status || '';
  const ageDays = next.start ? Math.max(0, dayDiff(next.start, today)) : null;
  const triggers = computeDebutTriggers({
    status: effStatus,
    words: effWords,
    readers: effReaders,
    isNewRank: Boolean(incoming.isNewRank),
    ageDays: Number.isFinite(ageDays) ? ageDays : null,
  });

  if (existing?.state === 'debut') {
    next.state = 'debut';
    next.debutDate = existing.debutDate || today;
    if (triggers.length) next.triggers = mergeTriggers(next.triggers, triggers);
    return next;
  }

  if (existing?.state === 'pre') {
    if (effStatus === '已完结' || (Number.isFinite(ageDays) && ageDays > 120)) {
      return { state: 'baseline', lastSeen: today };
    }
    if (triggers.length) {
      next.state = 'debut';
      next.debutDate = today;
      next.triggers = mergeTriggers(next.triggers, triggers);
      return next;
    }
    next.state = 'pre';
    return next;
  }

  // Brand-new entry not yet in pool
  if (mainBook && Number.isFinite(mainBook.words) && mainBook.words > 125000) {
    return { state: 'baseline', lastSeen: today };
  }
  if (Number.isFinite(ageDays) && ageDays > 120) {
    return { state: 'baseline', lastSeen: today };
  }

  if (triggers.length) {
    const maxInitWords = isBootstrapDay ? 115000 : 125000;
    const maxRecentHours = isBootstrapDay ? 24 : 72;
    if (triggers.includes('newrank') && (!isBootstrapDay || effWords == null || effWords <= maxInitWords)) {
      next.state = 'debut';
      next.debutDate = today;
      next.triggers = triggers;
      return next;
    }
    const recentOk = next.lpt ? nowMs - next.lpt * 1000 <= maxRecentHours * 3600 * 1000 : true;
    if ((effWords == null || effWords <= maxInitWords) && recentOk) {
      next.state = 'debut';
      next.debutDate = today;
      next.triggers = triggers;
      return next;
    }
    return { state: 'baseline', lastSeen: today };
  }

  if (effStatus !== '已完结' && effWords != null && effWords >= 50000 && effWords < 100000) {
    next.state = 'pre';
    return next;
  }

  return null;
}

export function pruneDebutPool(pool, today = cnDay()) {
  const books = pool?.books || {};
  let removed = 0;
  for (const [id, entry] of Object.entries(books)) {
    if (!entry || typeof entry !== 'object') {
      delete books[id];
      removed++;
      continue;
    }
    if (entry.state === 'debut') {
      const age = dayDiff(entry.debutDate || entry.lastSeen, today);
      if (age > DEBUT_RETENTION_DAYS) {
        delete books[id];
        removed++;
      }
    } else if (entry.state === 'pre') {
      const stale = dayDiff(entry.lastSeen || entry.firstSeen, today);
      if (stale > PRE_RETENTION_DAYS) {
        delete books[id];
        removed++;
      }
    } else if (entry.state === 'baseline') {
      const stale = dayDiff(entry.lastSeen, today);
      if (stale > BASELINE_RETENTION_DAYS) {
        delete books[id];
        removed++;
      } else if (Object.keys(entry).length > 2) {
        books[id] = { state: 'baseline', lastSeen: entry.lastSeen || today };
      }
    } else {
      delete books[id];
      removed++;
    }
  }
  return removed;
}

export function createListRateController({
  baseDelayMs = 550,
  maxDelayMs = 1500,
  emptyThreshold = 3,
  maxCooldownRounds = 3,
  cooldownDurationsMs = [25_000, 45_000, 60_000],
  shortBackoffMs = 3000,
  sleepFn = sleep,
  nowFn = Date.now,
} = {}) {
  let currentDelayMs = baseDelayMs;
  let emptyStreak = 0;
  let successStreak = 0;
  let cooldownRounds = 0;
  let cooldownTotal = 0;
  let cooldownUntil = 0;
  let brokenReason = '';
  let cooldownLock = Promise.resolve();

  const waitForCooldown = async (deadlineMs) => {
    while (!brokenReason) {
      const rem = cooldownUntil - nowFn();
      if (rem <= 0) return true;
      if (nowFn() + rem >= deadlineMs) {
        brokenReason = '预算不足停止冷静';
        return false;
      }
      await sleepFn(Math.min(rem, 1000));
    }
    return false;
  };

  return {
    get state() {
      return {
        currentDelayMs,
        emptyStreak,
        successStreak,
        cooldownRounds,
        cooldownTotal,
        brokenReason,
      };
    },
    async waitSlot(deadlineMs) {
      if (brokenReason || nowFn() >= deadlineMs) return false;
      if (!(await waitForCooldown(deadlineMs))) return false;
      if (currentDelayMs > 0) await sleepFn(currentDelayMs);
      return !brokenReason && nowFn() < deadlineMs;
    },
    onSuccess() {
      emptyStreak = 0;
      successStreak++;
      if (successStreak >= 3) {
        cooldownRounds = 0;
      }
      if (successStreak >= 20 && currentDelayMs > baseDelayMs) {
        currentDelayMs = Math.max(baseDelayMs, currentDelayMs - 100);
        successStreak = 0;
      }
    },
    async onError(err, deadlineMs) {
      if (err?.rateLimited) {
        brokenReason = err.message || 'HTTP rate-limited';
        return { retry: false, cooled: false, broken: true };
      }
      if (String(err?.message || '').includes('空响应')) {
        successStreak = 0;
        emptyStreak++;
        if (emptyStreak < emptyThreshold) {
          if (nowFn() + shortBackoffMs < deadlineMs) {
            await sleepFn(shortBackoffMs);
          }
          return { retry: true, cooled: false, broken: false };
        }
        let result;
        const next = cooldownLock.then(async () => {
          if (brokenReason) {
            result = { retry: false, cooled: false, broken: true };
            return;
          }
          if (cooldownUntil > nowFn()) {
            const ok = await waitForCooldown(deadlineMs);
            result = ok ? { retry: true, cooled: true, broken: false } : { retry: false, cooled: false, broken: true };
            return;
          }
          emptyStreak = 0;
          cooldownRounds++;
          if (cooldownRounds > maxCooldownRounds) {
            brokenReason = '空响应熔断';
            result = { retry: false, cooled: false, broken: true };
            return;
          }
          cooldownTotal++;
          currentDelayMs = Math.min(maxDelayMs, currentDelayMs + 200);
          const cdMs = cooldownDurationsMs[Math.min(cooldownRounds - 1, cooldownDurationsMs.length - 1)];
          if (nowFn() + cdMs >= deadlineMs) {
            brokenReason = '预算不足停止冷静';
            result = { retry: false, cooled: false, broken: true };
            return;
          }
          cooldownUntil = nowFn() + cdMs;
          console.log(
            `[debut-radar] library cooldown #${cooldownTotal} (round ${cooldownRounds}/${maxCooldownRounds}) sleeping ${Math.round(cdMs / 1000)}s, delay->${currentDelayMs}ms`
          );
          await sleepFn(cdMs);
          result = { retry: true, cooled: true, cooldownMs: cdMs, broken: false };
        });
        cooldownLock = next.catch(() => {});
        await next;
        return result;
      }
      emptyStreak = 0;
      successStreak = 0;
      return { retry: false, cooled: false, broken: false };
    },
  };
}

async function loadScopes(maxSlices = 0) {
  let scopes = [];
  try {
    for (const g of ['1', '0']) {
      const { data, headers } = await fetchJson(
        `https://fanqienovel.com/api/author/book/category_list/v0/?gender=${g}`
      );
      if (data.code === 0 && Array.isArray(data.data)) {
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
    }
  } catch (e) {
    console.warn(`[debut-radar] category_list fallback to scopes.json: ${e.message}`);
  }
  if (!scopes.length) {
    const raw = JSON.parse(fs.readFileSync(path.join(HERE, 'scopes.json'), 'utf8').replace(/^\uFEFF/, ''));
    scopes = raw.map(([gender, cid, name]) => ({
      gender: String(gender),
      channel: String(gender) === '1' ? '男频' : '女频',
      cid: String(cid),
      name,
    }));
  }
  if (maxSlices > 0 && scopes.length > maxSlices) {
    // Pick balanced male + female slices for bounded smoke tests
    const male = scopes.filter((s) => s.gender === '1');
    const female = scopes.filter((s) => s.gender === '0');
    const out = [];
    for (let i = 0; out.length < maxSlices && (i < male.length || i < female.length); i++) {
      if (i < male.length && out.length < maxSlices) out.push(male[i]);
      if (i < female.length && out.length < maxSlices) out.push(female[i]);
    }
    return out;
  }
  return scopes;
}

export function selectDebutPhases(pool,day,slot) {
  if (slot === 'covers') return [];
  const phases = slot === 'primary' ? ['debutA','debutB'] :
    slot === 'recent' ? ['debutC'] : ['debutA','debutB','debutC'];
  const pending = phases.filter(k=>pool.healthV1?.[day]?.[k]?.status !== 'complete');
  if (pending.length || pool.healthV1?.[day]?.debutD?.status !== 'complete') pending.push('debutD');
  return pending;
}
export function resumePage(cursor,day) {
  return Math.max(0,(cursor.nextPage || 0) - (cursor.lastOkDay === day ? 0 : 1));
}

async function main() {
  const args = process.argv.slice(2);
  const pos = args.filter((a) => !a.startsWith('--'));
  const poolPath = pos[0] || 'debut-pool.json.gz';
  const argVal = (prefix, fallback) => {
    const hit = args.find((a) => a.startsWith(prefix));
    return hit ? hit.slice(prefix.length) : fallback;
  };
  const argNum = (prefix, fallback) => {
    const hit = args.find((a) => a.startsWith(prefix));
    if (!hit) return fallback;
    const n = Number(hit.slice(prefix.length));
    return Number.isFinite(n) ? n : fallback;
  };

  const catalogPath = argVal('--catalog=', 'catalog.gz');
  const coversOnly = args.includes('--covers-only');
  const skipObserve = args.includes('--skip-observe');
  const windowHours = argNum('--window-hours=', 16);
  const maxMinutes = argNum('--max-minutes=', coversOnly ? 25 : 65);
  const observeMinutes = Math.min(argNum('--observe-minutes=', 22),new Date(Date.now()+28800000).getUTCHours()===23?8:65);
  const listConcurrency = Math.max(1, Math.min(4, Math.trunc(argNum('--concurrency=', 1))));
  const observeConcurrency = Math.max(1, Math.min(12, Math.trunc(argNum('--observe-concurrency=', 8))));
  const listDelayMs = Math.max(80, Math.trunc(argNum('--delay=', 550)));
  const observeDelayMs = Math.max(40, Math.trunc(argNum('--observe-delay=', 80)));
  const maxSlices = Math.max(0, Math.trunc(argNum('--max-slices=', 0)));
  const dateLimit = Math.max(0, Math.trunc(argNum('--date-limit=', 400)));

  const startTime = Date.now();
  const today = cnDay(startTime);
  const untilMidnight = Date.parse(today+'T00:00:00+08:00')+86400000-startTime;
  const maxMs = Math.min(maxMinutes * 60000,untilMidnight-120000);
  if(maxMs<60000) throw Error('Insufficient time before daily rollover');

  const pool = fs.existsSync(poolPath)
    ? readGzJson(poolPath)
    : { version: 1, baseDate: today, lastRunDay: '', updated: '', stats: {}, books: {} };
  pool.books ??= {};
  pool.stats ??= {};
  const hour=new Date(startTime+8*3600000).getUTCHours();
  const automatic=process.env.TX_DEBUT_AUTO==='true';
  if ((automatic || process.env.GITHUB_ACTIONS==='true') && (!fs.existsSync(poolPath) || !Object.keys(pool.books).length)) throw Error('Missing existing debut pool');
  const slot = coversOnly ? 'covers' : args.find(v=>v.startsWith('--slot='))?.slice(7) ||
    (automatic && hour<22 ? 'primary':'fallback');
  const phases = selectDebutPhases(pool,today,slot);
  const recentFirst=slot==='fallback' && phases.includes('debutC') && pool.healthV1?.[today]?.debutB;
  if (recentFirst) phases.splice(0,phases.length,'debutC','debutD');
  let health;
  if (!coversOnly) {
    const ledger = pool.healthV1 ??= {};
    health = ledger[today] ??= {};
    for (const d of Object.keys(ledger).sort().slice(0,-14)) delete ledger[d];
  }
  const mark = (key,ok,reason,extra={})=>{
    health[key]={status:ok?'complete':'partial',reason:ok?'complete':reason,
      attempts:(health[key]?.attempts||0)+1,updatedAt:new Date().toISOString(),...extra};
  };
  let rankErrors = 0;
  if (!coversOnly && !phases.length) return;
  if (automatic && !coversOnly) {
    const prior=health[slot];
    if(prior && (prior.attempts>=2 || startTime-prior.at<1800000)) return;
    health[slot]={at:startTime,attempts:(prior?.attempts||0)+1};
  }
  if (!coversOnly) pool.baseDate ||= today;
  const isBootstrapDay = !pool.lastRunDay || pool.baseDate === today;

  // Read-only lookups from main catalog, today's daily snapshot, and cached book-dates
  const mainBooks = new Map();
  if (fs.existsSync(catalogPath)) {
    try {
      const cat = readGzJson(catalogPath);
      for (const b of cat.books || []) mainBooks.set(String(b.id), b);
    } catch {}
  }
  const mainDayRows = new Map();
  const mainDayFile = path.join('data', 'days', `${today}.json.gz`);
  if (!coversOnly && fs.existsSync(mainDayFile)) {
    try {
      const snap = readGzJson(mainDayFile);
      const provisional = new Set(snap?.provisional || []);
      for (const [id, arr] of Object.entries(snap?.rows || {})) {
        if (snap.date !== today || !/^\d+$/.test(id) || provisional.has(id) ||
            snap.sourceById?.[id] !== 'detail' || !Array.isArray(arr)) continue;
        const [observedAtSec, readers, words] = arr;
        if (!Number.isSafeInteger(readers) || readers < 0 || !Number.isSafeInteger(observedAtSec) ||
            readerWindow({nowMs: Date.now(), scheduled: false, observedAtSec}) !== 'keep') continue;
        mainDayRows.set(id, {readers, words: Number.isSafeInteger(words) && words > 0 ? words : null});
      }
    } catch {}
  }
  const bookDatesMeta = !coversOnly && fs.existsSync('data/book-dates.json.gz') ? readGzJson('data/book-dates.json.gz') : {};

  let scrubbed = 0;
  const preObsNow = Date.now();
  for (const [id, entry] of Object.entries(pool.books)) {
    if (sanitizeDurableCover(entry, '', preObsNow)) scrubbed++;
    if (entry.state === 'debut' || entry.state === 'pre') {
      const mb = mainBooks.get(id);
      if (mb) {
        for (const k of ['longCoverUrl', 'freshCoverUrl', 'coverUrl']) {
          if (mb[k] && sanitizeDurableCover(entry, mb[k], preObsNow)) scrubbed++;
        }
      }
      if (coversOnly) continue;
      if (!entry.start && bookDatesMeta[id]?.start) entry.start = bookDatesMeta[id].start;
      if (!entry.intro && mb?.intro) entry.intro = trimIntro(mb.intro);
      if (!entry.tags?.length && mb?.tags?.length) entry.tags = mergeTags(entry.tags, mb.tags, entry.cat);
      const dr = mainDayRows.get(id);
      if (dr && !hasDebutDetail(entry, today)) {
        entry.readers = dr.readers;
        if (dr.words) entry.words = dr.words;
        recordDebutDetail(entry, today, dr.readers, entry.words);
      }
    }
  }

  let rateLimited = '';
  let rankRequests = 0;
  let rankNewDebuts = 0;
  let sort0Pages = 0;
  let sort1Pages = 0;
  let channelBNew = 0;
  let channelCNew = 0;
  let listCtrl = null;
  let listCircuitBroken = '';

  const upsertBook = (incoming) => {
    const id = String(incoming.id || '');
    const existing = pool.books[id] || null;
    const prevState = existing?.state || '';
    const next = evaluateDebutTransition(existing, incoming, {
      today,
      nowMs: Date.now(),
      isBootstrapDay,
      mainCatalogBook: mainBooks.get(id) || null,
      knownStart: bookDatesMeta[id]?.start || '',
    });
    if (!next) return { saved: false, becameDebut: false };
    pool.books[id] = next;
    return {
      saved: true,
      becameDebut: next.state === 'debut' && prevState !== 'debut',
    };
  };

  if (!coversOnly) {
    const scopes = await loadScopes(maxSlices);
    console.log(
      `[debut-radar] today=${today} bootstrap=${isBootstrapDay} existingPool=${Object.keys(pool.books).length} scopes=${scopes.length}`
    );

    // Channel A: Official 40-category New Book Rank deep sweep (1..300+)
    if (phases.includes('debutA')) await runPool(
      scopes,
      4,
      async (scope) => {
        if (rateLimited || Date.now() - startTime > maxMs) return;
        let version = '';
        let lastSig = '';
        for (const offset of [0, 100, 200, 300]) {
          if (rateLimited || Date.now() - startTime > maxMs) break;
          await sleep(160);
          try {
            rankRequests++;
            const q = new URLSearchParams({
              app_id: 2503,
              rank_list_type: 3,
              offset,
              limit: 100,
              category_id: scope.cid,
              gender: scope.gender,
              rankMold: 1,
              rank_version: version,
            });
            const { data, headers } = await fetchJson(`https://fanqienovel.com/api/rank/category/list?${q}`);
            if (cnDay() !== today || data.code !== 0) { rankErrors++; break; }
            const list = data.data?.book_list || [];
            if (!list.length) break;
            const sig = list.map((b) => b.bookId).join(',');
            if (sig === lastSig) break;
            lastSig = sig;
            version = data.data.rankVersion || version;
            const font = headers.get('x-tt-zhal') || '';
            for (const b of list) {
              const id = String(b.bookId || '');
              if (!/^\d+$/.test(id)) continue;
              const pos = /^\d+$/.test(String(b.currentPos)) ? Number(b.currentPos) : null;
              const readers = /^\d+$/.test(String(b.read_count)) ? Number(b.read_count) : null;
              const words = /^\d+$/.test(String(b.wordNumber)) ? Number(b.wordNumber) : null;
              const rawLpt = /^\d+$/.test(String(b.lastChapterUpdateTime)) ? Number(b.lastChapterUpdateTime) : null;
              const lpt = rawLpt && rawLpt > 946684800 ? rawLpt : null;
              const status = ({ '0': '已完结', '1': '连载中' })[String(b.creationStatus)] || '';
              const res = upsertBook({
                id,
                title: decodeRank(b.bookName, font),
                author: decodeRank(b.author, font),
                intro: decodeRank(b.abstract, font),
                ch: scope.channel,
                cat: scope.name,
                status,
                words,
                readers,
                lpt,
                coverUrl: b.thumbUri,
                isNewRank: true,
                newRankPos: pos,
                newRankCat: scope.name,
                exactToday: true,
              });
              if (res.becameDebut) rankNewDebuts++;
            }
            if (list.length < 100) break;
          } catch (e) {
            rankErrors++;
            if (e.rateLimited) rateLimited = e.message;
            break;
          }
        }
      },
      { shouldStop: () => Boolean(rateLimited) || Date.now() - startTime > maxMs }
    );
    if (phases.includes('debutA')) mark('debutA',!rankErrors && !rateLimited && Date.now()-startTime<=maxMs,'rank-incomplete',{rankRequests,rankErrors});
    console.log(`[channel-A newrank] reqs=${rankRequests} newDebuts=${rankNewDebuts} stopped=${rateLimited || 'ok'}`);

    // Reserve observeMinutes for Channel D + start-date lookup; split discovery budget 50/50 between B and C
    const discoveryDeadline = startTime + Math.max(60_000, maxMs - (skipObserve ? 0 : (observeMinutes + 4) * 60 * 1000));
    const remDiscoveryMs = Math.max(30_000, discoveryDeadline - Date.now());
    const channelBDeadline = Math.min(discoveryDeadline, Date.now() + Math.floor(remDiscoveryMs * 0.5));
    listCtrl = createListRateController({ baseDelayMs: listDelayMs });

    const runLibraryChannel = async ({ sort, maxPage, deadlineMs, onRows }) => {
      const key = sort ? 'debutC' : 'debutB';
      if (!phases.includes(key)) return;
      const cursor = health[key]?.cursor || {};
      const slice = s=>[s.gender,s.cid,sort].join('/');
      await runPool(
        scopes,
        listConcurrency,
        async (scope) => {
          if (rateLimited || listCircuitBroken || Date.now() >= deadlineMs) return;
          let stopStreak = 0;
          const point = cursor[slice(scope)] ??= {};
          if (point.done) return;
          let lastSig = '';
          let pg = resumePage(point,today);
          let pageRetries = 0;
          while (pg <= maxPage) {
            if (rateLimited || listCircuitBroken || Date.now() >= deadlineMs) break;
            if (!(await listCtrl.waitSlot(deadlineMs))) {
              if (listCtrl.state.brokenReason) listCircuitBroken = listCtrl.state.brokenReason;
              break;
            }
            try {
              const q = new URLSearchParams({
                page_count: 18,
                page_index: pg,
                gender: scope.gender,
                category_id: scope.cid,
                creation_status: 1,
                word_count: 0,
                book_type: -1,
                sort,
              });
              const { data, headers } = await fetchJson(`https://fanqienovel.com/api/author/library/book_list/v0/?${q}`);
              if (cnDay() !== today) { listCircuitBroken='day-rollover'; break; }
              listCtrl.onSuccess();
              if (data.code !== 0 || !Array.isArray(data.data?.book_list)) throw new Error(`code=${data.code}`);
              const { book_list: rows, has_more: hasMore } = data.data;
              if (![true, false, 0, 1].includes(hasMore) || rows.some(row => !row?.book_id)) {
                throw new Error('Invalid library page');
              }
              if (!rows.length) {
                if (hasMore) throw new Error('Empty library page with more results');
                point.done = true;
                break;
              }
              const sig = rows.map((r) => r.book_id).join(',');
              if (sig === lastSig) throw new Error('Repeated library page');
              lastSig = sig;
              pageRetries = 0;
              const font = headers.get('x-tt-zhal') || '';
              const { shouldBreakStreak } = onRows(rows, font, scope);
              point.nextPage=++pg;
              point.lastOkDay=today;
              if (shouldBreakStreak) {
                stopStreak++;
                if (stopStreak >= 2) { point.done=true; break; }
              } else {
                stopStreak = 0;
              }
              if (!hasMore) { point.done=true; break; }
            } catch (e) {
              const res = await listCtrl.onError(e, deadlineMs);
              if (res.broken) {
                if (e.rateLimited) rateLimited = e.message;
                listCircuitBroken = listCtrl.state.brokenReason || e.message || '列表熔断';
                break;
              }
              if (res.retry && pageRetries < 2) {
                pageRetries++;
                continue;
              }
              break; // Keep failed page for the next slot.
            }
          }
          if (pg > maxPage) point.done=true;
        },
        { shouldStop: () => Boolean(rateLimited || listCircuitBroken) || Date.now() >= deadlineMs }
      );
      mark(key,scopes.length>0 && scopes.every(s=>cursor[slice(s)]?.done),
        listCircuitBroken || rateLimited || 'unfinished-scopes',{cursor,okPages:sort?sort1Pages:sort0Pages});
    };

    const parseLibraryRows = (rows, font, scope) => {
      const items = [];
      for (const b of rows) {
        const id = String(b.book_id || '');
        if (!/^\d+$/.test(id)) continue;
        const readers = parseCount(decodeLibrary(b.read_count, font));
        const words = parseCount(decodeLibrary(b.word_count, font));
        const rawLpt = Number(b.last_chapter_time);
        const lpt = Number.isSafeInteger(rawLpt) && rawLpt > 946684800 ? rawLpt : null;
        const upRes = upsertBook({
          id,
          title: decodeLibrary(b.book_name, font),
          author: decodeLibrary(b.author, font),
          intro: decodeLibrary(b.abstract, font),
          ch: scope.channel,
          cat: scope.name,
          status: b.creation_status === 0 ? '已完结' : '连载中',
          words,
          readers,
          lpt,
          coverUrl: b.thumb_url || b.thumb_uri, // 0.2h URLs automatically rejected by sanitizeDurableCover
        });
        items.push({ readers, lpt, becameDebut: upRes.becameDebut });
      }
      return items;
    };

    // Channel B: Web library sort=0 & word_count=0 (<=300k words) down to 1,000 readers waterline
    await runLibraryChannel({
      sort: 0,
      maxPage: 100,
      deadlineMs: channelBDeadline,
      onRows: (rows, font, scope) => {
        sort0Pages++;
        let hasGe1k = false;
        for (const it of parseLibraryRows(rows, font, scope)) {
          if (it.readers !== null && it.readers >= 1000) hasGe1k = true;
          if (it.becameDebut) channelBNew++;
        }
        return { shouldBreakStreak: !hasGe1k };
      },
    });
    console.log(
      `[channel-B sort=0] pages=${sort0Pages} newDebuts=${channelBNew} cooldowns=${listCtrl.state.cooldownTotal} delay=${listCtrl.state.currentDelayMs}ms circuit=${listCircuitBroken || 'ok'}`
    );

    // Channel C: Web library sort=1 (latest updates) & word_count=0 over last 26h
    const cutoffSec = phases.includes('debutC') ? (health.cutoffSec ??= Math.floor(startTime / 1000) - 26 * 3600) : 0;
    await runLibraryChannel({
      sort: 1,
      maxPage: 300,
      deadlineMs: discoveryDeadline,
      onRows: (rows, font, scope) => {
        sort1Pages++;
        let validLpt = 0;
        let recentHits = 0;
        for (const it of parseLibraryRows(rows, font, scope)) {
          if (it.lpt !== null) {
            validLpt++;
            if (it.lpt >= cutoffSec) recentHits++;
          }
          if (it.becameDebut) channelCNew++;
        }
        return { shouldBreakStreak: validLpt > 0 && recentHits === 0 };
      },
    });
    console.log(
      `[channel-C sort=1] pages=${sort1Pages} newDebuts=${channelCNew} cooldowns=${listCtrl.state.cooldownTotal} delay=${listCtrl.state.currentDelayMs}ms circuit=${listCircuitBroken || 'ok'}`
    );
  }

  // Channel D: Exact /api/book/info observation & durable 24h cover renewal
  const nowObs = Date.now();
  const minCoverExpMs = nowObs + windowHours * 3600 * 1000;
  const tier1 = [];
  const tier2 = [];
  const tier3 = [];
  const tier4 = [];
  const coverOnlyIds = new Set();
  let active14dTotal = 0;
  let active14dAlreadyExact = 0;

  for (const [id, entry] of Object.entries(pool.books)) {
    if (entry.state === 'debut') {
      const ageFromDebut = dayDiff(entry.debutDate, today);
      const is14d = ageFromDebut <= 14;
      if (is14d) active14dTotal++;
      const hasExactToday = hasDebutDetail(entry, today);
      if (is14d && hasExactToday) active14dAlreadyExact++;
      const needsCover = bestCoverExpiryMs(entry) < minCoverExpMs;
      const needsMeta = !entry.intro || !entry.ch || !entry.tags?.length;
      if (coversOnly) {
        if ((is14d || (ageFromDebut <= 30 && (entry.readers || 0) >= 1000)) && needsCover) {
          (is14d ? tier2 : tier3).push(id);
        }
      } else {
        if (entry.debutDate === today && (!hasExactToday || needsCover || needsMeta)) {
          tier1.push(id);
          if (hasExactToday && !needsMeta) coverOnlyIds.add(id);
        } else if (is14d && (!hasExactToday || needsCover || needsMeta)) {
          tier2.push(id);
          if (hasExactToday && !needsMeta) coverOnlyIds.add(id);
        } else if (ageFromDebut <= 30 && (entry.readers || 0) >= 1000 && needsCover) {
          tier3.push(id);
          coverOnlyIds.add(id);
        }
      }
    } else if (entry.state === 'pre') {
      const needsCover = bestCoverExpiryMs(entry) < minCoverExpMs;
      const needsMeta = !entry.intro || !entry.tags?.length;
      if ((needsCover || (!coversOnly && needsMeta)) && ((entry.words || 0) >= 80000 || (entry.readers || 0) >= 500 || !entry.intro)) {
        tier4.push(id);
        if (hasDebutDetail(entry, today) && !needsMeta) coverOnlyIds.add(id);
      }
    }
  }

  const byHotPriority = (a, b) => {
    const ba = pool.books[a];
    const bb = pool.books[b];
    const pa = ba.bestNewPos ? 0 : 1;
    const pb = bb.bestNewPos ? 0 : 1;
    return pa - pb || (bb.readers || 0) - (ba.readers || 0) || (bb.words || 0) - (ba.words || 0);
  };
  tier1.sort(byHotPriority);
  tier2.sort(byHotPriority);
  tier3.sort(byHotPriority);
  tier4.sort(byHotPriority);

  const observeQueue = [...tier1, ...tier2, ...tier3, ...tier4.slice(0, 2000)];
  console.log(
    `[channel-D queue] coversOnly=${coversOnly} t1=${tier1.length} t2=${tier2.length} t3=${tier3.length} t4=${Math.min(tier4.length, 2000)} total=${observeQueue.length}`
  );

  if (coversOnly && observeQueue.length === 0 && scrubbed === 0) {
    console.log('[debut-radar] covers-only queue empty and no scrubs, skipping rewrite');
    return;
  }

  let obsOk = 0;
  let obsErrs = 0;
  let coversUpdated = 0;
  let coversOk = 0;
  let coversErrs = 0;
  let consecutiveErrs = 0;
  let cooldownUntil = 0;
  let obsRateLimited = '';
  const obsStart = Date.now();
  const obsMaxMs = Math.min(observeMinutes * 60 * 1000, Math.max(30_000, maxMs - (obsStart - startTime) - 60_000));

  if (!skipObserve && observeQueue.length > 0) {
    await runPool(
      observeQueue,
      observeConcurrency,
      async (id) => {
        if (obsRateLimited || Date.now() - obsStart > obsMaxMs) return;
        while (Date.now() < cooldownUntil) {
          if (obsRateLimited || Date.now() - obsStart > obsMaxMs) return;
          await sleep(400);
        }
        if (observeDelayMs > 0) await sleep(observeDelayMs);
        try {
          const { data } = await fetchJson(`https://fanqienovel.com/api/book/info?bookId=${id}`, {
            timeoutMs: 12000,
            retries: 1,
          });
          if (!coversOnly && cnDay() !== today) { obsRateLimited='day-rollover'; return; }
          const d = data?.data;
          if (data?.code !== 0 || String(d?.bookId) !== id) {
            throw new Error(`code=${data?.code}`);
          }
          if (coversOnly || coverOnlyIds.has(id)) {
            const receivedAt = Date.now();
            const cover = sanitizeImageUrl(d.thumbUrl || d.thumbUri);
            if (!cover || urlExpiresMs(cover) - receivedAt <= MIN_DURABLE_COVER_TTL_MS) {
              throw new Error('missing or expired cover');
            }
            if (sanitizeDurableCover(pool.books[id], cover, receivedAt)) coversUpdated++;
            coversOk++;
            consecutiveErrs = 0;
            return;
          }
          consecutiveErrs = 0;
          const rc = detailReaderCount(d, id);
          if (rc === null) throw new Error('missing readCount');
          const wn = Number(d.wordNumber);
          const lpt = Number(d.lastPublishTime);
          const status = d.creationStatus === '0' || d.creationStatus === 0
            ? '已完结'
            : d.creationStatus === '1' || d.creationStatus === 1
              ? '连载中'
              : '';
          const catParsed = parseCategoryV2(d.categoryV2);
          upsertBook({
            id,
            title: d.bookName,
            author: d.author,
            intro: d.abstract,
            ch: catParsed?.channel || undefined,
            cat: catParsed?.primary?.[0] || undefined,
            tags: catParsed?.tags || [],
            status,
            words: Number.isSafeInteger(wn) && wn > 0 ? wn : undefined,
            readers: rc,
            lpt: Number.isSafeInteger(lpt) && lpt > 946684800 ? lpt : undefined,
            coverUrl: d.thumbUrl || d.thumbUri,
            preferCh: Boolean(catParsed?.channel && catParsed.channel !== '共用'),
            preferCat: Boolean(catParsed?.primary?.length),
            preferMeta: true,
            exactToday: true,
          });
          obsOk++;
          if (obsOk % 1000 === 0) {
            console.log(`[channel-D progress] ok=${obsOk}/${observeQueue.length} errs=${obsErrs}`);
          }
        } catch (e) {
          if (coversOnly || coverOnlyIds.has(id)) coversErrs++;
          else obsErrs++;
          consecutiveErrs++;
          if (e.rateLimited || consecutiveErrs >= 18) {
            obsRateLimited = e.message || 'consecutive-errors';
          } else if (consecutiveErrs === 4) {
            cooldownUntil = Date.now() + 5000;
          } else if (consecutiveErrs >= 8) {
            cooldownUntil = Date.now() + 15000;
          }
        }
      },
      { shouldStop: () => Boolean(obsRateLimited) || Date.now() - obsStart > obsMaxMs }
    );
    console.log(`[channel-D done] ok=${obsOk} errs=${obsErrs} stopped=${obsRateLimited || 'ok'}`);
  }

  if (coversOnly) {
    const summary = {
      date: today, coversOnly, attempted: coversOk + coversErrs, observed: coversOk, obsErrs: coversErrs,
      coversUpdated, scrubbed, stopped: obsRateLimited || 'complete',
    };
    pool.updated = new Date().toISOString();
    pool.stats.lastCovers = summary;
    writeGzJson(poolPath, pool);
    console.log(`[debut-radar done] ${JSON.stringify(summary)}`);
    return;
  }

  // Lightweight first-chapter start-date lookup ONLY inside debut-pool.json.gz (never touches data/book-dates.json.gz)
  let dateOk = 0;
  if (!skipObserve && dateLimit > 0 && !obsRateLimited) {
    const dateDeadline = Math.min(startTime + maxMs - 15_000, Date.now() + 4 * 60 * 1000);
    const dateQueue = Object.entries(pool.books)
      .filter(([, b]) => b.state === 'debut' && !b.start && ((b.readers || 0) >= 1000 || b.bestNewPos))
      .sort((a, b) => {
        const ba = a[1];
        const bb = b[1];
        return (bb.debutDate === today ? 1 : 0) - (ba.debutDate === today ? 1 : 0) ||
          (bb.readers || 0) - (ba.readers || 0);
      })
      .slice(0, dateLimit)
      .map(([id]) => id);

    await runPool(
      dateQueue,
      4,
      async (id) => {
        if (Date.now() > dateDeadline) return;
        await sleep(220);
        try {
          const { data } = await fetchJson(
            `https://fanqienovel.com/api/reader/directory/detail?bookId=${id}`,
            { timeoutMs: 12000, retries: 1 }
          );
          if (data?.code !== 0 || !Array.isArray(data.data?.chapterListWithVolume)) return;
          const chapters = data.data.chapterListWithVolume.flat();
          let first = chapters.find((c) => String(c.realChapterOrder) === '1' && Number(c.firstPassTime) > 0);
          if (!first) {
            const valid = chapters.filter((c) => Number(c.firstPassTime) > 0);
            valid.sort((a, b) => Number(a.firstPassTime) - Number(b.firstPassTime));
            first = valid[0];
          }
          if (first) {
            pool.books[id].start = cnDay(Number(first.firstPassTime) * 1000);
            dateOk++;
          }
        } catch {}
      },
      { shouldStop: () => Date.now() > dateDeadline }
    );
    console.log(`[debut-dates] fetched=${dateOk}/${dateQueue.length}`);
  }

  const pruned = pruneDebutPool(pool, today);

  let newDebutsToday = 0;
  let debutTotal = 0;
  let active14dNow = 0;
  let active14dObservedNow = 0;
  let preTotal = 0;
  let baselineTotal = 0;
  for (const entry of Object.values(pool.books)) {
    if (entry.state === 'debut') {
      debutTotal++;
      if (entry.debutDate === today) newDebutsToday++;
      if (dayDiff(entry.debutDate, today) <= 14) {
        active14dNow++;
        if (hasDebutDetail(entry, today)) active14dObservedNow++;
      }
    } else if (entry.state === 'pre') {
      preTotal++;
    } else if (entry.state === 'baseline') {
      baselineTotal++;
    }
  }

  pool.lastRunDay = today;
  pool.updated = new Date().toISOString();
  const summary = {
    date: today,
    coversOnly,
    rankRequests,
    sort0Pages,
    sort1Pages,
    channelBNew,
    channelCNew,
    cooldowns: listCtrl?.state.cooldownTotal || 0,
    finalDelayMs: listCtrl?.state.currentDelayMs || listDelayMs,
    observed: obsOk,
    obsErrs,
    dateOk,
    pruned,
    newDebuts: newDebutsToday,
    debutTotal,
    active14d: active14dNow,
    active14dObserved: active14dObservedNow,
    observedRatio: active14dNow > 0 ? Number((active14dObservedNow / active14dNow).toFixed(3)) : 1,
    preCount: preTotal,
    baselineCount: baselineTotal,
    coversOk, coversErrs, coversUpdated,
    stopped: obsRateLimited || rateLimited || listCircuitBroken || 'complete',
  };

  mark('debutD',!skipObserve && !obsRateLimited && summary.observedRatio>=0.75,'observations-incomplete',{obsOk,obsErrs});
  pool.stats.lastRun=summary;
  const pending=selectDebutPhases(pool,today,'fallback');
  if (pending.length) console.warn('::warning::首秀尚待完成 '+pending.join(','));
  writeGzJson(poolPath, pool);
  console.log(`[debut-radar done] ${JSON.stringify(summary)}`);
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
