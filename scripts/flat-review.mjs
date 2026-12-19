import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {cnDay, detailReaderCount, fetchJson, readGzJson, writeGzJson} from './lib.mjs';
import {dailyQuality} from './reader-quality.mjs';

const DAY = 86400000;
const startOfRun = day => Date.parse(day + 'T05:23:00+08:00');

function usable(snapshot, id, now) {
  const row = snapshot.rows[id];
  const source = snapshot.sourceById?.[id];
  return Array.isArray(row) && Number.isSafeInteger(row[0]) &&
    row[0] * 1000 >= startOfRun(snapshot.date) && row[0] * 1000 < now &&
    cnDay(row[0] * 1000) === snapshot.date &&
    Number.isSafeInteger(row[1]) && row[1] >= 0 &&
    (source === 'detail' || (source === 'rank' && snapshot.date >= '2026-12-16' &&
      snapshot.quality?.phase === 'complete' && snapshot.quality.suspect === false));
}

const rounds = [
  {name:'morning', slot:'10:23', field:'flatReview'},
  {name:'evening', slot:'17:23', field:'eveningReview'},
  {name:'fallback', slot:'21:23', field:'fallbackReview'},
];

export async function reviewFlats({
  root = '.', now = Date.now, request = fetchJson, wait = sleep,
  round = 'morning', expectedDay,
} = {}) {
  const index = rounds.findIndex(item => item.name === round);
  if (index < 0) throw new Error('Unknown review round');
  const {slot, field} = rounds[index];
  const start = now();
  const day = cnDay(start);
  const yesterday = cnDay(start - DAY);
  const file = date => path.join(root, 'data', 'days', date + '.json.gz');
  if ((expectedDay !== undefined && day !== expectedDay) ||
      start < Date.parse(day + 'T' + slot + ':00+08:00') ||
      !fs.existsSync(file(day)) || !fs.existsSync(file(yesterday))) return;
  const current = readGzJson(file(day));
  const previous = readGzJson(file(yesterday));
  if (current.date !== day || previous.date !== yesterday || !current.rows || !previous.rows ||
      rounds.slice(index).some(item => current[item.field]) || current.quality?.phase !== 'complete' ||
      current.quality.suspect !== false || current.provisional?.length) return;
  const evening = current.eveningReview;
  if (round === 'fallback' && evening?.remaining === 0) return;
  const pending = new Set(previous.provisional || []);
  // Originals are recorded only on successful verification. Morning ties get
  // another observation in the evening, but the fallback only repairs gaps.
  const verifiedMorning = id => Number(Boolean(current.flatReview?.originals?.[id]));
  const ids = Object.keys(current.rows).filter(id =>
    /^\d+$/.test(id) && !pending.has(id) && usable(current, id, start) &&
    !(round === 'fallback' && evening?.originals?.[id]) &&
    usable(previous, id, start) && previous.rows[id][1] === current.rows[id][1]
  ).sort((a,b) => verifiedMorning(a) - verifiedMorning(b) ||
    current.rows[b][1] - current.rows[a][1] || a.localeCompare(b));

  const deadline = Math.min(start + 480000, Date.parse(day + 'T00:00:00+08:00') + DAY);
  const originals = {};
  let checked = 0, changed = 0, failed = 0, streak = 0, stop = '';
  async function check(id, timeoutMs) {
    try {
      const {data} = await request('https://fanqienovel.com/api/book/info?bookId=' + id, {timeoutMs, retries:0});
      const count = data?.code === 0 ? detailReaderCount(data.data, id) : null;
      const received = now();
      if (count === null || received >= deadline || cnDay(received) !== day) throw new Error('invalid observation');
      const old = current.rows[id];
      originals[id] = {row:old, source:current.sourceById[id]};
      // Only remeasure readership. Leave the daily word-count series intact.
      current.rows[id] = [Math.floor(received / 1000), count, ...old.slice(2)];
      current.sourceById[id] = 'detail';
      checked++;
      if (count !== old[1]) changed++;
      streak = 0;
    } catch (error) {
      failed++;
      if (error.rateLimited || ++streak >= 12) stop = 'paused';
    }
  }

  const active = new Set();
  let next = 0;
  for (const id of ids.slice(0,3000)) {
    if (stop) break;
    if (active.size >= 8) await Promise.race(active);
    if (next > now()) await wait(next - now());
    if (stop) break;
    const at = now();
    if (deadline - at < 1000 || cnDay(at) !== day) { stop = 'time-budget'; break; }
    next = at + 125;
    const job = check(id, Math.min(10000, deadline - at)).finally(() => active.delete(job));
    active.add(job);
  }
  await Promise.all(active);
  if (cnDay(now()) !== day) return;
  const summary = dailyQuality(current, previous, current.quality.topIds);
  current.quality = {...current.quality, ...summary.raw, ...summary};
  if (summary.suspect) {
    current.quality.phase = 'suspect';
    current.provisional = ids.filter(id => !originals[id]);
  }
  const result = {
    day, eligible:ids.length, checked, changed, failed, remaining:ids.length - checked,
    reason:stop || (ids.length > 3000 ? 'limit' : failed ? 'unverified' : 'complete'),
    finishedAt:new Date(now()).toISOString(),
  };
  current[field] = {...result, originals};
  if (cnDay(now()) !== day) return;
  writeGzJson(file(day), current);
  return result;
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const flags = args.filter(arg => ['--evening','--fallback'].includes(arg));
  const days = args.filter(arg => arg.startsWith('--day='));
  if (flags.length > 1 || days.length > 1 || flags.length + days.length !== args.length) {
    throw new Error('Expected [--evening | --fallback] [--day=YYYY-MM-DD]');
  }
  const round = flags[0]?.slice(2) ?? 'morning';
  const result = await reviewFlats({round, expectedDay: days[0]?.slice(6)});
  console.log('[flat-review]', JSON.stringify({round, ...(result ?? {skipped:true})}));
}
