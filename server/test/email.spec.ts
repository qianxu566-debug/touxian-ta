import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from './setup.ts';

const user = { username: 'bookfan002', password: 'first-pass-1', confirmPassword: 'first-pass-1', safetyCode: '004821' };

function emailFixture() {
  const messages: { to: string; code: string }[] = [];
  let failure = false;
  const server = fixture({
    RESEND_API_KEY: 'fake-test-key',
    MAIL_FROM: 'noreply@example.test',
    MAIL_FETCH: async (_url, init) => {
      if (failure) return new Response(null, { status: 503 });
      const payload = JSON.parse(String(init?.body));
      messages.push({ to: payload.to[0], code: payload.text.match(/\d{6}/)[0] });
      return Response.json({ id: 'test-mail' });
    },
  });
  return { ...server, messages, outage: () => { failure = true; } };
}

test('optional email only participates after ownership verification', async () => {
  const { call, sqlite, messages } = emailFixture();
  const register = await call('POST', '/account/register', user);
  const cookie = register.headers.get('Set-Cookie')?.split(';')[0];
  const startReset = () => call('POST', '/account/reset/email/start', { username: user.username });
  const bind = (email: string) => call('POST', '/account/email/start', { email, password: user.password }, cookie);
  const verify = (challengeId: string, code: string) => call('POST', '/account/email/verify', { challengeId, code }, cookie);
  const cooldown = () => sqlite.exec('UPDATE email_reservations SET sent_at = sent_at - 61');
  assert.equal(messages.length, 0);
  assert.equal((await startReset()).status, 202);
  assert.equal(messages.length, 0);
  const firstBind = await bind('old@example.test');
  assert.equal(firstBind.status, 200);
  assert.equal((await verify((await firstBind.json()).challengeId, messages[0].code)).status, 204);
  cooldown();
  const replacement = await bind('new@example.test');
  assert.equal(replacement.status, 200);
  const { challengeId } = await replacement.json();
  cooldown();
  assert.equal((await startReset()).status, 202);
  assert.equal(messages[2].to, 'old@example.test');
  assert.equal((await verify(challengeId, messages[1].code)).status, 204);
  assert.equal((await verify(challengeId, messages[1].code)).status, 401);
  cooldown();
  await startReset();
  assert.equal(messages.length, 3);
  sqlite.exec('DELETE FROM email_reservations');
  await startReset();
  assert.equal(messages[3].to, 'new@example.test');
  const finish = { username: user.username, code: messages[3].code, newPassword: 'changed-pass-2', confirmPassword: 'changed-pass-2' };
  assert.equal((await call('POST', '/account/reset/email/finish', finish)).status, 204);
  assert.equal((await call('POST', '/account/reset/email/finish', finish)).status, 401);
  assert.equal((await call('GET', '/account/me', undefined, cookie)).status, 401);
});

test('mail failure and expired verification leave the safety code usable', async () => {
  const { call, sqlite, messages, outage } = emailFixture();
  const register = await call('POST', '/account/register', user);
  const cookie = register.headers.get('Set-Cookie')?.split(';')[0];
  const input = { email: 'old@example.test', password: user.password };
  const bound = await call('POST', '/account/email/start', input, cookie);
  assert.equal(bound.status, 200);
  sqlite.exec('UPDATE email_challenges SET expires_at = 0');
  assert.equal((await call('POST', '/account/email/verify', { challengeId: (await bound.json()).challengeId, code: messages[0].code }, cookie)).status, 401);
  assert.equal((await call('POST', '/account/email/start', input, cookie)).status, 429);
  sqlite.exec('DELETE FROM email_reservations');
  outage();
  assert.equal((await call('POST', '/account/email/start', input, cookie)).status, 503);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS total FROM email_reservations').get()?.total, 0);
  assert.equal((await call('POST', '/account/reset/safety-code', { username: user.username, safetyCode: user.safetyCode, newPassword: 'changed-pass-2', confirmPassword: 'changed-pass-2' })).status, 204);
});

test('a transient delivery retry reuses the same email and a repeated bind reuses its challenge', async () => {
  const attempts: { key: string | null; body: string }[] = [];
  const { call } = fixture({
    RESEND_API_KEY: 'test-key',
    MAIL_FROM: 'noreply@example.test',
    MAIL_FETCH: async (_url, init) => {
      attempts.push({ key: new Headers(init?.headers).get('Idempotency-Key'), body: String(init?.body) });
      return new Response(null, { status: attempts.length === 1 ? 503 : 200 });
    },
  });
  const cookie = (await call('POST', '/account/register', user)).headers.get('Set-Cookie')?.split(';')[0];
  const input = { email: 'owner@example.test', password: user.password };
  const first = await call('POST', '/account/email/start', input, cookie);
  assert.equal(first.status, 200);
  const duplicate = await call('POST', '/account/email/start', input, cookie);
  assert.equal(duplicate.status, 200);
  assert.deepEqual(await duplicate.json(), await first.json());
  assert.equal(attempts.length, 2);
  assert.ok(attempts[0].key);
  assert.deepEqual(attempts[0], attempts[1]);
});

test('the global mail budget is reserved before making a provider call', async () => {
  const { call, sqlite, messages } = emailFixture();
  const register = await call('POST', '/account/register', user);
  const cookie = register.headers.get('Set-Cookie')?.split(';')[0];
  const add = sqlite.prepare('INSERT INTO email_reservations VALUES (?, ?, ?, ?)');
  for (let index = 0; index < 79; index++) {
    add.run(String(index), 'fixture-account-' + index, 'fixture-mail-' + index, Math.floor(Date.now() / 1000));
  }
  assert.equal((await call('POST', '/account/email/start', { email: 'first@example.test', password: user.password }, cookie)).status, 200);
  assert.equal((await call('POST', '/account/email/start', { email: 'second@example.test', password: user.password }, cookie)).status, 429);
  assert.equal(messages.length, 1);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS total FROM email_reservations').get()?.total, 80);
});
