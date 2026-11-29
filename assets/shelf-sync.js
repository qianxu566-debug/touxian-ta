import { projectShelfRecords, normalizeRuleKey } from './sync-records.js';
import { mutateAccountShelf, readAccountShelf } from './account-store.js';
import { requestAccount } from './account-client.js';

const caps = { 'block:book:': 500, 'block:tag:': 300, 'block:keyword:': 300 };
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

export function planFirstImport(guest, remote) {
  const counts = Object.fromEntries(Object.keys(caps).map(prefix => [prefix, Object.values(remote)
    .filter(entry => entry.key.startsWith(prefix) && entry.value !== null).length]));
  return Object.keys(guest).sort().flatMap(key => {
    const local = guest[key];
    const server = remote[key];
    if (server && same(local, server.value)) return [];
    const prefix = Object.keys(caps).find(candidate => key.startsWith(candidate));
    const limit = Boolean(prefix && (!server || server.value === null) && counts[prefix] >= caps[prefix]);
    const selected = !server && !limit;
    if (selected && prefix) counts[prefix]++;
    return [{ key, local, server: server ?? null, selected, limit }];
  });
}

export function makeImportChanges(preview, choices) {
  return preview.filter(item => choices.has(item.key) ? choices.get(item.key) : item.selected)
    .map(item => ({
      opId: crypto.randomUUID(), key: item.key, value: item.local, baseVersion: item.server?.version ?? 0,
    }));
}

export function stageImport(record, changes) {
  const pendingKeys = new Set(record.pending.map(change => change.key));
  for (const change of changes) {
    if (pendingKeys.has(change.key)) continue;
    record.pending.push(change);
    applyShelfEntry(record.shelf, change);
  }
  record.importStatus = 'complete';
  return record;
}

export function queueShelfEdits(record, previous, next) {
  const before = projectShelfRecords(previous);
  const after = projectShelfRecords(next);
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const value = after[key] ?? null;
    if (same(before[key] ?? null, value)) continue;
    const queued = record.pending.findLastIndex(change => change.key === key && !change.inFlight);
    const change = { opId: crypto.randomUUID(), key, value, baseVersion: record.remoteEntries[key]?.version ?? 0 };
    if (queued < 0) record.pending.push(change);
    else record.pending[queued] = change;
  }
  return record;
}

function applyShelfEntry(shelf, { key, value }) {
  if (key === 'pref:defaultFattenWords') {
    shelf.prefs.defaultFattenWords = value ?? 500000;
  } else if (key.startsWith('shelf:')) {
    const id = key.slice(6);
    if (value === null) delete shelf.items[id];
    else {
      const current = shelf.items[id];
      shelf.items[id] = { id, fattenAckKey: '', snap: {}, ...current, ...value };
    }
  } else if (key.startsWith('block:book:')) {
    const id = key.slice(11);
    if (value === null) delete shelf.blocks.books[id];
    else shelf.blocks.books[id] ??= { id, title: '', author: '' };
  } else {
    const kind = key.startsWith('block:tag:') ? 'tags' : 'keywords';
    const rule = key.slice(kind === 'tags' ? 10 : 14);
    shelf.blocks[kind] = shelf.blocks[kind].filter(item => normalizeRuleKey(item) !== rule);
    if (value !== null) shelf.blocks[kind].push(value);
  }
}

export function applyRemote(record, entry) {
  if ((record.remoteEntries[entry.key]?.version ?? -1) > entry.version) return;
  record.remoteEntries[entry.key] = entry;
  if (record.shelf && !record.pending.some(change => change.key === entry.key)) applyShelfEntry(record.shelf, entry);
}

export async function pullShelf(accountId, signal) {
  let page;
  do {
    const current = await readAccountShelf(accountId);
    page = await requestAccount('/sync?after=' + current.cursor, { signal });
    signal?.throwIfAborted();
    await mutateAccountShelf(accountId, record => {
      if (!record.shelf) return record;
      for (const entry of page.entries) applyRemote(record, entry);
      record.cursor = Math.max(record.cursor, page.nextCursor);
      return record;
    });
  } while (page.hasMore);
}

export async function runShelfSync(accountId, signal) {
  while (true) {
    signal?.throwIfAborted();
    const claimed = await mutateAccountShelf(accountId, record => {
      const keys = new Set();
      for (const change of record.pending) {
        if (keys.size >= 50) break;
        if (keys.has(change.key)) continue;
        keys.add(change.key);
        change.inFlight = true;
      }
      return record;
    });
    const changes = claimed.pending.filter(change => change.inFlight).slice(0, 50)
      .map(({ inFlight, ...change }) => change);
    if (!changes.length) break;
    const response = await requestAccount('/sync', { method: 'POST', body: { changes }, signal });
    signal?.throwIfAborted();
    await mutateAccountShelf(accountId, record => {
      if (!record.shelf) return record;
      for (const result of response.results) {
        const change = record.pending.find(candidate => candidate.opId === result.opId);
        if (!change) continue;
        record.pending = record.pending.filter(candidate => result.status === 'applied'
          ? candidate.opId !== result.opId : candidate.key !== change.key);
        if (result.status === 'applied') {
          for (const next of record.pending) {
            if (next.key === change.key && !next.inFlight) next.baseVersion = result.entry.version;
          }
        } else {
          record.conflicts.push({ opId: result.opId, key: change.key, status: result.status, deleted: result.entry?.value === null });
          record.conflicts = record.conflicts.slice(-20);
          if (!result.entry) applyShelfEntry(record.shelf, { key: change.key, value: null });
        }
        const current = record.remoteEntries[change.key];
        if (result.entry) applyRemote(record, current?.version > result.entry.version ? current : result.entry);
      }
      return record;
    });
  }
  await pullShelf(accountId, signal);
  return readAccountShelf(accountId);
}
