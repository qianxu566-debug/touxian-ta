import { randomInt, randomUUID } from 'node:crypto';
import {
  byId, byUsername, equalHex, isNewPassword, isPassword, isSafetyCode, json, now, passwordMatches,
  rateAllowed, readSession, replacePassword, usernameKey, verifier,
} from './auth.ts';
import type { Account, Fields } from './auth.ts';
import type { Env } from './types.ts';

type Purpose = 'bind' | 'reset';
type Challenge = { id: string; email: string; verifier: string; expires_at: number; attempts: number };
const accepted = () => new Response(null, { status: 202 });
const invalid = () => json({ error: 'invalid_input' }, 400);
const denied = () => json({ error: 'invalid_credentials' }, 401);
const busy = () => json({ error: 'try_later' }, 429);
const done = () => new Response(null, { status: 204 });

function cleanEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const address = value.trim().toLowerCase();
  return address.length <= 254 && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(address)
    ? address : null;
}

export async function sendRecoveryMail(
  input: { to: string; code: string; purpose: Purpose; idempotencyKey: string },
  env: Env,
): Promise<void> {
  const subject = input.purpose === 'bind' ? '偷闲獭绑定邮箱验证码' : '偷闲獭密码找回验证码';
  await sendSiteMail({
    to: [input.to], subject, text: `你的偷闲獭验证码为 ${input.code}，10 分钟内有效。`,
  }, env, input.idempotencyKey);
}

export async function sendSiteMail(
  message: { to: string[]; subject: string; text: string; attachments?: { filename: string; content: string }[] },
  env: Env,
  idempotencyKey: string,
): Promise<void> {
  const options = {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': idempotencyKey,
    },
    body: JSON.stringify({ from: env.MAIL_FROM, ...message }),
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    const signal = AbortSignal.timeout(5000);
    const response = await (env.MAIL_FETCH ?? fetch)('https://api.resend.com/emails', { ...options, signal }).catch(() => null);
    if (response?.ok) {
      await response.body?.cancel().catch(() => {});
      return;
    }
    const status = response?.status;
    await response?.body?.cancel().catch(() => {});
    if (attempt || (status && status !== 408 && status < 500)) break;
    await new Promise(resolve => setTimeout(resolve, 350));
  }
  throw Error('mail_provider_unavailable');
}

async function startChallenge(env: Env, account: Account, email: string, purpose: Purpose, sessionDigest: string | null): Promise<Response> {
  if (!env.RESEND_API_KEY || !env.MAIL_FROM) return json({ error: 'email_unavailable' }, 503);
  const id = randomUUID();
  const timestamp = now();
  const cutoff = timestamp - 86400;
  const accountKey = verifier(env.AUTH_SECRET, 'mail-account', usernameKey(account.username) ?? account.username);
  const addressKey = verifier(env.AUTH_SECRET, 'mail-address', email);
  const reserved = await env.DB.prepare(`
    INSERT INTO email_reservations(id, account_key, address_key, sent_at)
    SELECT ?, ?, ?, ? WHERE
      (SELECT COUNT(*) FROM email_reservations WHERE sent_at > ?) < 80
      AND (SELECT COUNT(*) FROM email_reservations WHERE account_key = ? AND sent_at > ?) < 3
      AND (SELECT COUNT(*) FROM email_reservations WHERE address_key = ? AND sent_at > ?) < 3
      AND NOT EXISTS (SELECT 1 FROM email_reservations WHERE account_key = ? AND sent_at > ?)
      AND NOT EXISTS (SELECT 1 FROM email_reservations WHERE address_key = ? AND sent_at > ?)
  `).bind(id, accountKey, addressKey, timestamp, cutoff, accountKey, cutoff, addressKey, cutoff, accountKey, timestamp - 60, addressKey, timestamp - 60).run();
  if (reserved.meta.changes !== 1) {
    if (purpose === 'bind') {
      const recent = await env.DB.prepare(`SELECT id FROM email_challenges WHERE account_id = ? AND purpose = 'bind'
        AND email = ? AND session_digest = ? AND sent = 1 AND attempts < 5 AND expires_at > ?`)
        .bind(account.id, email, sessionDigest, timestamp + 540).first<{ id: string }>();
      if (recent) return json({ challengeId: recent.id });
    }
    return busy();
  }
  await env.DB.prepare('DELETE FROM email_reservations WHERE sent_at <= ?').bind(cutoff).run();
  const code = String(randomInt(1000000)).padStart(6, '0');
  try {
    await sendRecoveryMail({ to: email, code, purpose, idempotencyKey: id }, env);
  } catch {
    // Release the failed reservation without replacing an earlier delivered code.
    await env.DB.prepare('DELETE FROM email_reservations WHERE id = ?').bind(id).run();
    return json({ error: 'email_unavailable' }, 503);
  }
  await env.DB.prepare(`
    INSERT INTO email_challenges(id, account_id, purpose, email, verifier, session_digest, expires_at, sent)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1)
    ON CONFLICT(account_id, purpose) DO UPDATE SET id = excluded.id, email = excluded.email,
      verifier = excluded.verifier, session_digest = excluded.session_digest,
      expires_at = excluded.expires_at, attempts = 0, sent = 1
  `).bind(id, account.id, purpose, email, verifier(env.AUTH_SECRET, 'email', id, code), sessionDigest, now() + 600).run();
  return json({ challengeId: id });
}

async function attempt(env: Env, accountId: string, purpose: Purpose, id?: string): Promise<Challenge | null> {
  return env.DB.prepare(`
    UPDATE email_challenges SET attempts = attempts + 1 WHERE account_id = ? AND purpose = ?
    AND (? IS NULL OR id = ?) AND expires_at > ? AND sent = 1 AND attempts < 5
    RETURNING id, email, verifier, expires_at, attempts
  `).bind(accountId, purpose, id ?? null, id ?? null, now()).first<Challenge>();
}

export async function emailRoute(request: Request, env: Env, path: string, input: Fields): Promise<Response> {
  const route = `${request.method} ${path}`;
  if (route === 'POST /account/reset/email/start' || route === 'POST /account/reset/email/finish') {
    const key = usernameKey(input.username);
    if (!key) return invalid();
    const account = await byUsername(env, key);
    if (route.endsWith('/start')) {
      if (await rateAllowed(request, env, 'email-start', key, 10) && account?.recovery_email) {
        await startChallenge(env, account, account.recovery_email, 'reset', null);
      }
      return accepted();
    }
    if (!isSafetyCode(input.code)) return invalid();
    if (!isNewPassword(input.newPassword)) return json({ error: 'password_format' }, 400);
    if (input.newPassword !== input.confirmPassword) return json({ error: 'password_mismatch' }, 400);
    if (!await rateAllowed(request, env, 'email-reset', key, 5)) return busy();
    if (!account) return denied();
    const challenge = await attempt(env, account.id, 'reset');
    if (!challenge) return denied();
    const proof = verifier(env.AUTH_SECRET, 'email', challenge.id, input.code);
    if (!equalHex(challenge.verifier, proof)) return denied();
    return await replacePassword(account.id, input.newPassword, { kind: 'email', challengeId: challenge.id, verifier: proof }, env)
      ? done() : denied();
  }

  const session = await readSession(request, env);
  if (!session) return denied();
  const account = await byId(env, session.accountId);
  if (!account) return denied();
  if (route === 'POST /account/email/start' || route === 'DELETE /account/email') {
    if (!isPassword(input.password)) return invalid();
    if (!await rateAllowed(request, env, 'email-change', account.id, 8)) return busy();
    if (!await passwordMatches(input.password, account.password_hash)) return denied();
    if (route === 'POST /account/email/start') {
      const email = cleanEmail(input.email);
      return email ? startChallenge(env, account, email, 'bind', session.tokenDigest) : invalid();
    }
    const guard = 'EXISTS (SELECT 1 FROM sessions WHERE token_digest = ? AND expires_at > ?)';
    const [update] = await env.DB.batch([
      env.DB.prepare(`UPDATE accounts SET recovery_email = NULL WHERE id = ? AND ${guard}`).bind(account.id, session.tokenDigest, now()),
      env.DB.prepare(`DELETE FROM email_challenges WHERE account_id = ? AND ${guard}`).bind(account.id, session.tokenDigest, now()),
    ]);
    return update.meta.changes === 1 ? done() : denied();
  }
  if (route === 'POST /account/email/verify') {
    if (typeof input.challengeId !== 'string' || input.challengeId.length !== 36 || !isSafetyCode(input.code)) return invalid();
    const challenge = await attempt(env, account.id, 'bind', input.challengeId);
    if (!challenge) return denied();
    const proof = verifier(env.AUTH_SECRET, 'email', challenge.id, input.code);
    if (!equalHex(challenge.verifier, proof)) return denied();
    const timestamp = now();
    const guard = `EXISTS (SELECT 1 FROM email_challenges WHERE id = ? AND account_id = accounts.id AND purpose = 'bind'
      AND verifier = ? AND sent = 1 AND expires_at > ? AND session_digest = ?)
      AND EXISTS (SELECT 1 FROM sessions WHERE token_digest = ? AND expires_at > ?)`;
    const [update] = await env.DB.batch([
      env.DB.prepare(`UPDATE accounts SET recovery_email = ? WHERE id = ? AND ${guard}`)
        .bind(challenge.email, account.id, challenge.id, proof, timestamp, session.tokenDigest, session.tokenDigest, timestamp),
      env.DB.prepare(`DELETE FROM email_challenges WHERE account_id = ? AND EXISTS (
        SELECT 1 FROM accounts WHERE id = ? AND recovery_email = ? AND ${guard})`)
        .bind(account.id, account.id, challenge.email, challenge.id, proof, timestamp, session.tokenDigest, session.tokenDigest, timestamp),
    ]);
    return update.meta.changes === 1 ? done() : denied();
  }
  return json({ error: 'not_found' }, 404);
}
