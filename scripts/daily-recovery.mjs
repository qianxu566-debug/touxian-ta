import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { cnDay } from './lib.mjs';

export function afterDiscovery({ sameDay, validBase, outcome }) {
  if (!sameDay || !validBase) return 'stop';
  if (outcome === 'ok') return 'observe';
  return outcome === 'source-error' ? 'restore-observe' : 'stop';
}

const readGz = bytes => JSON.parse(gunzipSync(bytes));

function validCatalog(bytes) {
  try {
    const { books } = readGz(bytes);
    return Array.isArray(books) && books.length > 0 &&
      books.every(book => /^\d+$/.test(String(book?.id))) &&
      new Set(books.map(book => String(book.id))).size === books.length &&
      books.some(book => typeof book.intro === 'string' && book.intro.trim());
  } catch {
    return false;
  }
}

function readOptional(file) {
  try {
    return fs.readFileSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function runDailyDiscovery({ root, day, discover, observe, onDecision = () => {}, clock = Date.now }) {
  if (day !== cnDay(clock())) {
    onDecision('unknown', 'stop');
    return 'stop';
  }
  const files = ['catalog.gz', 'history/' + day + '.json.gz', 'data/days/' + day + '.json.gz', 'data/hot.json']
    .map(file => path.join(root, file));
  const base = files.map(readOptional);
  const validBase = validCatalog(base[0]);
  if (!validBase) {
    onDecision('unknown', 'stop');
    return 'stop';
  }

  const outcome = await discover(root);
  let action = afterDiscovery({ sameDay: day === cnDay(clock()), validBase, outcome });
  if (action === 'observe' && !validCatalog(readOptional(files[0]))) action = 'stop';
  if (action !== 'observe') {
    for (const [index, file] of files.entries()) {
      if (base[index] === null) fs.rmSync(file, { force: true });
      else fs.writeFileSync(file, base[index]);
    }
  }
  onDecision(action === 'stop' && outcome === 'ok' ? 'unknown' : outcome, action);
  if (action !== 'stop') await observe(root);
  return action;
}

export function recoveryAction({ guardSkip, remoteMatches, liveToday, newer, retried }) {
  if (newer) return 'review';
  if (!guardSkip) return 'collect';
  if (liveToday === true) return 'none';
  if (liveToday !== false || !remoteMatches || retried) return 'review';
  return 'rebuild';
}

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

export function dailyEvidence(root, day) {
  try {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
    const rows = fs.readFileSync(path.join(root, 'data/days', day + '.json.gz'));
    const history = fs.readFileSync(path.join(root, 'history', day + '.json.gz'));
    const dayData = readGz(rows);
    const rankData = readGz(history);
    if (dayData.date !== day || rankData.date !== day ||
        !Object.keys(dayData.rows ?? {}).length || !Array.isArray(rankData.scopes)) return null;
    return { day, dayHash: hash(rows), historyHash: hash(history) };
  } catch {
    return null;
  }
}

export function evaluateReplay({ root, day, previous, live, retried }) {
  const local = dailyEvidence(root, day);
  const remoteMatches = Boolean(local && previous?.day === day &&
    previous.dayHash === local.dayHash && previous.historyHash === local.historyHash);
  const liveDay = live?.day;
  const liveTime = typeof liveDay === 'string' ? Date.parse(liveDay + 'T00:00:00Z') : NaN;
  const validLive = Number.isFinite(liveTime) && new Date(liveTime).toISOString().slice(0, 10) === liveDay;
  return recoveryAction({
    guardSkip: true, remoteMatches, retried,
    liveToday: validLive ? liveDay === day : null,
    newer: validLive && liveDay > day,
  });
}

function output(name, value) {
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, name + '=' + value + '\n');
}

function spawnScript(name, args, cwd, env = process.env) {
  const entry = fileURLToPath(new URL(name, import.meta.url));
  return spawnSync(process.execPath, [entry, ...args], { cwd, env, stdio: 'inherit' });
}

function runDiscovery(root) {
  const resultFile = path.join(root, '.daily-discovery-outcome');
  fs.rmSync(resultFile, { force: true });
  try {
    const run = spawnScript('./discover.mjs', ['catalog.gz', '--max-minutes=15'], root,
      { ...process.env, TX_DISCOVERY_RESULT_FILE: resultFile });
    const outcome = readOptional(resultFile)?.toString().trim();
    if (run.error || run.signal) return 'unknown';
    if (run.status === 0 && (outcome === 'ok' || process.env.TX_REVIEW_ONLY === 'true')) return 'ok';
    if (outcome === 'limited' || outcome === 'source-error') return outcome;
    return 'unknown';
  } finally {
    fs.rmSync(resultFile, { force: true });
  }
}

async function main() {
  const [mode, file, claimed] = process.argv.slice(2);
  const root = process.cwd();
  const day = process.env.TX_PLAN_DAY || cnDay(Date.now());
  if (mode === 'collect') {
    const action = await runDailyDiscovery({
      root, day,
      discover: runDiscovery,
      onDecision(outcome, action) {
        output('outcome', outcome);
        output('action', action);
      },
      observe(cwd) {
        const run = spawnScript('./observe.mjs', ['catalog.gz', '--concurrency=10', '--delay=60', '--max-minutes=55'], cwd);
        if (run.status !== 0) throw new Error('Daily reader observation failed');
      },
    });
    if (action === 'stop') process.exitCode = 1;
  } else if (mode === 'evidence') {
    if (day !== cnDay(Date.now())) throw new Error('Crossed business day');
    const evidence = dailyEvidence(root, day);
    if (evidence) fs.writeFileSync(file, JSON.stringify(evidence) + '\n');
  } else if (mode === 'replay') {
    let previous = null;
    let live = null;
    try {
      previous = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {}
    try {
      const url = new URL('https://touxianta.top/data/reader-status.json');
      url.searchParams.set('recovery', Date.now());
      const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(12000) });
      if (res.ok) live = await res.json();
    } catch {}
    const decision = day === cnDay(Date.now())
      ? evaluateReplay({ root, day, previous, live, retried: claimed === 'true' })
      : 'review';
    output('decision', decision);
  } else {
    throw new Error('Unknown daily recovery mode');
  }
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) await main();
