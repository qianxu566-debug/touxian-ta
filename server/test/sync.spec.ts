import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { fixture } from './setup.ts';
import { projectShelfRecords } from '../../assets/sync-records.js';

const user = { username: 'bookfan003', password: 'first-pass-1', confirmPassword: 'first-pass-1', safetyCode: '004821' };
const book = {
  fatten: false, fattenMode: 'words', fattenTargetWords: null,
  fattenTargetDate: '', addedAt: '2026-11-30T00:00:00.000Z',
};
const op = (key: string, value: unknown, baseVersion = 0) => ({ opId: randomUUID(), key, value, baseVersion });

async function syncFixture() {
  const { call, sqlite } = fixture();
  const registration = await call('POST', '/account/register', user);
  assert.equal(registration.status, 200);
  const session = registration.headers.get('set-cookie')?.split(';')[0];
  const push = async (...changes: ReturnType<typeof op>[]) => {
    const response = await call('POST', '/sync', { changes }, session);
    assert.equal(response.status, 200);
    return (await response.json()).results;
  };
  return { call, sqlite, session, push };
}

test('offline edits cannot resurrect deleted books and retries are idempotent', async () => {
  const { push, call, session, sqlite } = await syncFixture();
  const [a, b] = await push(op('shelf:100', book), op('shelf:200', book));
  assert.deepEqual([a.status, b.status], ['applied', 'applied']);
  const deletion = op('shelf:100', null, a.entry.version);
  const [deleted] = await push(deletion);
  const [stale] = await push(op('shelf:100', { ...book, fatten: true }, a.entry.version));
  assert.equal(stale.status, 'conflict');
  assert.deepEqual(stale.entry, deleted.entry);
  assert.equal(stale.entry.value, null);
  assert.deepEqual((await push(deletion))[0], deleted);
  assert.equal((await push({ ...deletion, value: book }))[0].status, 'op_id_reused');
  assert.equal((await push(op('shelf:100', book, deleted.entry.version)))[0].status, 'applied');
  assert.equal((await call('POST', '/sync', { changes: [op('shelf:999', { ...book, history: ['private'] })] }, session)).status, 400);
  assert.equal((await call('DELETE', '/account', { password: user.password }, session)).status, 204);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS total FROM sync_changes').get()?.total, 0);
});

test('pagination and limits stay correct across batches', async () => {
  const { push, call, session } = await syncFixture();
  for (let batch = 0; batch < 6; batch++) {
    const changes = Array.from({ length: 50 }, (_, index) => {
      const tag = '题材' + (batch * 50 + index);
      return op('block:tag:' + tag, tag);
    });
    assert.ok((await push(...changes)).every((result: { status: string }) => result.status === 'applied'));
  }
  assert.equal((await push(op('block:tag:超限', '超限')))[0].status, 'limit');
  const first = await (await call('GET', '/sync?after=0', undefined, session)).json();
  assert.equal(first.entries.length, 100);
  assert.equal(first.hasMore, true);
  const victim = first.entries[0];
  const [deleted, inserted] = await push(op(victim.key, null, victim.version), op('block:tag:补入', '补入'));
  assert.equal(deleted.status, 'applied');
  assert.equal(inserted.status, 'applied');
  let latest = new Map(first.entries.map((item: { key: string; value: unknown }) => [item.key, item.value]));
  let page = first;
  while (page.hasMore) {
    page = await (await call('GET', '/sync?after=' + page.nextCursor, undefined, session)).json();
    for (const item of page.entries) latest.set(item.key, item.value);
  }
  assert.equal(latest.get(victim.key), null);
  assert.equal(latest.get('block:tag:补入'), '补入');
  assert.equal(Array.from(latest.values()).filter(value => value !== null).length, 300);
});

test('the wire projection omits local-only data', () => {
  const shelf = { items: { '10': { ...book, snap: { title: 'Test' }, fattenAckKey: 'local' } }, histories: { guest: ['private'] } };
  assert.deepEqual(projectShelfRecords(shelf), { 'shelf:10': book });
});
