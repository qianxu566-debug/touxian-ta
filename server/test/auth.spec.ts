import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from './setup.ts';

const registration = { username: '小獭书友', password: 'first-pass-1', safetyCode: '004821' };
const login = { username: registration.username, password: registration.password };
const sessionCookie = (response: Response) => response.headers.get('Set-Cookie')?.split(';')[0];

test('registration and session cookies require the expected site', async () => {
  const { call, sqlite } = fixture();
  assert.equal((await call('POST', '/account/register', registration, undefined, 'https://elsewhere.example')).status, 403);
  const registrationResponse = await call('POST', '/account/register', { ...registration, role: 'owner' });
  assert.equal(registrationResponse.status, 200);
  assert.equal((await registrationResponse.json()).role, 'member');
  assert.match(registrationResponse.headers.get('set-cookie') ?? '', /Secure; HttpOnly; SameSite=Strict/);
  assert.equal(registrationResponse.headers.get('access-control-allow-origin'), 'https://touxianta.top');
  assert.equal((await call('GET', '/account/me', undefined, sessionCookie(registrationResponse))).status, 200);
  const data = JSON.stringify(sqlite.prepare('SELECT * FROM accounts').all());
  assert.ok(!data.includes(registration.password) && !data.includes(registration.safetyCode));
  assert.equal((await call('POST', '/account/register', registration)).status, 409);
});

test('leading zero safety code is reusable and revokes the old devices', async () => {
  const { call, sqlite } = fixture();
  const first = sessionCookie(await call('POST', '/account/register', registration));
  const second = sessionCookie(await call('POST', '/account/login', login));
  const recovery = { username: registration.username, safetyCode: registration.safetyCode, newPassword: 'next-pass-2' };
  for (let index = 0; index < 5; index++) {
    assert.equal((await call('POST', '/account/reset/safety-code', { ...recovery, safetyCode: '111111' })).status, 401);
  }
  assert.equal((await call('POST', '/account/reset/safety-code', recovery)).status, 429);
  sqlite.exec('UPDATE rate_limits SET expires_at = 0');
  assert.equal((await call('POST', '/account/reset/safety-code', recovery)).status, 204);
  assert.equal((await call('GET', '/account/me', undefined, first)).status, 401);
  assert.equal((await call('GET', '/account/me', undefined, second)).status, 401);
  assert.equal((await call('POST', '/account/login', { ...login, password: recovery.newPassword })).status, 200);
  assert.equal((await call('POST', '/account/reset/safety-code', { ...recovery, newPassword: 'last-pass-3' })).status, 204);
});

test('logout revokes one session and deletion removes only that account', async () => {
  const { call, sqlite } = fixture();
  const first = sessionCookie(await call('POST', '/account/register', registration));
  const second = sessionCookie(await call('POST', '/account/login', login));
  const other = sessionCookie(await call('POST', '/account/register', { ...registration, username: '另一账号' }));
  assert.equal((await call('POST', '/account/logout', undefined, first)).status, 204);
  assert.equal((await call('GET', '/account/me', undefined, first)).status, 401);
  assert.equal((await call('GET', '/account/me', undefined, second)).status, 200);
  assert.equal((await call('DELETE', '/account', { password: 'wrong-pass-1' }, second)).status, 401);
  assert.equal((await call('DELETE', '/account', { password: registration.password }, second)).status, 204);
  assert.equal((await call('GET', '/account/me', undefined, second)).status, 401);
  assert.equal((await call('GET', '/account/me', undefined, other)).status, 200);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS total FROM sessions').get()?.total, 1);
});
