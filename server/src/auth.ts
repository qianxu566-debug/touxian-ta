import { createHash, createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import type { Env } from './types.ts';

export type Account = {
  id: string;
  username: string;
  password_hash: string;
  safety_verifier: string;
  role: 'member' | 'owner';
  recovery_email: string | null;
  nickname?: string | null;
};
export type Session = { accountId: string; tokenDigest: string; expiresAt: number };
export type Fields = Record<string, unknown>;

const sessionCookie = '__Host-tx_session';
const sessionLifetime = 30 * 24 * 60 * 60;
const deviceLimit = 5;
const rateWindow = 15 * 60;
const scryptOptions = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };

export function now(): number {
  return Math.floor(Date.now() / 1000);
}

export function json(body: object, status = 200): Response {
  return Response.json(body, { status });
}

function cookie(value: string, age: number): string {
  return `${sessionCookie}=${value}; Path=/; Max-Age=${age}; Secure; HttpOnly; SameSite=Strict`;
}

function requestTokenDigest(request: Request): string | null {
  const token = request.headers.get('Cookie')?.match(/(?:^|;\s*)__Host-tx_session=([\w-]{43})(?:;|$)/)?.[1];
  return token ? createHash('sha256').update(token).digest('hex') : null;
}

export function verifier(secret: string, ...parts: string[]): string {
  return createHmac('sha256', secret).update(JSON.stringify(parts)).digest('hex');
}

export function equalHex(left: string, right: string): boolean {
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 32, scryptOptions, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

async function passwordHash(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `scrypt-v1:${salt.toString('hex')}:${(await derive(password, salt)).toString('hex')}`;
}

export async function passwordMatches(password: string, encoded: string | undefined): Promise<boolean> {
  const [, salt, expected] = (encoded ?? '').split(':');
  const digest = await derive(password, salt ? Buffer.from(salt, 'hex') : Buffer.alloc(16));
  return Boolean(expected && equalHex(digest.toString('hex'), expected));
}

export function usernameKey(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const key = value.trim().normalize('NFKC').toLowerCase();
  return /^[\p{Script=Han}a-z0-9_]{3,24}$/u.test(key) ? key : null;
}

export function isPassword(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 256) return false;
  const length = Array.from(value).length;
  return length >= 8 && length <= 128;
}

export function isNewPassword(value: unknown): value is string {
  if (!isPassword(value)) return false;
  return [/\p{L}/u, /[0-9]/, /[!-/:-@[-`{-~]/].filter(kind => kind.test(value)).length >= 2;
}

export function isSafetyCode(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9]{6}$/.test(value);
}

export async function byUsername(env: Env, key: string): Promise<Account | null> {
  return env.DB.prepare('SELECT * FROM accounts WHERE username_key = ?').bind(key).first<Account>();
}

export async function byId(env: Env, id: string): Promise<Account | null> {
  return env.DB.prepare('SELECT * FROM accounts WHERE id = ?').bind(id).first<Account>();
}

function profile(account: Pick<Account, 'id' | 'username' | 'role' | 'recovery_email' | 'nickname'>): object {
  const [mailbox, domain] = account.recovery_email?.split('@') ?? [];
  const emailMasked = mailbox && domain ? `${mailbox[0]}***@${domain}` : null;
  return { id: account.id, username: account.username, role: account.role, emailMasked,
    nickname: account.nickname ?? `书友 ${account.id.slice(0, 5)}`, canEditNickname: account.nickname == null };
}

export async function readSession(request: Request, env: Env): Promise<Session | null> {
  const tokenDigest = requestTokenDigest(request);
  if (!tokenDigest) return null;
  return env.DB.prepare(
    'SELECT account_id AS accountId, token_digest AS tokenDigest, expires_at AS expiresAt FROM sessions WHERE token_digest = ? AND expires_at > ?',
  ).bind(tokenDigest, now()).first<Session>();
}

async function issueSession(request: Request, env: Env, account: Pick<Account, 'id' | 'username' | 'role' | 'password_hash' | 'recovery_email' | 'nickname'>): Promise<Response> {
  const token = randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(token).digest('hex');
  const previous = requestTokenDigest(request);
  const agent = request.headers.get('User-Agent') ?? '';
  const platform = /Android/i.test(agent) ? 'Android' : /iPhone|iPad/i.test(agent) ? 'iOS' : /Windows/i.test(agent) ? 'Windows' : /Macintosh/i.test(agent) ? 'macOS' : '其他设备';
  const browser = /; wv\)/i.test(agent) ? 'App' : /Edg\//i.test(agent) ? 'Edge' : /Firefox\//i.test(agent) ? 'Firefox' : /Chrome\//i.test(agent) ? 'Chrome' : /Safari\//i.test(agent) ? 'Safari' : '浏览器';
  const time = now();
  const insert = env.DB.prepare(`INSERT INTO sessions(token_digest, account_id, expires_at, device, created_at, session_id)
    SELECT ?, id, ?, ?, ?, ? FROM accounts WHERE id = ? AND password_hash = ?`)
    .bind(digest, time + sessionLifetime, `${platform} · ${browser}`, time, randomBytes(16).toString('hex'), account.id, account.password_hash);
  const issued = 'EXISTS (SELECT 1 FROM sessions WHERE token_digest = ?)';
  const replacePrevious = env.DB.prepare(`DELETE FROM sessions WHERE token_digest = ? AND ${issued}`)
    .bind(previous, digest);
  const trim = env.DB.prepare(`DELETE FROM sessions WHERE ${issued} AND token_digest IN (
    SELECT token_digest FROM sessions WHERE account_id = ? AND expires_at > ?
    ORDER BY (token_digest = ?) DESC, created_at DESC, rowid DESC LIMIT -1 OFFSET ?
  )`).bind(digest, account.id, time, digest, deviceLimit);
  const [created, , removed] = await env.DB.batch([insert, replacePrevious, trim]);
  if (created.meta.changes !== 1) return unauthorized();
  const response = json({ ...profile(account), signedOutDevices: removed.meta.changes });
  response.headers.set('Set-Cookie', cookie(token, sessionLifetime));
  return response;
}

export async function rateAllowed(request: Request, env: Env, purpose: string, subject: string, accountLimit: number): Promise<boolean> {
  const timestamp = now();
  const source = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  const scopes: [string, number][] = [
    [verifier(env.AUTH_SECRET, purpose, 'account', subject), accountLimit],
    [verifier(env.AUTH_SECRET, purpose, 'source', source), 30],
  ];
  for (const [key, limit] of scopes) {
    const result = await env.DB.prepare(`
      INSERT INTO rate_limits VALUES (?, ?, 1)
      ON CONFLICT(key) DO UPDATE SET
        attempts = CASE WHEN rate_limits.expires_at <= ? THEN 1 ELSE rate_limits.attempts + 1 END,
        expires_at = CASE WHEN rate_limits.expires_at <= ? THEN excluded.expires_at ELSE rate_limits.expires_at END
      WHERE rate_limits.expires_at <= ? OR rate_limits.attempts < ?
      RETURNING attempts
    `).bind(key, timestamp + rateWindow, timestamp, timestamp, timestamp, limit).first();
    if (!result) return false;
  }
  return true;
}

type ResetProof = { kind: 'safety-code'; verifier: string } | { kind: 'email'; challengeId: string; verifier: string } | { kind: 'session'; session: Session; passwordHash: string };
export async function replacePassword(accountId: string, newPassword: string, proof: ResetProof, env: Env): Promise<boolean> {
  const account = await byId(env, accountId);
  if (!account || (proof.kind === 'safety-code' && !equalHex(account.safety_verifier, proof.verifier))) return false;
  const guard = proof.kind === 'session'
    ? 'EXISTS (SELECT 1 FROM sessions WHERE account_id = accounts.id AND token_digest = ? AND expires_at > ?)'
    : proof.kind === 'safety-code'
    ? 'safety_verifier = ?'
    : `EXISTS (SELECT 1 FROM email_challenges WHERE id = ? AND account_id = accounts.id
        AND purpose = 'reset' AND sent = 1 AND verifier = ? AND expires_at > ? AND attempts <= 5 AND email = recovery_email)`;
  const nextHash = await passwordHash(newPassword);
  const [update] = await env.DB.batch([
    env.DB.prepare(`UPDATE accounts SET password_hash = ? WHERE id = ? AND password_hash = ? AND ${guard}`)
      .bind(nextHash, accountId, proof.kind === 'session' ? proof.passwordHash : account.password_hash,
        ...(proof.kind === 'session' ? [proof.session.tokenDigest, now()]
          : proof.kind === 'safety-code' ? [proof.verifier] : [proof.challengeId, proof.verifier, now()])),
    env.DB.prepare('DELETE FROM sessions WHERE account_id = ? AND EXISTS (SELECT 1 FROM accounts WHERE id = ? AND password_hash = ?)')
      .bind(accountId, accountId, nextHash),
    env.DB.prepare('DELETE FROM email_challenges WHERE account_id = ? AND EXISTS (SELECT 1 FROM accounts WHERE id = ? AND password_hash = ?)')
      .bind(accountId, accountId, nextHash),
  ]);
  return update.meta.changes === 1;
}

const invalidInput = () => json({ error: 'invalid_input' }, 400);
const unauthorized = () => json({ error: 'invalid_credentials' }, 401);
const throttled = () => json({ error: 'try_later' }, 429);
const empty = () => new Response(null, { status: 204 });
const signedOut = () => new Response(null, { status: 204, headers: { 'Set-Cookie': cookie('', 0) } });

export async function accountRoute(request: Request, env: Env, path: string, input: Fields): Promise<Response> {
  const route = `${request.method} ${path}`;
  if (route === 'POST /account/register') {
    const key = usernameKey(input.username);
    if (!key || !/^(?=.*[a-z])(?=.*[0-9])[a-z0-9]{8,24}$/.test(key)) return json({ error: 'username_format' }, 400);
    if (!isNewPassword(input.password)) return json({ error: 'password_format' }, 400);
    if (input.password !== input.confirmPassword) return json({ error: 'password_mismatch' }, 400);
    if (!isSafetyCode(input.safetyCode)) return invalidInput();
    if (!await rateAllowed(request, env, 'register', key, 5)) return throttled();
    const id = randomUUID();
    const username = String(input.username).trim().normalize('NFKC');
    const hash = await passwordHash(input.password);
    const inserted = await env.DB.prepare(`
      INSERT INTO accounts(id, username, username_key, password_hash, safety_verifier) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(username_key) DO NOTHING RETURNING id
    `).bind(id, username, key, hash, verifier(env.AUTH_SECRET, 'safety', id, input.safetyCode)).first();
    if (!inserted) return json({ error: 'username_unavailable' }, 409);
    return issueSession(request, env, { id, username, role: 'member', password_hash: hash, recovery_email: null });
  }
  if (route === 'POST /account/login') {
    const key = usernameKey(input.username);
    if (!key || !isPassword(input.password)) return invalidInput();
    if (!await rateAllowed(request, env, 'login', key, 10)) return throttled();
    const account = await byUsername(env, key);
    if (!await passwordMatches(input.password, account?.password_hash) || !account) return unauthorized();
    return issueSession(request, env, account);
  }
  if (route === 'POST /account/reset/safety-code') {
    const key = usernameKey(input.username);
    if (!key || !isSafetyCode(input.safetyCode)) return invalidInput();
    if (!isNewPassword(input.newPassword)) return json({ error: 'password_format' }, 400);
    if (input.newPassword !== input.confirmPassword) return json({ error: 'password_mismatch' }, 400);
    if (!await rateAllowed(request, env, 'safety-reset', key, 5)) return throttled();
    const account = await byUsername(env, key);
    const proof = verifier(env.AUTH_SECRET, 'safety', account?.id ?? '', input.safetyCode);
    if (!account || !await replacePassword(account.id, input.newPassword, { kind: 'safety-code', verifier: proof }, env)) {
      return unauthorized();
    }
    return signedOut();
  }
  if (route === 'GET /account/sessions') {
    const token = requestTokenDigest(request);
    if (!token) return unauthorized();
    const time = now();
    const { results } = await env.DB.prepare(`
      SELECT session_id AS id, device, created_at, token_digest = ? AS current
      FROM sessions WHERE account_id = (
        SELECT account_id FROM sessions WHERE token_digest = ? AND expires_at > ?
      ) AND expires_at > ? ORDER BY current DESC, created_at DESC, rowid DESC
    `).bind(token, token, time, time).all();
    return results.length ? json({ devices: results, limit: deviceLimit }) : unauthorized();
  }
  const session = await readSession(request, env);
  if (route === 'POST /account/logout') {
    if (session) await env.DB.prepare('DELETE FROM sessions WHERE token_digest = ?').bind(session.tokenDigest).run();
    return signedOut();
  }
  if (!session) return unauthorized();
  const account = await byId(env, session.accountId);
  if (!account) return unauthorized();
  if (route === 'GET /account/me') return json(profile(account));
  if (route === 'POST /account/sessions/revoke') {
    const id = input.id;
    if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) return invalidInput();
    const time = now();
    await env.DB.prepare(`DELETE FROM sessions WHERE account_id = ? AND session_id = ?
      AND token_digest <> ? AND expires_at > ?
      AND EXISTS (SELECT 1 FROM sessions WHERE token_digest = ? AND expires_at > ?)`)
      .bind(account.id, id, session.tokenDigest, time, session.tokenDigest, time).run();
    return new Response(null, { status: 204 });
  }
  if (route === 'POST /account/nickname') {
    const nickname = typeof input.nickname === 'string' ? input.nickname.trim() : '';
    if (!/^[\p{L}\p{N}_ -]{2,24}$/u.test(nickname)) return json({ error: 'nickname_format' }, 400);
    const updated = await env.DB.prepare(`UPDATE accounts SET nickname = ? WHERE id = ? AND (nickname IS NULL OR nickname = ?)
      AND EXISTS (SELECT 1 FROM sessions WHERE token_digest = ? AND expires_at > ?) RETURNING nickname, recovery_email`)
      .bind(nickname, account.id, nickname, session.tokenDigest, now()).first<Pick<Account, 'nickname' | 'recovery_email'>>();
    return updated ? json(profile({ ...account, ...updated })) : json({ error: 'nickname_locked' }, 409);
  }
  if (route === 'POST /account/password') {
    if (!isPassword(input.password) || !isNewPassword(input.newPassword)) return json({ error: 'password_format' }, 400);
    if (input.newPassword !== input.confirmPassword) return json({ error: 'password_mismatch' }, 400);
    if (!await rateAllowed(request, env, 'account-change', account.id, 5)) return throttled();
    if (!await passwordMatches(input.password, account.password_hash)) return unauthorized();
    return await replacePassword(account.id, input.newPassword, { kind: 'session', session, passwordHash: account.password_hash }, env)
      ? signedOut() : unauthorized();
  }
  if (route === 'DELETE /account' || route === 'POST /account/safety-code') {
    if (!isPassword(input.password)) return invalidInput();
    if (route === 'POST /account/safety-code' && !isSafetyCode(input.safetyCode)) return invalidInput();
    if (!await rateAllowed(request, env, 'account-change', account.id, 5)) return throttled();
    if (!await passwordMatches(input.password, account.password_hash)) return unauthorized();
    const currentSession = 'EXISTS (SELECT 1 FROM sessions WHERE token_digest = ? AND expires_at > ?)';
    const timestamp = now();
    if (route === 'DELETE /account') {
      const deleted = await env.DB.prepare(`DELETE FROM accounts WHERE id = ? AND password_hash = ? AND ${currentSession} RETURNING id`)
        .bind(account.id, account.password_hash, session.tokenDigest, timestamp).first();
      return deleted ? signedOut() : unauthorized();
    }
    const result = await env.DB.prepare(`UPDATE accounts SET safety_verifier = ? WHERE id = ? AND password_hash = ? AND ${currentSession}`)
      .bind(verifier(env.AUTH_SECRET, 'safety', account.id, String(input.safetyCode)), account.id, account.password_hash, session.tokenDigest, timestamp).run();
    return result.meta.changes === 1 ? empty() : unauthorized();
  }
  return json({ error: 'not_found' }, 404);
}
