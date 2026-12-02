import { activateAccountShelf, createAccountShelf, readGuestShelf } from './shelf.js?v=38';
import { mutateAccountShelf, readAccountShelf, removeAccountShelf } from './account-store.js';
import { AccountError, accountHost, requestAccount } from './account-client.js?v=42';
import { projectShelfRecords } from './sync-records.js';
import { makeImportChanges, planFirstImport, pullShelf, runShelfSync, stageImport } from './shelf-sync.js';

const profileKey = 'touxian-account-profile-v1';
const logoutKey = 'touxian-account-offline-logout-v1';
const errorMessages = {
  invalid_input: '请检查输入内容。',
  invalid_credentials: '账号、密码或验证码有误，或登录已失效。',
  username_unavailable: '这个用户名已被使用。',
  try_later: '操作过于频繁，请稍后再试。',
  email_unavailable: '邮件暂时无法发送，稍后可重试。',
  request_timeout: '等待服务器响应超时。请先查看是否已经生效，再决定是否重试。',
  network_error: '连接中断。请检查网络，并确认操作是否已生效。',
  username_format: '登录账号需为 8–24 位英文字母和数字，且两者都要有。',
  password_format: '密码需至少 8 位，并包含字母、数字、常用英文符号中的至少两类。',
  password_mismatch: '两次输入的密码不一致。',
  nickname_format: '昵称需为 2–24 个字，支持文字、数字、空格、下划线和连字符。',
  nickname_locked: '这个账号的昵称已经修改过一次。',
};

function stored(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function store(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {}
}

export function createAccountController(onChange) {
  const view = { profile: null, message: '', error: false, action: '', pending: 0, conflicts: [], devices: null, deviceLimit: null };
  let scope;
  let syncTimer;
  let inSync = false;
  let mergeOnSync = false;
  let retryDelay = 1000;
  let messageTimer;
  let restoring;
  let screen = '';
  let screenVersion = 0;
  let deviceRequest;
  let devicesCheckedAt = 0;
  const notifiedConflicts = new Set();

  function show(message = '', error = false) {
    clearTimeout(messageTimer);
    view.message = message;
    view.error = error;
    onChange(false);
    if (message) messageTimer = setTimeout(() => {
      view.message = '';
      view.error = false;
      onChange(false, null, true);
    }, error ? 5500 : 4200);
  }

  function clearMessage() {
    clearTimeout(messageTimer);
    view.message = '';
    view.error = false;
  }

  function setScreen(next) {
    if (screen === next) return;
    screen = next;
    screenVersion++;
    view.emailChallenge = null;
    view.resetUsername = '';
    clearMessage();
  }

  function stopScope() {
    if (scope) scope.abort();
    scope = null;
    deviceRequest = null;
    devicesCheckedAt = 0;
    view.deviceLoading = false;
    clearTimeout(syncTimer);
    inSync = false;
    mergeOnSync = false;
    retryDelay = 1000;
    notifiedConflicts.clear();
  }

  function clearAccount({ persist = true } = {}) {
    clearMessage();
    stopScope();
    if (persist) store(profileKey, null);
    activateAccountShelf('guest');
    Object.assign(view, { profile: null, pending: 0, conflicts: [], emailChallenge: null, resetUsername: '', syncUnavailable: false, devices: null, deviceLimit: null, deviceLoadError: false });
    onChange(true);
  }

  function updateProfile(profile, verified = true) {
    view.profile = profile;
    if (verified) store(profileKey, JSON.stringify({ profile, verifiedAt: Date.now() }));
  }

  function updateShelf(id, record) {
    if (view.profile?.id !== id || scope?.signal.aborted) return;
    activateAccountShelf(id, record.shelf);
    view.pending = record.pending.length;
    view.conflicts = record.conflicts.slice(-10);
    const notice = view.conflicts.find(conflict => conflict.opId && !notifiedConflicts.has(conflict.opId));
    if (notice) {
      for (const conflict of view.conflicts) notifiedConflicts.add(conflict.opId);
    }
    onChange(true, notice);
  }

  function scheduleSync(delay = 450) {
    if (!view.profile || !scope || inSync) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(sync, delay);
  }

  async function sync() {
    if (inSync || !view.profile || !scope) return;
    const id = view.profile.id;
    const currentScope = scope;
    inSync = true;
    let synced = false;
    let retry = false;
    try {
      if (mergeOnSync) {
        await pullShelf(id, currentScope.signal);
        currentScope.signal.throwIfAborted();
        const merged = await mutateAccountShelf(id, current => stageImport(current, makeImportChanges(previewFor(current), new Map())));
        if (scope !== currentScope) return;
        mergeOnSync = false;
        updateShelf(id, merged);
      }
      const record = await runShelfSync(id, currentScope.signal);
      if (scope === currentScope) {
        view.syncUnavailable = false;
        retryDelay = 1000;
        synced = true;
        updateProfile(view.profile);
        updateShelf(id, record);
      }
    } catch (error) {
      if (scope !== currentScope) return;
      if (error.status === 401) {
        clearAccount();
        show('登录已失效，请重新登录。');
      } else {
        view.pending = (await readAccountShelf(id)).pending.length;
        view.syncUnavailable = true;
        retry = navigator.onLine;
        onChange(false);
      }
    } finally {
      if (scope === currentScope) {
        inSync = false;
        if (retry) {
          scheduleSync(retryDelay);
          retryDelay = Math.min(retryDelay * 2, 30000);
        } else if (synced && (await readAccountShelf(id)).pending.length && scope === currentScope) scheduleSync();
      }
    }
  }

  function previewFor(record) {
    const guest = projectShelfRecords(readGuestShelf());
    if (guest['pref:defaultFattenWords'] === 500000) delete guest['pref:defaultFattenWords'];
    return planFirstImport(guest, record.remoteEntries);
  }

  function loadDevices({ force = false } = {}) {
    if (!view.profile || !scope) return;
    if (deviceRequest) return deviceRequest;
    if (!force && devicesCheckedAt > Date.now() - 30_000) return;
    const currentScope = scope;
    view.deviceLoading = true;
    deviceRequest = (async () => {
      try {
        const data = await requestAccount('/account/sessions', { signal: currentScope.signal, timeoutMs: 5500, retryRead: true });
        if (scope !== currentScope) return;
        view.devices = data.devices;
        view.deviceLimit = data.limit;
        view.deviceLoadError = false;
      } catch (error) {
        if (scope !== currentScope) return;
        if (error.status === 401) {
          clearAccount();
          show('登录已失效，请重新登录。');
          return;
        }
        view.deviceLoadError = true;
      } finally {
        if (scope === currentScope) {
          deviceRequest = null;
          view.deviceLoading = false;
          devicesCheckedAt = Date.now();
          onChange(false, null, true);
        }
      }
    })();
    onChange(false, null, true);
    return deviceRequest;
  }

  async function enter(profile, { registered = false, restored = false, verified = true } = {}) {
    stopScope();
    clearMessage();
    scope = new AbortController();
    const currentScope = scope;
    const record = await mutateAccountShelf(profile.id, candidate => {
      candidate.shelf ??= createAccountShelf();
      if (registered) {
        const preview = previewFor(candidate);
        return stageImport(candidate, makeImportChanges(preview, new Map()));
      }
      return candidate;
    });
    currentScope.signal.throwIfAborted();
    updateProfile(profile, verified);
    mergeOnSync = !registered && (!restored || record.importStatus !== 'complete');
    Object.assign(view, { emailChallenge: null, resetUsername: '', syncUnavailable: false, devices: null, deviceLimit: null, deviceLoadError: false });
    updateShelf(profile.id, record);
    if (verified) {
      scheduleSync(0);
      loadDevices();
    }
  }

  async function restoreAccount() {
    if (!accountHost()) return;
    if (stored(logoutKey)) {
      try {
        await requestAccount('/account/logout', { method: 'POST' });
        store(logoutKey, null);
      } catch {}
      return;
    }
    try {
      const profile = await requestAccount('/account/me');
      if (!view.profile && !stored(logoutKey)) await enter(profile, { restored: true });
    } catch (error) {
      if (error.status === 401) {
        if (!view.profile) store(profileKey, null);
      }
      else {
        try {
          const cached = JSON.parse(stored(profileKey) ?? 'null');
          const stillRecent = cached?.verifiedAt > Date.now() - 30 * 86400 * 1000;
          if (stillRecent && cached.profile && !view.profile && !stored(logoutKey)) {
            await enter(cached.profile, { restored: true, verified: false });
          }
        } catch {}
      }
    }
  }

  function bootstrap() {
    if (view.profile) return;
    if (!restoring) restoring = restoreAccount().finally(() => { restoring = null; });
    return restoring;
  }

  function beforeShelfOperation() {
    return !view.profile && accountHost() && !stored(logoutKey) && stored(profileKey) ? bootstrap() : undefined;
  }

  async function handle(action, fields = {}) {
    if (view.action) return;
    clearMessage();
    view.action = action;
    const initialScreen = screenVersion;
    const initialScope = scope;
    onChange(false);
    try {
      if (['register','reset-by-email','reset-by-code','change-password'].includes(action)
          && (fields.newPassword ?? fields.password) !== fields.confirmPassword) throw new AccountError('password_mismatch', 400);
      if (action === 'login' || action === 'register') {
        const { signedOutDevices, ...profile } = await requestAccount('/account/' + action, { method: 'POST', body: fields });
        store(logoutKey, null);
        await enter(profile, { registered: action === 'register' });
        if (signedOutDevices > 0) show(`已达设备登录上限，已退出最早登录的 ${signedOutDevices} 个设备。`);
      } else if (action === 'logout') {
        store(logoutKey, 'yes');
        clearAccount();
        try {
          await requestAccount('/account/logout', { method: 'POST' });
          store(logoutKey, null);
        } catch {}
      } else if (action === 'delete') {
        const id = view.profile.id;
        await requestAccount('/account', { method: 'DELETE', body: fields });
        clearAccount();
        await removeAccountShelf(id);
        show('账号已注销。');
      } else if (action === 'nickname') {
        const profile = await requestAccount('/account/nickname', { method: 'POST', body: fields, signal: initialScope?.signal });
        if (scope !== initialScope) return;
        updateProfile(profile);
        if (initialScreen === screenVersion) show('昵称已更新。');
      } else if (action === 'change-password') {
        await requestAccount('/account/password', { method: 'POST', body: fields });
        clearAccount();
        show('密码已修改，请重新登录。');
      } else if (action === 'email-start') {
        const challenge = await requestAccount('/account/email/start', { method: 'POST', body: fields, signal: initialScope?.signal, timeoutMs: 22000 });
        if (scope === initialScope && initialScreen === screenVersion) {
          view.emailChallenge = { id: challenge.challengeId, email: fields.email };
          show('验证码已发送，请查看收件箱。');
        }
      } else if (action === 'email-restart') {
        view.emailChallenge = null;
      } else if (action === 'email-verify' || action === 'email-remove') {
        const verify = action === 'email-verify';
        const challenge = view.emailChallenge;
        await requestAccount(verify ? '/account/email/verify' : '/account/email', {
          method: verify ? 'POST' : 'DELETE', body: verify ? { ...fields, challengeId: challenge?.id } : fields,
          signal: initialScope?.signal,
        });
        if (scope !== initialScope) return;
        const email = verify ? challenge.email.trim().toLowerCase() : '';
        const emailMasked = email ? email[0] + '***' + email.slice(email.lastIndexOf('@')) : null;
        updateProfile({ ...view.profile, emailMasked });
        if (initialScreen === screenVersion) {
          view.emailChallenge = null;
          show(verify ? '邮箱已绑定。' : '已解除邮箱绑定。');
        }
      } else if (action === 'reset-email-start') {
        await requestAccount('/account/reset/email/start', { method: 'POST', body: fields, timeoutMs: 22000 });
        if (initialScreen === screenVersion) {
          view.resetUsername = fields.username;
          show('如果账号已绑定邮箱，验证码将发送到该邮箱。');
        }
      } else if (action === 'reset-email-restart') {
        view.resetUsername = '';
      } else if (action === 'reset-by-email' || action === 'reset-by-code') {
        await requestAccount('/account/reset/' + (action === 'reset-by-code' ? 'safety-code' : 'email/finish'), { method: 'POST', body: fields });
        clearAccount();
        show('密码已重设，请重新登录。');
      } else if (action === 'update-code') {
        await requestAccount('/account/safety-code', { method: 'POST', body: fields });
        if (initialScreen === screenVersion) show('安全码已更新。');
      } else if (action === 'revoke-device') {
        await requestAccount('/account/sessions/revoke', { method: 'POST', body: fields, signal: initialScope?.signal });
        if (scope !== initialScope) return;
        await deviceRequest;
        if (scope !== initialScope) return;
        if (view.devices) view.devices = view.devices.filter(device => device.id !== fields.id);
        loadDevices({ force: true });
        if (view.profile && initialScreen === screenVersion) show('已退出所选设备。');
      } else if (action === 'reload-devices') {
        await loadDevices({ force: true });
      } else if (action === 'dismiss-conflicts') {
        const id = view.profile.id;
        view.conflicts = [];
        await mutateAccountShelf(id, current => ({ ...current, conflicts: [] }));
      }
    } catch (error) {
      if (scope === initialScope && initialScreen === screenVersion) show(errorMessages[error.code] ?? '请求暂时无法完成，请稍后重试。', true);
    } finally {
      view.action = '';
      onChange(false);
    }
  }

  window.addEventListener('touxian-shelf-change', () => scheduleSync());
  window.addEventListener('online', () => {
    if (!view.profile) { bootstrap(); return; }
    scheduleSync(0);
    if (screen === 'account' || screen === 'account-devices') loadDevices({ force: view.deviceLoadError });
  });
  window.addEventListener('focus', () => scheduleSync());
  window.addEventListener('storage', event => {
    if (event.key === logoutKey && event.newValue && view.profile) clearAccount({ persist: false });
    if (event.key === profileKey && view.profile) {
      const changed = JSON.parse(event.newValue ?? 'null');
      if (changed?.profile?.id !== view.profile.id) clearAccount({ persist: false });
    }
  });
  return { view, bootstrap, beforeShelfOperation, handle, clearMessage, setScreen, loadDevices };
}
