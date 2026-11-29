import { validateSyncChange } from '../../assets/sync-records.js';
import { json, now, readSession } from './auth.ts';
import type { Fields, Session } from './auth.ts';
import type { Env } from './types.ts';

const pageSize = 100;
const caps = { block_book: 500, block_tag: 300, block_keyword: 300 };
type Row = { seq: number; record_key: string; value_json: string | null; base_version: number; op_id: string };
type Change = NonNullable<ReturnType<typeof validateSyncChange>>;
const sessionExists = 'EXISTS (SELECT 1 FROM sessions WHERE token_digest = ? AND account_id = ? AND expires_at > ?)';

function entry(row: Row | null) {
  return row && { key: row.record_key, version: row.seq, value: row.value_json === null ? null : JSON.parse(row.value_json) };
}

export async function readSyncPage(session: Session, after: number, env: Env) {
  const { results } = await env.DB.prepare(`
    SELECT c.seq, c.record_key, c.value_json FROM sync_changes c
    WHERE c.account_id = ? AND c.seq > ?
      AND NOT EXISTS (SELECT 1 FROM sync_changes newer
        WHERE newer.account_id = c.account_id AND newer.record_key = c.record_key AND newer.seq > c.seq)
    ORDER BY c.seq LIMIT ?
  `).bind(session.accountId, after, pageSize + 1).all<Row>();
  const page = results.slice(0, pageSize);
  return { entries: page.map(entry), nextCursor: page.at(-1)?.seq ?? after, hasMore: results.length > pageSize };
}

export async function applySyncChanges(session: Session, changes: Change[], env: Env) {
  const { accountId, tokenDigest } = session;
  await env.DB.batch(changes.map(change => {
    const encoded = change.value === null ? null : JSON.stringify(change.value);
    const cap = caps[change.kind as keyof typeof caps] ?? 0;
    return env.DB.prepare(`
      INSERT INTO sync_changes(account_id, record_key, kind, op_id, base_version, value_json)
      SELECT ?, ?, ?, ?, ?, ?
      WHERE ${sessionExists}
        AND NOT EXISTS (SELECT 1 FROM sync_changes WHERE account_id = ? AND op_id = ?)
        AND ? = COALESCE((SELECT seq FROM sync_changes WHERE account_id = ? AND record_key = ? ORDER BY seq DESC LIMIT 1), 0)
        AND (? = 0 OR ? IS NULL OR
          (SELECT value_json FROM sync_changes WHERE account_id = ? AND record_key = ? ORDER BY seq DESC LIMIT 1) IS NOT NULL OR
          (SELECT COUNT(*) FROM sync_changes current WHERE current.account_id = ? AND current.kind = ?
            AND current.value_json IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sync_changes newer
              WHERE newer.account_id = current.account_id AND newer.record_key = current.record_key AND newer.seq > current.seq)) < ?)
    `).bind(accountId, change.key, change.kind, change.opId, change.baseVersion, encoded,
      tokenDigest, accountId, now(), accountId, change.opId, change.baseVersion, accountId, change.key,
      cap, encoded, accountId, change.key, accountId, change.kind, cap);
  }));
  const keys = JSON.stringify(changes.map(change => change.key));
  const ids = JSON.stringify(changes.map(change => change.opId));
  const { results } = await env.DB.prepare(`
    SELECT c.seq, c.record_key, c.op_id, c.base_version, c.value_json FROM sync_changes c WHERE c.account_id = ?
    AND (c.op_id IN (SELECT value FROM json_each(?))
      OR (c.record_key IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM sync_changes newer
          WHERE newer.account_id = c.account_id AND newer.record_key = c.record_key AND newer.seq > c.seq)))
    ORDER BY c.seq
  `).bind(accountId, ids, keys).all<Row>();
  const byOp = new Map(results.map(row => [row.op_id, row]));
  const latest = new Map(results.map(row => [row.record_key, row]));
  return changes.map(change => {
    const prior = byOp.get(change.opId);
    if (prior) {
      const encoded = change.value === null ? null : JSON.stringify(change.value);
      if (prior.record_key !== change.key || prior.base_version !== change.baseVersion || prior.value_json !== encoded) {
        return { opId: change.opId, status: 'op_id_reused', entry: null };
      }
      return { opId: change.opId, status: 'applied', entry: entry(prior) };
    }
    const current = latest.get(change.key) ?? null;
    return {
      opId: change.opId,
      status: (current?.seq ?? 0) === change.baseVersion ? 'limit' : 'conflict',
      entry: entry(current),
    };
  });
}

export async function syncRoute(request: Request, env: Env, input: Fields): Promise<Response> {
  const session = await readSession(request, env);
  if (!session) return json({ error: 'invalid_credentials' }, 401);
  if (request.method === 'GET') {
    const raw = new URL(request.url).searchParams.get('after') ?? '0';
    const cursor = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(cursor)) return json({ error: 'invalid_input' }, 400);
    return json(await readSyncPage(session, cursor, env));
  }
  if (request.method !== 'POST') return json({ error: 'not_found' }, 404);
  if (!Array.isArray(input.changes) || input.changes.length === 0 || input.changes.length > 50) {
    return json({ error: 'invalid_input' }, 400);
  }
  const changes = input.changes.map(validateSyncChange);
  if (changes.some(change => !change) || new Set(changes.map(change => change?.opId)).size !== changes.length) {
    return json({ error: 'invalid_input' }, 400);
  }
  const results = await applySyncChanges(session, changes as Change[], env);
  if (!await readSession(request, env)) return json({ error: 'invalid_credentials' }, 401);
  return json({ results });
}
