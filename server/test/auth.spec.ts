import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from './setup.ts';

const registration = { username: 'bookfan001', password: 'first-pass-1', confirmPassword: 'first-pass-1', safetyCode: '004821' };
const login = { username: registration.username, password: registration.password };
const sessionCookie = (response: Response) => response.headers.get('Set-Cookie')?.split(';')[0];

test('new accounts enforce format and one nickname change without altering login', async () => {
  const { call, sqlite } = fixture();
  assert.equal((await call('POST', '/account/register', { ...registration, username: 'abc' })).status, 400);
  assert.equal((await call('POST', '/account/register', { ...registration, password: 'abcdefgh' })).status, 400);
  assert.equal((await call('POST', '/account/register', { ...registration, confirmPassword: 'mismatch' })).status, 400);
  const session = sessionCookie(await call('POST', '/account/register', registration));
  const update = await call('POST', '/account/nickname', { nickname: '新书友' }, session);
  assert.equal(update.status, 200);
  assert.equal((await update.json()).nickname, '新书友');
  const retried = await call('POST', '/account/nickname', { nickname: '新书友' }, session);
  assert.equal(retried.status, 200);
  assert.equal((await retried.json()).canEditNickname, false);
  assert.equal((await call('POST', '/account/nickname', { nickname: '又一个昵称' }, session)).status, 409);
  assert.equal((await call('POST', '/account/password', { password: login.password, newPassword: 'second-pass-2', confirmPassword: 'mismatch' }, session)).status, 400);
  assert.equal((await call('POST', '/account/password', { password: login.password, newPassword: 'second-pass-2', confirmPassword: 'second-pass-2' }, session)).status, 204);
  assert.equal((await call('GET', '/account/me', undefined, session)).status, 401);
  sqlite.prepare('UPDATE accounts SET username = ?, username_key = ?').run('旧账号', '旧账号');
  assert.equal((await call('POST', '/account/login', { username: '旧账号', password: 'second-pass-2' })).status, 200);
});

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
  const recovery = { username: registration.username, safetyCode: registration.safetyCode, newPassword: 'next-pass-2', confirmPassword: 'next-pass-2' };
  for (let index = 0; index < 5; index++) {
    assert.equal((await call('POST', '/account/reset/safety-code', { ...recovery, safetyCode: '111111' })).status, 401);
  }
  assert.equal((await call('POST', '/account/reset/safety-code', recovery)).status, 429);
  sqlite.exec('UPDATE rate_limits SET expires_at = 0');
  assert.equal((await call('POST', '/account/reset/safety-code', recovery)).status, 204);
  assert.equal((await call('GET', '/account/me', undefined, first)).status, 401);
  assert.equal((await call('GET', '/account/me', undefined, second)).status, 401);
  assert.equal((await call('POST', '/account/login', { ...login, password: recovery.newPassword })).status, 200);
  assert.equal((await call('POST', '/account/reset/safety-code', { ...recovery, newPassword: 'last-pass-3', confirmPassword: 'last-pass-3' })).status, 204);
});

test('logout revokes one session and deletion removes only that account', async () => {
  const { call, sqlite } = fixture();
  const first = sessionCookie(await call('POST', '/account/register', registration));
  const second = sessionCookie(await call('POST', '/account/login', login));
  const other = sessionCookie(await call('POST', '/account/register', { ...registration, username: 'other003' }));
  assert.equal((await call('POST', '/account/logout', undefined, first)).status, 204);
  assert.equal((await call('GET', '/account/me', undefined, first)).status, 401);
  assert.equal((await call('GET', '/account/me', undefined, second)).status, 200);
  assert.equal((await call('DELETE', '/account', { password: 'wrong-pass-1' }, second)).status, 401);
  assert.equal((await call('DELETE', '/account', { password: registration.password }, second)).status, 204);
  assert.equal((await call('GET', '/account/me', undefined, second)).status, 401);
  assert.equal((await call('GET', '/account/me', undefined, other)).status, 200);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS total FROM sessions').get()?.total, 1);
});

test('device limit replaces the oldest login and enables revoking only another session on the same account', async () => {
  const { call } = fixture();
  const registered = sessionCookie(await call('POST', '/account/register', registration));
  const devices = [registered];
  for (let index = 1; index < 5; index++) {
    devices.push(sessionCookie(await call('POST', '/account/login', login)));
  }
  const replacement = await call('POST', '/account/login', login, devices[1]);
  assert.equal((await replacement.json()).signedOutDevices, 0);
  assert.equal((await call('GET', '/account/me', undefined, devices[1])).status, 401);
  assert.equal((await call('GET', '/account/me', undefined, registered)).status, 200);

  const sixth = await call('POST', '/account/login', login);
  assert.equal((await sixth.json()).signedOutDevices, 1);
  const current = sessionCookie(sixth);
  assert.equal((await call('GET', '/account/me', undefined, registered)).status, 401);
  assert.equal((await call('GET', '/account/sessions', undefined, registered)).status, 401);
  const state = await (await call('GET', '/account/sessions', undefined, current)).json();
  assert.equal(state.limit, 5);
  assert.equal(state.devices.length, 5);
  assert.equal(state.devices[0].current, 1);
  assert.match(state.devices[0].id, /^[0-9a-f]{32}$/);
  assert.equal(state.devices[0].tokenDigest, undefined);
  const target = await (await call('GET', '/account/sessions', undefined, devices[4])).json();
  const outsider = sessionCookie(await call('POST', '/account/register', { ...registration, username: 'other123' }));
  assert.equal((await call('POST', '/account/sessions/revoke', { id: target.devices[0].id }, outsider)).status, 204);
  assert.equal((await call('POST', '/account/sessions/revoke', { id: target.devices[0].id }, devices[4])).status, 204);
  assert.equal((await call('GET', '/account/me', undefined, devices[4])).status, 200);
  assert.equal((await call('POST', '/account/sessions/revoke', { id: target.devices[0].id }, current)).status, 204);
  assert.equal((await call('GET', '/account/me', undefined, devices[4])).status, 401);
  assert.equal((await call('GET', '/account/me', undefined, current)).status, 200);
  assert.equal((await (await call('GET', '/account/sessions', undefined, current)).json()).devices.length, 4);
});
