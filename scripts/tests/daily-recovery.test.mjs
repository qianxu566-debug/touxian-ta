import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterDiscovery, dailyEvidence, evaluateReplay, recoveryAction, runDailyDiscovery } from '../daily-recovery.mjs';

const day = '2026-12-16';
const now = Date.parse(day + 'T05:23:00+08:00');
const zip = data => gzipSync(JSON.stringify(data));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'daily-recovery-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const catalog = path.join(root, 'catalog.gz');
  const hist = path.join(root, 'history', day + '.json.gz');
  const rows = path.join(root, 'data', 'days', day + '.json.gz');
  fs.mkdirSync(path.dirname(hist));
  fs.mkdirSync(path.dirname(rows), { recursive: true });
  const catalogData = zip({ books: [{ id: '123', intro: 'Full intro' }] });
  const historyData = zip({ date: day, scopes: [] });
  fs.writeFileSync(catalog, catalogData);
  fs.writeFileSync(hist, historyData);
  fs.writeFileSync(rows, zip({ date: day, rows: { '123': [now / 1000, 8000] } }));
  return { root, catalog, hist, rows, catalogData, historyData };
}

test('noncritical source failures can be isolated while explicit limits and invalid input stop', () => {
  const baseline = { sameDay: true, validBase: true, outcome: 'source-error' };
  assert.equal(afterDiscovery(baseline), 'restore-observe');
  assert.equal(afterDiscovery({ ...baseline, outcome: 'ok' }), 'observe');
  for (const change of [{ sameDay: false }, { validBase: false }, { outcome: 'limited' }, { outcome: 'unknown' }]) {
    assert.equal(afterDiscovery({ ...baseline, ...change }), 'stop');
  }
});

for (const hasHistory of [false, true]) {
  test('source failure restores original catalog and history existence=' + hasHistory, async t => {
    const local = fixture(t);
    if (!hasHistory) fs.unlinkSync(local.hist);
    let observed = 0;
    const decision = await runDailyDiscovery({
      root: local.root, day, clock: () => now,
      discover() {
        fs.writeFileSync(local.catalog, 'interrupted');
        fs.writeFileSync(local.hist, 'interrupted');
        return 'source-error';
      },
      observe() {
        observed++;
        assert.deepEqual(fs.readFileSync(local.catalog), local.catalogData);
        assert.equal(fs.existsSync(local.hist), hasHistory);
        if (hasHistory) assert.deepEqual(fs.readFileSync(local.hist), local.historyData);
      },
    });
    assert.equal(decision, 'restore-observe');
    assert.equal(observed, 1);
  });
}

test('a corrupt baseline, an explicit limit and a date boundary prevent observations', async t => {
  const local = fixture(t);
  let clock = now;
  const options = { root: local.root, day, clock: () => clock, observe: () => assert.fail('must not observe') };
  assert.equal(await runDailyDiscovery({ ...options, discover: () => 'limited' }), 'stop');
  assert.equal(await runDailyDiscovery({ ...options, discover() { clock += 86400000; return 'ok'; } }), 'stop');
  clock = now;
  fs.writeFileSync(local.catalog, 'bad');
  assert.equal(await runDailyDiscovery({ ...options, discover: () => assert.fail('must not discover') }), 'stop');
});

test('an unpublished day can be rebuilt only once after a matching remote snapshot', () => {
  const flags = { guardSkip: true, remoteMatches: true, liveToday: false, newer: false, retried: false };
  assert.equal(recoveryAction(flags), 'rebuild');
  assert.equal(recoveryAction({ ...flags, guardSkip: false }), 'collect');
  assert.equal(recoveryAction({ ...flags, liveToday: true }), 'none');
  for (const change of [{ newer: true }, { retried: true }, { remoteMatches: false }, { liveToday: null }]) {
    assert.equal(recoveryAction({ ...flags, ...change }), 'review');
  }
});

test('replay rejects changed remote bytes, unreadable status and newer live dates', t => {
  const local = fixture(t);
  const previous = dailyEvidence(local.root, day);
  assert.equal(previous.day, day);
  const options = { root: local.root, day, previous, live: { day: '2026-12-15' }, retried: false };
  assert.equal(evaluateReplay(options), 'rebuild');
  assert.equal(evaluateReplay({ ...options, retried: true }), 'review');
  assert.equal(evaluateReplay({ ...options, live: null }), 'review');
  assert.equal(evaluateReplay({ ...options, live: { day: '2026-11-31' } }), 'review');
  assert.equal(evaluateReplay({ ...options, live: { day: '2026-12-17' } }), 'review');
  fs.writeFileSync(local.rows, zip({ date: day, rows: { '123': [now / 1000, 8001] } }));
  assert.equal(evaluateReplay(options), 'review');
});
