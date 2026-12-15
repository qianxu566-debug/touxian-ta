import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { bestCoverExpiryMs, cnDay, detailReaderCount, fetchJson, MIN_READERS, readGzJson, runPool, UNAVAIL_HIDE_DAYS } from './lib.mjs';

export const STUDY_SLOTS = ['05:23', '09:23', '13:23', '17:23'];
const DAY_MS = 86400000;
const TEN_MINUTES = 600000;
const validCount = n => Number.isSafeInteger(n) && n >= 0;
const dayTime = day => Date.parse(day + 'T00:00:00+08:00');

export function selectPanel(rows, excluded = []) {
  const omit = new Set(excluded);
  const ranked = Object.keys(rows).filter(id => /^\d+$/.test(id) && !omit.has(id) &&
    validCount(rows[id]?.[1]) && rows[id][1] >= MIN_READERS)
    .sort((a, b) => rows[b][1] - rows[a][1] || a.localeCompare(b));
  const hot = ranked.slice(0, 100).sort().slice(0, 50);
  const others = ranked.slice(100);
  if (others.length <= 50) return hot.concat(others);
  return hot.concat(Array.from({length:50}, (_, i) => others[Math.floor(i * (others.length - 1) / 49)]));
}

export function comparePanel(samples) {
  const groups = new Map();
  let rankPairs = 0, rankDifferent = 0;
  for (const s of samples) {
    const key = s.day + '/' + s.id;
    const slots = groups.get(key) || new Map();
    if (!STUDY_SLOTS.includes(s.slot) || slots.has(s.slot)) continue;
    slots.set(s.slot, s);
    groups.set(key, slots);
    if (validCount(s.detail) && validCount(s.rank) && Number.isFinite(s.at) &&
        Number.isFinite(s.rankAt) && Math.abs(s.at - s.rankAt) <= TEN_MINUTES) {
      rankPairs++;
      if (s.detail !== s.rank) rankDifferent++;
    }
  }
  let matched = 0, changed = 0, missing = 0;
  for (const slots of groups.values()) {
    const samplesAtSlots = STUDY_SLOTS.map(slot => slots.get(slot));
    const counts = samplesAtSlots.map(sample => sample?.detail);
    const times = samplesAtSlots.map(sample => sample?.at);
    if (!counts.every(validCount) || !times.every(Number.isFinite) || new Set(times).size !== STUDY_SLOTS.length ||
        times.some((at,i) => i > 0 && at <= times[i-1])) {
      missing++;
      continue;
    }
    matched++;
    if (new Set(counts).size > 1) changed++;
  }
  return {matched,changed,missing,rankPairs,rankDifferent};
}

export function studyBusinessReady(catalog, details, day, slot, now) {
  if (!catalog || !details?.rows || details.quality?.reviewReason === 'paused') return false;
  const health = catalog.healthV1?.[day];
  const phases = ['ranks','watermark','sdk'];
  if (slot >= '13:23') phases.push('midrange');
  if (slot >= '17:23') phases.push('rotation');
  if (!phases.every(phase => health?.[phase]?.status === 'complete')) return false;
  if (catalog.crawlProgress?.deep?.done === false || catalog.crawlProgress?.watermark?.done === false) return false;
  const start = Date.parse(day + 'T05:23:00+08:00');
  const books = new Map((catalog.books || [])
    .filter(book => book.readers >= MIN_READERS && (book.unavailDays || 0) < UNAVAIL_HIDE_DAYS)
    .map(book => [String(book.id), book]));
  let covered = 0, expiring = 0;
  for (const [id,book] of books) {
    const row = details.rows[id];
    const at = row?.[0] * 1000;
    if (at >= start && at <= now && validCount(row?.[1])) covered++;
    if (bestCoverExpiryMs(book) < now + 15 * 3600000) expiring++;
  }
  return books.size > 0 && covered / books.size >= 0.92 && expiring < 200;
}

function rankSamples(history, day) {
  const ranks = new Map();
  for (const scope of history?.scopes || []) {
    if (scope.ok === false) continue;
    const at = Date.parse(scope.observed);
    if (!Number.isFinite(at) || cnDay(at) !== day) continue;
    for (const row of scope.rows || []) {
      if (!validCount(row.readers)) continue;
      const id = String(row.id);
      if (!ranks.has(id)) ranks.set(id, []);
      ranks.get(id).push({value:row.readers, at});
    }
  }
  return ranks;
}

export async function collectSlot({
  panel, day, slot, details, history, now = Date.now, request = fetchJson,
  claimed = false, budget = 0, deadline = 0, busy = false,
}) {
  const started = now();
  const slotAt = Date.parse(day + 'T' + slot + ':00+08:00');
  if (!STUDY_SLOTS.includes(slot) || cnDay(started) !== day || started < slotAt) {
    return {samples:[], attempts:0, reason:'outside-slot'};
  }
  if (!claimed) return {samples:[], attempts:0, reason:'slot-not-claimed'};
  const rankRows = rankSamples(history, day);
  const pending = new Set(details?.provisional || []);
  const samples = panel.map((id, index) => {
    const row = details?.rows?.[id];
    const at = row?.[0] * 1000;
    const reuse = details?.sourceById?.[id] === 'detail' && !pending.has(id) &&
      validCount(row?.[1]) && at <= started && at >= slotAt;
    return {id, day, slot, group:index < 50 ? 'hot' : 'other', at:reuse ? at : null, detail:reuse ? row[1] : null, rank:null, rankAt:null};
  });
  let attempts = 0;
  const stopAt = Math.min(started + 90000, deadline - 300000, dayTime(day) + DAY_MS);
  const cap = Number.isSafeInteger(budget) ? Math.max(0, Math.min(budget, 100)) : 0;
  let reason = busy ? 'business-incomplete' : cap === 0 ? 'budget-unconfirmed' : null;
  let nextRequestAt = started;
  if (!reason) {
    await runPool(samples.filter(s => s.detail === null), 4, async sample => {
      if (reason === 'rate-limited' || attempts >= cap || now() >= stopAt) return;
      const launch = Math.max(now(), nextRequestAt);
      nextRequestAt = launch + 80;
      if (launch > now()) await sleep(launch - now());
      const timeLeft = stopAt - now();
      if (reason === 'rate-limited' || attempts >= cap || timeLeft <= 0) return;
      attempts++;
      try {
        const {data} = await request('https://fanqienovel.com/api/book/info?bookId=' + sample.id,
          {retries:0, timeoutMs:Math.min(14000, timeLeft)});
        const count = detailReaderCount(data.data, sample.id);
        const at = now();
        if (at < stopAt && data.code === 0 && count !== null) {
          sample.at = at;
          sample.detail = count;
        }
      } catch (err) {
        if (err.rateLimited) reason = 'rate-limited';
      }
    });
  }
  if (!reason && samples.some(s => s.detail === null)) {
    reason = now() >= stopAt ? 'time-budget' : attempts >= cap ? 'request-budget' : 'detail-missing';
  }
  for (const s of samples) {
    if (s.detail === null) continue;
    const candidates = (rankRows.get(s.id) || []).filter(r => Math.abs(r.at - s.at) <= TEN_MINUTES);
    candidates.sort((a,b) => Math.abs(a.at - s.at) - Math.abs(b.at - s.at) || b.at - a.at || a.value - b.value);
    if (candidates.length) {
      s.rank = candidates[0].value;
      s.rankAt = candidates[0].at;
    }
  }
  return {samples,attempts,reason,started,elapsedMs:now() - started};
}

async function main() {
  const start = process.env.STUDY_START_DAY;
  const day = process.env.TX_PLAN_DAY;
  const slot = process.env.TX_PLAN_SLOT;
  const now = Date.now();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start || '') || !Number.isFinite(dayTime(start)) ||
      cnDay(dayTime(start)) !== start || day !== cnDay(now) || !STUDY_SLOTS.includes(slot) ||
      now < dayTime(start) || now >= dayTime(start) + 7 * DAY_MS ||
      process.env.TX_STUDY_CLAIMED !== 'true') return;
  const baseDay = cnDay(dayTime(start) - DAY_MS);
  const basePath = path.join('data', 'days', baseDay + '.json.gz');
  const read = file => fs.existsSync(file) ? readGzJson(file) : undefined;
  const base = read(basePath);
  const baselineSha256 = base ? createHash('sha256').update(fs.readFileSync(basePath)).digest('hex') : null;
  const expectedHash = process.env.STUDY_BASELINE_SHA256;
  const baseMatches = baselineSha256 && baselineSha256 === expectedHash;
  const details = baseMatches ? read(path.join('data', 'days', day + '.json.gz')) : undefined;
  const budget = Number(process.env.TX_STUDY_REQUEST_BUDGET);
  const businessComplete = baseMatches && budget > 0 && process.env.TX_STUDY_BUSINESS_COMPLETE === 'true' &&
    studyBusinessReady(read('catalog.gz'), details, day, slot, now);
  const result = baseMatches ? await collectSlot({
    panel:selectPanel(base.rows || {}, base.unavailable),
    day, slot, claimed:true,
    details,
    history:read(path.join('history', day + '.json.gz')),
    budget,
    deadline:Number(process.env.TX_STUDY_DEADLINE_MS) || 0,
    busy:budget > 0 && !businessComplete,
  }) : {samples:[], attempts:0, reason:base ? 'baseline-unconfirmed' : 'baseline-missing'};
  const output = process.argv[2] || 'reader-study.json';
  fs.writeFileSync(output, JSON.stringify({day,slot,start,baseDay,baselineSha256,...result}) + '\n');
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) await main();
