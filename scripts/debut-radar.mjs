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
import {claimSlot, finishSlot} from './run-health.mjs';
import {
  DATE_RESERVE_MINUTES, DEBUT_CUTOFF, FINAL_OBSERVE_MINUTES, FINAL_SLOT, latestFinalStart,
  RECOVERY_SLOT, RECOVERY_CLOSE, RECOVERY_MAX_MINUTES, RECOVERY_PHASES, recordDebutPause, debutRecoveryDecision,
} from './debut-recovery.mjs';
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
  let lastStarted;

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
    async waitSlot(deadlineMs, paced = false) {
      if (brokenReason || nowFn() >= deadlineMs) return false;
      if (!(await waitForCooldown(deadlineMs))) return false;
      // On the single-worker recent list, count network time towards the minimum
      // interval between starts. Never shorten error backoff or cooldown waits.
      const elapsed = paced && successStreak > 0 && lastStarted !== undefined ? nowFn() - lastStarted : 0;
      const delay = Math.max(0, currentDelayMs - elapsed);
      if (delay > 0) await sleepFn(delay);
      if (brokenReason || nowFn() >= deadlineMs) return false;
      lastStarted = nowFn();
      return true;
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

async function loadScopes(maxSlices = 0, deadline = Infinity, onRateLimited = () => {}) {
  const scopes = [];
  for (const g of ['1', '0']) {
    const timeLeft = deadline - Date.now();
    if (timeLeft <= 0) break;
    try {
      const { data, headers } = await fetchJson(
        'https://fanqienovel.com/api/author/book/category_list/v0/?gender=' + g,
        {timeoutMs:Math.min(15000,timeLeft),retries:0},
      );
      if (data.code !== 0 || !Array.isArray(data.data)) continue;
      const font = headers.get('x-tt-zhal') || '';
      for (const item of data.data) {
        if (item.label === '\u4e3b\u5206\u7c7b' && /^\\d+$/.test(String(item.category_id))) {
          scopes.push({
            gender: g,
            channel: g === '1' ? '\u7537\u9891' : '\u5973\u9891',
            cid: String(item.category_id),
            name: decodeLibrary(item.name, font),
          });
        }
      }
    } catch (e) {
      console.warn('[debut-radar] category_list fallback to scopes.json');
      if (e.rateLimited) { onRateLimited(e); break; }
    }
  }
  const observedGenders = new Set(scopes.map(scope => scope.gender));
  if (observedGenders.size < 2) {
    const raw = JSON.parse(fs.readFileSync(path.join(HERE, 'scopes.json'), 'utf8').replace(/^\\uFEFF/, ''));
    for (const [gender, cid, name] of raw) {
      const g = String(gender);
      if (observedGenders.has(g)) continue;
      scopes.push({gender:g,channel:g === '1' ? '\u7537\u9891' : '\u5973\u9891',cid:String(cid),name});
    }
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
  let order;
  if (slot === 'primary') order = ['debutA', 'debutB', 'debutD'];
  else if (slot === 'recovery') order = RECOVERY_PHASES;
  else if (slot === 'recent') order = ['debutC', 'debutD'];
  else order = ['debutC', 'debutD', 'debutA', 'debutB'];
  const unfinished = order.filter(key => pool.healthV1?.[day]?.[key]?.status !== 'complete');
  // A resumed discovery can add books that still need a detail request.
  return unfinished.length ? order.filter(key => key === 'debutD' || unfinished.includes(key)) : [];
}

export function debutSchedule({day, startTime, planStatus, planDay, planSlot, automatic, coversOnly = false, explicitSlot}) {
  if (planStatus === 'invalid' || (planStatus === 'scheduled' && planDay !== day)) return null;
  const hour = new Date(startTime + 28800000).getUTCHours();
  const scheduled = planStatus === 'scheduled';
  const planned = {'07:23':'covers', '19:23':'primary', [RECOVERY_SLOT]:'recovery', [FINAL_SLOT]:'fallback'}[planSlot];
  if (scheduled && (!planned || (planned === 'covers') !== coversOnly)) return null;
  const slot = scheduled ? planned : coversOnly ? 'covers' : (explicitSlot || (automatic && hour < 22 ? 'primary' : 'fallback'));
  const lateRound = scheduled ? planSlot === FINAL_SLOT : hour === 23;
  return {slot, observationLimit: slot==='recovery' ? 4 : lateRound ? FINAL_OBSERVE_MINUTES : 65,
    cutoff: Date.parse(day + 'T' + (slot==='recovery' ? RECOVERY_CLOSE : DEBUT_CUTOFF) + ':00+08:00')};
}

// The early pass uses spare primary discovery time only. A completed early
// scope still needs an independent page-zero pass in the late slot.
export function recentCutoff(early, key, fullCutoff) {
  if (!early?.cursor?.[key]?.done || !Number.isSafeInteger(early.startedSec)) return fullCutoff;
  return Math.max(fullCutoff, early.startedSec - 3600);
}

export function bookUnavailable(data) {
  return data?.code === -1 && String(data.message ?? '').trim() === '查无此书';
}

export function resumePage(cursor,day) {
  return cursor.lastOkDay === day ? Math.max(0, cursor.nextPage || 0) : 0;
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
  const requestedObserveMinutes = argNum('--observe-minutes=', 22);
  const listConcurrency = Math.max(1, Math.min(4, Math.trunc(argNum('--concurrency=', 1))));
  const observeConcurrency = Math.max(1, Math.min(12, Math.trunc(argNum('--observe-concurrency=', 8))));
  const listDelayMs = Math.max(80, Math.trunc(argNum('--delay=', 550)));
  const observeDelayMs = Math.max(40, Math.trunc(argNum('--observe-delay=', 80)));
  const maxSlices = Math.max(0, Math.trunc(argNum('--max-slices=', 0)));
  const dateLimit = Math.max(0, Math.trunc(argNum('--date-limit=', 400)));

  const startTime = Date.now();
  const today = cnDay(startTime);
  const automatic = process.env.TX_DEBUT_AUTO === 'true' || process.env.TX_PLAN_STATUS === 'scheduled';
  const schedule = debutSchedule({
    day: today, startTime, planStatus: process.env.TX_PLAN_STATUS, planDay: process.env.TX_PLAN_DAY,
    planSlot: process.env.TX_PLAN_SLOT, automatic, coversOnly,
    explicitSlot: args.find(v => v.startsWith('--slot='))?.slice(7),
  });
  if (!schedule) {
    console.warn('[debut-radar] invalid planned slot');
    return;
  }
  const {slot, observationLimit, cutoff} = schedule;
  if (process.env.TX_PLAN_SLOT===FINAL_SLOT && startTime>latestFinalStart(today)) {
    console.log('[debut-recovery] final-window-closed');
    return;
  }
  const maxMs = Math.min(maxMinutes * 60000, slot==='recovery' ? RECOVERY_MAX_MINUTES*60000 : Infinity, cutoff - startTime);
  const observeMinutes = Math.min(requestedObserveMinutes, observationLimit);
  if (maxMs < 60000) {
    if (slot==='recovery') { console.log('[debut-recovery] recovery-window-closed'); return; }
    throw Error('Insufficient time before daily rollover');
  }
  const pool = fs.existsSync(poolPath)
    ? readGzJson(poolPath)
    : { version: 1, baseDate: today, lastRunDay: '', updated: '', stats: {}, books: {} };
  pool.books ??= {};
  pool.stats ??= {};
  if ((automatic || process.env.GITHUB_ACTIONS === 'true') && (!fs.existsSync(poolPath) || !Object.keys(pool.books).length)) {
    throw Error('Missing existing debut pool');
  }
  const recoveryDecision=debutRecoveryDecision(pool,today,slot,startTime);
  if (recoveryDecision.skip) {
    console.log('[debut-recovery] '+JSON.stringify(recoveryDecision));
    return;
  }
  const phases = selectDebutPhases(pool,today,slot);
  let health, ledger;
  if (!coversOnly) {
    ledger = pool.healthV1 ??= {};
    health = ledger[today] ??= {};
    for (const d of Object.keys(ledger).sort().slice(0,-14)) delete ledger[d];
  }
  const mark = (key,ok,reason,extra={})=>{
    health[key]={status:ok?'complete':'partial',reason:ok?'complete':reason,
      attempts:(health[key]?.attempts||0)+1,updatedAt:new Date().toISOString(),...extra};
  };
  // List positions can change overnight. Keep today's checkpoint, but start
  // a new day at page zero so newly ranked books cannot be skipped.
  const phaseCursor = key => Object.fromEntries(
    Object.entries(health[key]?.cursor || {}).filter(([, point]) =>
      point.lastOkDay === today || (point.done && !point.lastOkDay && !point.nextPage)
    )
  );
  let rankErrors = 0;
  if (!coversOnly && !phases.length) return;
  const slotKey = process.env.TX_PLAN_KEY || slot;
  if (automatic && !coversOnly) {
    const old = health[slot];
    // Migrate the old per-slot retry count when the old receiver is still in use.
    if (old && !process.env.TX_PLAN_KEY) (health.slots ??= {})[slot] ??= old;
    if (!claimSlot(ledger,today,slotKey,startTime)) return;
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
  const recordPause=(source,reason,error)=>{
    const pause=recordDebutPause(pool,{day:today,slot,source,reason,error});
    if (pause) console.log('[debut-recovery] '+JSON.stringify(pause));
  };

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
    // Reserve time for D and start-date lookups, including during taxonomy discovery.
    const reserve = skipObserve ? 0 : (observeMinutes + DATE_RESERVE_MINUTES) * 60000;
    const discoveryDeadline = startTime + Math.max(0, maxMs - reserve);
    const preScan = slot === 'primary' && automatic && !skipObserve && !health.debutC && !health.earlyC;
    const needScopes = preScan || phases.some(phase => phase !== 'debutD');
    const scopes = needScopes ? await loadScopes(maxSlices,discoveryDeadline,e=>{
      rateLimited=e.message; recordPause('taxonomy',null,e);
    }) : [];
    console.log('[debut-radar] today=' + today + ' bootstrap=' + isBootstrapDay +
      ' existingPool=' + Object.keys(pool.books).length + ' scopes=' + scopes.length);
    listCtrl = createListRateController({ baseDelayMs: listDelayMs });

    // Channel A: Official 40-category New Book Rank deep sweep (1..300+)
    const rankCursor = phaseCursor('debutA');
    const rankKey = scope => scope.gender + '/' + scope.cid;
    const runChannelA = async () => {
      if (!phases.includes('debutA')) return;
      await runPool(
        scopes,
        4,
        async (scope) => {
          if (rateLimited || Date.now() >= discoveryDeadline) return;
          const point = rankCursor[rankKey(scope)] ??= {};
          if (point.done) return;
          let version = point.lastOkDay === today ? point.version || '' : '';
          let lastSig = point.lastOkDay === today ? point.lastSig || '' : '';
          let retryPage = -1;
          for (let page = resumePage(point,today); page <= 3; page++) {
            const offset = page * 100;
            if (rateLimited || Date.now() >= discoveryDeadline) break;
            await sleep(160);
            if (Date.now() >= discoveryDeadline) break;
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
              const { data, headers } = await fetchJson(`https://fanqienovel.com/api/rank/category/list?${q}`, {
                timeoutMs: Math.min(15000, discoveryDeadline - Date.now()), retries: 0,
              });
              if (cnDay() !== today) break;
              if (data.code !== 0 || !Array.isArray(data.data?.book_list)) throw Error('invalid-rank-page');
              const list = data.data.book_list;
              if (!list.length) { Object.assign(point, {done:true, lastOkDay:today}); break; }
              const sig = list.map((b) => b.bookId).join(',');
              if (sig === lastSig) throw Error('duplicate-rank-page');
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
              Object.assign(point, {nextPage:page + 1, lastOkDay:today, version, lastSig});
              if (list.length < 100 || page === 3) { point.done = true; break; }
            } catch (e) {
              rankErrors++;
              const cause = e.rateLimited ? 'rate-limited' :
                ['duplicate-rank-page','invalid-rank-page'].includes(e.message) ? e.message : 'request-error';
              console.warn('[debut-rank]',rankKey(scope),'page='+ (page+1),cause,'status='+ (e.status||'-'));
              if (e.rateLimited) { rateLimited = e.message; recordPause('rank',null,e); }
              if (!rateLimited && ![404,444].includes(e.status) && retryPage !== page &&
                  Date.now()+2500 < discoveryDeadline && cnDay()===today) {
                retryPage=page;
                await sleep(1200);
                page--; // Retry this exact offset/version once. Never skip the failed page.
                continue;
              }
              break;
            }
          }
        },
        { shouldStop: () => Boolean(rateLimited) || Date.now() >= discoveryDeadline }
      );
      mark('debutA',scopes.length > 0 && scopes.every(scope => rankCursor[rankKey(scope)]?.done),
        rateLimited?'rate-limited':'rank-incomplete',{rankRequests,rankErrors,cursor:rankCursor,totalScopes:scopes.length,
          remaining:scopes.filter(scope => !rankCursor[rankKey(scope)]?.done).length});
      console.log(`[channel-A newrank] reqs=${rankRequests} newDebuts=${rankNewDebuts} stopped=${rateLimited || 'ok'}`);
    };

    const runLibraryChannel = async ({ sort, maxPage, deadlineMs, onRows, early = false }) => {
      const key = early ? 'earlyC' : sort ? 'debutC' : 'debutB';
      if (!early && !phases.includes(key)) return;
      const initialPages = sort ? sort1Pages : sort0Pages;
      const priorPages = health[key]?.okPages || 0;
      const startedSec = health[key]?.startedSec || Math.floor(Date.now()/1000);
      let errors = 0, capped = 0;
      const cursor = phaseCursor(key);
      const slice = s=>[s.gender,s.cid,sort].join('/');
      // Rotate overdue scopes forward so that repeated deadlines cannot always
      // strand the tail of the taxonomy. Both genders retain the same rules.
      const age = scope => {
        const id = slice(scope);
        if (sort && !early && health.earlyC?.cursor?.[id]?.done) return today;
        return Object.keys(ledger).sort().reverse().find(d => d < today &&
          ledger[d]?.[sort ? 'debutC' : 'debutB']?.cursor?.[id]?.done) || '';
      };
      // C is ordered by most recent updates. A single large category used to
      // monopolize the first 120-170 requests until the upstream empty-response
      // circuit opened. Visit every unfinished category in small page batches
      // before going deeper. Preserve the same request pacing, retry limit,
      // circuit breaker and per-scope cap as before.
      const recentOrder = [...scopes];
      if (sort && recentOrder.length) {
        const offset = dayDiff('2020-01-01', today) % recentOrder.length;
        recentOrder.push(...recentOrder.splice(0, offset));
      }
      const ordered = recentOrder.sort((a,b) => age(a).localeCompare(age(b)));
      const states = new Map(ordered.map(scope => {
        const point = cursor[slice(scope)] ??= {};
        const pg = resumePage(point,today);
        return [scope,{point,pg,lastPage:pg+maxPage,lastSig:'',stopStreak:0,pageRetries:0,blocked:false}];
      }));
      const shouldStop = () => Boolean(rateLimited || listCircuitBroken) || Date.now() >= deadlineMs;
      const canRun = scope => {
        const p=states.get(scope);
        return !p.point.done && !p.blocked && p.pg <= p.lastPage;
      };
      const runBatch = async scope => {
        if (shouldStop() || !canRun(scope)) return;
        const state = states.get(scope);
        const {point} = state;
        let pagesThisBatch = 0;
        const batchLimit = sort ? 2 : Infinity;
        while (state.pg <= state.lastPage && pagesThisBatch < batchLimit) {
          if (shouldStop()) break;
          if (!(await listCtrl.waitSlot(deadlineMs, sort === 1 && listConcurrency === 1))) {
            if (listCtrl.state.brokenReason) listCircuitBroken = listCtrl.state.brokenReason;
            // A wait that reaches the deadline must not spin through empty rounds.
            state.blocked = true;
            break;
          }
          try {
            const q = new URLSearchParams({
              page_count: 18,
              page_index: state.pg,
              gender: scope.gender,
              category_id: scope.cid,
              creation_status: 1,
              word_count: 0,
              book_type: -1,
              sort,
            });
            const timeLeft = deadlineMs - Date.now();
            if (timeLeft <= 0) break;
            const { data, headers } = await fetchJson('https://fanqienovel.com/api/author/library/book_list/v0/?' + q, {
              timeoutMs: Math.min(15000, timeLeft), retries: 0,
            });
            if (cnDay() !== today) { listCircuitBroken='day-rollover'; break; }
            if (data.code !== 0 || !Array.isArray(data.data?.book_list)) throw new Error('code='+data.code);
            const { book_list: rows, has_more: hasMore } = data.data;
            if (![true, false, 0, 1].includes(hasMore) || rows.some(row => !row?.book_id)) {
              throw new Error('Invalid library page');
            }
            if (!rows.length) {
              if (hasMore) throw new Error('Empty library page with more results');
              listCtrl.onSuccess();
              Object.assign(point, {done:true, lastOkDay:today});
              break;
            }
            const sig = rows.map((r) => r.book_id).join(',');
            if (sig === state.lastSig) throw new Error('Repeated library page');
            const font = headers.get('x-tt-zhal') || '';
            const { shouldBreakStreak } = onRows(rows, font, scope);
            listCtrl.onSuccess();
            state.lastSig = sig;
            state.pageRetries = 0;
            point.nextPage=++state.pg;
            point.lastOkDay=today;
            pagesThisBatch++;
            if (shouldBreakStreak) {
              state.stopStreak++;
              if (state.stopStreak >= 2) { point.done=true; break; }
            } else {
              state.stopStreak = 0;
            }
            if (!hasMore) { point.done=true; break; }
          } catch (e) {
            errors++;
            const res = await listCtrl.onError(e, deadlineMs);
            if (res.broken) {
              if (e.rateLimited) { rateLimited = e.message; recordPause(key,null,e); }
              listCircuitBroken = listCtrl.state.brokenReason || e.message || '列表熔断';
              if (!e.rateLimited && listCircuitBroken==='空响应熔断') recordPause(key,'empty-response');
              break;
            }
            // Empty responses already have their own cooldown policy. Give
            // other transient failures one bounded retry, never retry a 429.
            if (state.pageRetries < (res.retry ? 2 : 1) && Date.now() + 2000 < deadlineMs) {
              state.pageRetries++;
              if (!res.retry) await sleep(1000);
              continue;
            }
            state.blocked = true;
            break; // Keep failed page for the next slot, not another round.
          }
        }
        if (state.pg > state.lastPage && !point.done) capped++;
      };
      if (sort) {
        let pending = ordered.filter(canRun);
        while (pending.length && !shouldStop()) {
          await runPool(pending,listConcurrency,runBatch,{shouldStop});
          pending = pending.filter(canRun);
        }
      } else {
        await runPool(ordered,listConcurrency,runBatch,{shouldStop});
      }
      const why = rateLimited ? 'rate-limited' : listCircuitBroken ? 'pause' : !scopes.length ? 'empty-taxonomy' :
        Date.now() >= deadlineMs ? 'time-budget' : capped ? 'page-budget' : errors ? 'page-error' : 'unfinished-slices';
      const completedScopes = scopes.filter(scope => cursor[slice(scope)]?.done).length;
      const visitedScopes = scopes.filter(scope => {
        const point=cursor[slice(scope)];
        return point?.done || point?.lastOkDay===today;
      }).length;
      mark(key,scopes.length>0 && completedScopes===scopes.length,
        why,{cursor,startedSec,errors,okPages:priorPages+(sort?sort1Pages:sort0Pages)-initialPages,
          headScopes:scopes.filter(s=>cursor[slice(s)]?.done || cursor[slice(s)]?.nextPage>=2).length,
          visitedScopes,totalScopes:scopes.length,remaining:scopes.length-completedScopes});
      console.log('[debut-list]',key,health[key].reason,'visited='+visitedScopes+'/'+scopes.length,
        'remaining='+health[key].remaining,'errors='+errors);
    };

    const parseLibraryRows = (rows, font, scope) => {
      const items = [];
      for (const b of rows) {
        const id = String(b.book_id || '');
        if (!/^\d+$/.test(id)) continue;
        const readerLabel = decodeLibrary(b.read_count, font).trim();
        const readers = /^\d+(?:\.\d+)?(?:万|亿)?(?:人(?:在读)?)?$/.test(readerLabel)
          ? parseCount(readerLabel) : null;
        const belowWaterline = /^未满\s*1000\s*人在读$/.test(readerLabel) ||
          (Number.isSafeInteger(readers) && readers < 1000);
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
        items.push({ readers, belowWaterline, lpt, becameDebut: upRes.becameDebut });
      }
      return items;
    };

    // Channel B: Web library sort=0 & word_count=0 (<=300k words) down to 1,000 readers waterline
    const runChannelB = async (deadlineMs = discoveryDeadline) => {
      await runLibraryChannel({
        sort: 0,
        maxPage: 100,
        deadlineMs,
        onRows: (rows, font, scope) => {
          const items = parseLibraryRows(rows, font, scope);
          for (const it of items) if (it.becameDebut) channelBNew++;
          const hasGe1k = items.some(it => Number.isSafeInteger(it.readers) && it.readers >= 1000);
          const allBelow = items.length === rows.length && items.every(it => it.belowWaterline);
          if (!hasGe1k && !allBelow) throw new Error('Unknown reader counts at library waterline');
          sort0Pages++;
          return { shouldBreakStreak: allBelow };
        },
      });
      console.log(
        `[channel-B sort=0] pages=${sort0Pages} newDebuts=${channelBNew} cooldowns=${listCtrl.state.cooldownTotal} delay=${listCtrl.state.currentDelayMs}ms circuit=${listCircuitBroken || 'ok'}`
      );
    };

    // Channel C: Web library sort=1 (latest updates) & word_count=0 over last 26h
    const runChannelC = async (early = false) => {
      const fullCutoff = early ? (health.earlyC?.startedSec ?? Math.floor(startTime/1000)) - 26 * 3600 :
        (health.cutoffSec ??= Math.floor(startTime / 1000) - 26 * 3600);
      await runLibraryChannel({
        sort: 1, early,
        maxPage: 300,
        deadlineMs: discoveryDeadline,
        onRows: (rows, font, scope) => {
          sort1Pages++;
          const cutoffSec = early ? fullCutoff : recentCutoff(health.earlyC,
            [scope.gender,scope.cid,1].join('/'),fullCutoff);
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
    };
    const repairSmallTail = slot === 'fallback' && phases.includes('debutB') &&
      phases.includes('debutC') && health.debutB?.remaining > 0 && health.debutB.remaining <= 4 &&
      discoveryDeadline - Date.now() > 300000;
    // Finish missing rank pages and short primary tails before a potentially
    // long recent-update pass can consume the deadline or trip its breaker.
    await runChannelA();
    if (repairSmallTail) await runChannelB(Math.min(discoveryDeadline, Date.now() + 90000));
    if (slot === 'recovery') {
      await runChannelB(phases.includes('earlyC') ? Math.min(discoveryDeadline,Date.now()+90000) : discoveryDeadline);
      if (phases.includes('earlyC') && !rateLimited && !listCircuitBroken) await runChannelC(true);
    }
    if (slot === 'fallback' || slot === 'recent') await runChannelC();
    if (slot !== 'recovery' && (!repairSmallTail || (health.debutB.status !== 'complete' && Date.now() < discoveryDeadline))) await runChannelB();
    if (preScan && !rateLimited && !listCircuitBroken && discoveryDeadline - Date.now() > 60000) {
      await runChannelC(true);
    }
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
  let unavailable = 0;
  let coversUpdated = 0;
  let coversOk = 0;
  let coversErrs = 0;
  let consecutiveErrs = 0;
  let cooldownUntil = 0;
  let obsRateLimited = '';
  const obsStart = Date.now();
  const obsMaxMs = Math.min(observeMinutes * 60000, Math.max(0, maxMs - (obsStart - startTime) - (coversOnly ? 0 : 4 * 60000)));

  // A list empty-body circuit concerns the list endpoint; a provider embargo stops all.
  if (!skipObserve && !rateLimited && obsMaxMs > 0 && observeQueue.length > 0) {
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
        if (obsRateLimited) return;
        const timeLeft = obsStart + obsMaxMs - Date.now();
        if (timeLeft <= 0) return;
        try {
          const { data } = await fetchJson(`https://fanqienovel.com/api/book/info?bookId=${id}`, {
            timeoutMs: Math.min(12000, timeLeft),
            retries: 0,
          });
          if (!coversOnly && cnDay() !== today) { obsRateLimited='day-rollover'; return; }
          const d = data?.data;
          // A confirmed per-book miss says nothing about transport health.
          // Keep it missing (and eligible on the next run), never write zero.
          if (!coversOnly && bookUnavailable(data)) {
            unavailable++;
            if (coverOnlyIds.has(id)) coversErrs++;
            else obsErrs++;
            return;
          }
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
          const rc = detailReaderCount(d, id);
          if (rc === null) throw new Error('missing readCount');
          consecutiveErrs = 0;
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
            recordPause('detail',e.rateLimited?null:'transport-streak',e);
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

  const observationExpired = Date.now() - obsStart >= obsMaxMs && obsOk + obsErrs + coversOk + coversErrs < observeQueue.length;
  if (cnDay(Date.now()) !== today) throw Error("Debut observation crossed the business day");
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
  if (!skipObserve && slot!=='recovery' && dateLimit > 0 && !obsRateLimited && !rateLimited) {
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
        if (rateLimited || Date.now() > dateDeadline) return;
        await sleep(220);
        if (rateLimited) return;
        const timeLeft = dateDeadline - Date.now();
        if (timeLeft <= 0) return;
        try {
          const { data } = await fetchJson(
            `https://fanqienovel.com/api/reader/directory/detail?bookId=${id}`,
            { timeoutMs: Math.min(12000, timeLeft), retries: 0 }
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
        } catch(e) {
          if (e.rateLimited) { rateLimited=e.message; recordPause('dates',null,e); }
        }
      },
      { shouldStop: () => Boolean(rateLimited) || Date.now() > dateDeadline }
    );
    console.log(`[debut-dates] fetched=${dateOk}/${dateQueue.length}`);
  }

  if (cnDay() !== today) throw Error('Crossed business day before saving debut pool');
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

  if (cnDay(Date.now()) !== today) throw Error('Debut update crossed the business day');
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
    plannedSlot: process.env.TX_PLAN_SLOT || slot,
    obsErrs, unavailable,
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

  const missingDetails = active14dNow - active14dObservedNow;
  const expired = missingDetails > 0 && observationExpired;
  mark('debutD',!skipObserve && !rateLimited && !obsRateLimited && !expired && summary.observedRatio>=0.75,
    obsRateLimited || rateLimited ? 'pause' : expired ? 'time-budget' : 'observations-incomplete',
    {obsOk,obsErrs,unavailable,remaining:missingDetails});
  pool.stats.lastRun=summary;
  const pending=selectDebutPhases(pool,today,'fallback');
  if (automatic) {
    const incomplete = phases.some(phase => health[phase]?.status !== 'complete');
    finishSlot(ledger,today,slotKey,incomplete ? 'partial' : 'complete');
  }
  if (pending.length) {
    if (summary.stopped === 'complete') summary.stopped = 'unfinished-phases';
    console.warn('::warning::首秀尚待完成 '+pending.join(','));
  }
  writeGzJson(poolPath, pool);
  console.log(`[debut-radar done] ${JSON.stringify(summary)}`);
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
