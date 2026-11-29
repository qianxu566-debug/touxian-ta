import { activateAccountShelf, createAccountShelf, readGuestShelf } from './shelf.js?v=35';
import { mutateAccountShelf, readAccountShelf, removeAccountShelf } from './account-store.js';
import { accountHost, requestAccount } from './account-client.js';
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
  const view = { page: 'login', profile: null, message: '', error: false, busy: false, pending: 0, conflicts: [], preview: [], offerEmail: false };
  let scope;
  let syncTimer;
  let inSync = false;
  const notifiedConflicts = new Set();

  function show(message = '', error = false) {
    view.message = message;
    view.error = error;
    onChange(false);
  }

  function stopScope() {
    if (scope) scope.abort();
    scope = null;
    clearTimeout(syncTimer);
    inSync = false;
    notifiedConflicts.clear();
  }

  function clearAccount({ persist = true } = {}) {
    stopScope();
    if (persist) store(profileKey, null);
    activateAccountShelf('guest');
    Object.assign(view, { page: 'login', profile: null, pending: 0, conflicts: [], preview: [], offerEmail: false, emailChallenge: null });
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
    try {
      const record = await runShelfSync(id, currentScope.signal);
      if (scope === currentScope) {
        view.syncUnavailable = false;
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
        onChange(false);
      }
    } finally {
      if (scope === currentScope) {
        inSync = false;
        if (synced && (await readAccountShelf(id)).pending.length && scope === currentScope) scheduleSync();
      }
    }
  }

  function previewFor(record) {
    const guest = projectShelfRecords(readGuestShelf());
    if (guest['pref:defaultFattenWords'] === 500000) delete guest['pref:defaultFattenWords'];
    return planFirstImport(guest, record.remoteEntries);
  }

  async function enter(profile, { registered = false, restored = false, verified = true } = {}) {
    stopScope();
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
    Object.assign(view, { page: 'settings', offerEmail: registered, emailChallenge: null, preview: [] });
    updateShelf(profile.id, record);
    if (!restored && !registered && record.importStatus === 'pending') {
      await openImport();
    } else {
      scheduleSync(0);
    }
  }

  async function openImport() {
    const currentScope = scope;
    const id = view.profile.id;
    await pullShelf(id, currentScope.signal);
    const record = await readAccountShelf(id);
    if (scope !== currentScope) return;
    view.preview = previewFor(record);
    view.page = view.preview.length ? 'import' : 'settings';
    if (!view.preview.length && record.importStatus === 'pending') {
      await mutateAccountShelf(id, current => ({ ...current, importStatus: 'complete' }));
    }
    updateShelf(id, record);
  }

  async function bootstrap() {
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
      if (error.status === 401) store(profileKey, null);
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

  async function handle(action, fields = {}) {
    if (view.busy) return;
    view.busy = true;
    try {
      if (action === 'login' || action === 'register') {
        const profile = await requestAccount('/account/' + action, { method: 'POST', body: fields });
        store(logoutKey, null);
        await enter(profile, { registered: action === 'register' });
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
      } else if (action === 'import' || action === 'skip-import') {
        const id = view.profile.id;
        const changes = action === 'import' ? makeImportChanges(view.preview, new Map(view.preview.map(item => [item.key, fields[item.key] === 'on']))) : [];
        const record = await mutateAccountShelf(id, current => action === 'import'
          ? stageImport(current, changes) : { ...current, importStatus: 'skipped' });
        view.page = 'settings';
        updateShelf(id, record);
        scheduleSync(0);
      } else if (action === 'open-import') {
        await openImport();
      } else if (action === 'email-start') {
        const challenge = await requestAccount('/account/email/start', { method: 'POST', body: fields });
        view.emailChallenge = challenge.challengeId;
        show('验证码已发送，请查看收件箱。');
      } else if (action === 'email-verify' || action === 'email-remove') {
        const verify = action === 'email-verify';
        await requestAccount(verify ? '/account/email/verify' : '/account/email', {
          method: verify ? 'POST' : 'DELETE', body: verify ? { ...fields, challengeId: view.emailChallenge } : fields,
        });
        updateProfile(await requestAccount('/account/me'));
        view.emailChallenge = null;
        view.offerEmail = false;
        show(verify ? '邮箱已验证。' : '已解除邮箱绑定。');
      } else if (action === 'reset-email-start') {
        await requestAccount('/account/reset/email/start', { method: 'POST', body: fields });
        view.resetUsername = fields.username;
        show('如果账号已绑定邮箱，验证码将发送到该邮箱。');
      } else if (action === 'reset-by-email' || action === 'reset-by-code') {
        await requestAccount('/account/reset/' + (action === 'reset-by-code' ? 'safety-code' : 'email/finish'), { method: 'POST', body: fields });
        clearAccount();
        show('密码已重设，请重新登录。');
      } else if (action === 'update-code') {
        await requestAccount('/account/safety-code', { method: 'POST', body: fields });
        show('安全码已更新。');
      } else if (action === 'dismiss-conflicts') {
        const id = view.profile.id;
        view.conflicts = [];
        await mutateAccountShelf(id, current => ({ ...current, conflicts: [] }));
      } else if (action === 'sync') {
        await sync();
      } else if (action === 'skip-email') {
        view.offerEmail = false;
      } else if (action.startsWith('view-')) {
        view.page = action.slice(5);
        view.message = '';
      }
    } catch (error) {
      show(errorMessages[error.code] ?? '请求暂时无法完成，请稍后重试。', true);
    } finally {
      view.busy = false;
      onChange(false);
    }
  }

  window.addEventListener('touxian-shelf-change', () => scheduleSync());
  window.addEventListener('online', () => view.profile ? scheduleSync(0) : bootstrap());
  window.addEventListener('focus', () => scheduleSync());
  window.addEventListener('storage', event => {
    if (event.key === logoutKey && event.newValue && view.profile) clearAccount({ persist: false });
    if (event.key === profileKey && view.profile) {
      const changed = JSON.parse(event.newValue ?? 'null');
      if (changed?.profile?.id !== view.profile.id) clearAccount({ persist: false });
    }
  });
  return { view, bootstrap, handle };
}
