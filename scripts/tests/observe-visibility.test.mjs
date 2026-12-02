import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { cnDay, readGzJson, writeGzJson } from '../lib.mjs';

test('unknown SDK visibility does not hide a book and a later detail clears same-day failure', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-visibility-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const id = '7000000000000000001';
  const catalog = path.join(dir, 'catalog.gz');
  const date = cnDay();
  const snapshot = path.join(dir, 'data', 'days', `${date}.json.gz`);
  const mock = path.join(dir, 'fetch.mjs');
  fs.writeFileSync(mock, `
globalThis.fetch = async (url) => {
  const mode = process.env.VISIBILITY_FIXTURE;
  if (url.includes('/api/book/info')) {
    return Response.json(mode === 'recovered'
      ? { code: 0, data: { bookId: '${id}', bookName: '测试作品', readCount: '9000' } }
      : { code: -1 });
  }
  if (mode === 'unknown') throw new Error('timed out');
  return Response.json({ code: 0, data: { visibility_status: 0 } });
};`);
  writeGzJson(catalog, { books: [{ id, title: '测试作品', readers: 9000 }] });
  writeGzJson(path.join(dir, 'history', `${date}.json.gz`), { scopes: [{ ok: true, rows: [{ id }] }] });
  const script = fileURLToPath(new URL('../observe.mjs', import.meta.url));
  function observe(mode) {
    execFileSync(process.execPath, ['--import', pathToFileURL(mock).href, script, catalog, '--max-minutes=1', '--delay=0'], {
      cwd: dir, env: { ...process.env, VISIBILITY_FIXTURE: mode },
    });
    return [readGzJson(catalog).books[0], readGzJson(snapshot)];
  }
  const [unknown, unknownDay] = observe('unknown');
  assert.equal(unknown.unavailDays, undefined);
  assert.deepEqual(unknownDay.unavailable, []);
  const [confirmed, confirmedDay] = observe('confirmed');
  assert.equal(confirmed.unavailDays, 1);
  assert.deepEqual(confirmedDay.unavailable, [id]);
  const [recovered, recoveredDay] = observe('recovered');
  assert.equal(recovered.unavailDays, undefined);
  assert.equal(recovered.unavailConfirmed, undefined);
  assert.equal(recovered.detailVerifiedDay, date);
  assert.deepEqual(recoveredDay.unavailable, []);
  assert.equal(recoveredDay.rows[id][1], 9000);
});
