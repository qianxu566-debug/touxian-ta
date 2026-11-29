const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);

function field(label, name, { type = 'text', autocomplete = 'off', otp = false, value = '' } = {}) {
  return `<label>${label}<input name="${name}" type="${type}" autocomplete="${autocomplete}" value="${escape(value)}" required${otp ? ' inputmode="numeric" maxlength="6" pattern="[0-9]{6}"' : ''}></label>`;
}

const username = value => field('用户名', 'username', { autocomplete: 'username', value });
const password = (label = '密码', name = 'password') => field(label, name, {
  type: 'password', autocomplete: name === 'newPassword' ? 'new-password' : 'current-password',
});
const code = (label, name, autocomplete = 'off') => field(label, name, { otp: true, autocomplete });
const button = (action, label) => `<button type="button" data-account-action="${action}">${label}</button>`;
const form = (action, fields, label) => `<form data-account-form="${action}">${fields}<button type="submit">${label}</button></form>`;

export function renderAccountPanel(view, { backLabel, lookupBook }) {
  let panel;
  if (view.page === 'unavailable') {
    panel = '<p>账号同步暂不可用。你可以继续使用本机游客书篓。</p>';
  } else if (view.page === 'register') {
    panel = form('register', username() + field('密码', 'password', { type: 'password', autocomplete: 'new-password' })
      + code('自设安全码（6 位数字）', 'safetyCode'), '注册')
      + '<p>用户名支持 3–24 个汉字、英文字母、数字或下划线。密码至少 8 个字符。</p>'
      + button('view-login', '返回登录');
  } else if (view.page === 'reset') {
    panel = '<details open><summary>用安全码找回</summary>'
      + form('reset-by-code', username() + code('自设安全码', 'safetyCode') + password('新密码', 'newPassword'), '重设密码')
      + '</details><details' + (view.resetUsername ? ' open' : '') + '><summary>用已绑定的邮箱找回</summary>'
      + form('reset-email-start', username(view.resetUsername), '发送验证码')
      + form('reset-by-email', username(view.resetUsername) + code('邮件验证码', 'code', 'one-time-code') + password('新密码', 'newPassword'), '重设密码')
      + '</details>' + button('view-login', '返回登录');
  } else if (view.page === 'import') {
    const options = view.preview.map(item => {
      const [kind, id] = item.key.startsWith('shelf:') ? ['书篓', item.key.slice(6)] : ['设置', item.key];
      const book = kind === '书篓' ? lookupBook(id) : null;
      const label = book?.title || book?.t || id;
      const status = item.limit ? '（可能超出屏蔽上限）' : item.server?.value === null ? '（曾在云端删除）' : item.server ? '（与云端不同）' : '';
      return `<label class="accountChoice"><input type="checkbox" name="${escape(item.key)}"${item.selected ? ' checked' : ''}><span>${escape(label)}${status}</span></label>`;
    }).join('');
    panel = '<p>勾选要带入账号的本机记录。未勾选的记录仍保存在游客书篓。</p>'
      + form('import', '<div class="accountChoices">' + options + '</div>', '确认导入')
      + button('skip-import', '暂不导入');
  } else if (view.profile) {
    const binding = view.emailChallenge
      ? form('email-verify', code('邮件验证码', 'code', 'one-time-code'), '确认绑定')
      : form('email-start', field('邮箱', 'email', { type: 'email', autocomplete: 'email' }) + password('当前密码'), '发送验证码');
    const masked = view.profile.emailMasked;
    panel = `<p><strong>${escape(view.profile.username)}</strong> · ${view.pending ? `待同步 ${view.pending} 项` : '账号书篓'}</p>`;
    if (view.syncUnavailable) panel += '<p>账号同步暂不可用。本机改动会保留。</p>';
    if (view.conflicts.length) {
      panel += '<p>' + (view.conflicts.some(item => item.deleted) ? '有书籍已在另一台设备删除。需要时可以主动重新加入。' : '有改动未能同步，已保留云端记录。') + '</p>'
        + button('dismiss-conflicts', '知道了');
    }
    panel += button('sync', '立即同步') + button('open-import', '导入本机游客书篓')
      + '<details' + (view.offerEmail || view.emailChallenge ? ' open' : '') + '><summary>恢复邮箱</summary>'
      + `<p>${masked ? '已绑定 ' + escape(masked) : '选绑邮箱可以在忘记安全码时找回密码。'}</p>` + binding
      + (view.offerEmail ? button('skip-email', '暂不绑定') : '')
      + (masked ? form('email-remove', password('当前密码'), '解除绑定') : '') + '</details>'
      + '<details><summary>修改安全码</summary>' + form('update-code', password('当前密码') + code('新的安全码', 'safetyCode'), '保存安全码') + '</details>'
      + '<details><summary>注销账号</summary><p>注销会删除账号和云端书篓。你可以先导出备份。</p>'
      + '<button type="button" data-open-mypage="backup">打开书篓备份</button>'
      + form('delete', password('当前密码') + '<label class="accountChoice"><input type="checkbox" required><span>确认注销账号及云端同步数据</span></label>', '确认注销') + '</details>'
      + button('logout', '退出登录');
  } else {
    panel = form('login', username() + password(), '登录')
      + button('view-register', '注册') + button('view-reset', '找回密码');
  }
  return `<div class="accountPanel">
    <button type="button" class="drawerPillBtn" data-mypage-back>${escape(backLabel)}</button>
    <h1>账号设置</h1>
    ${view.message ? `<p role="status" class="${view.error ? 'accountError' : ''}">${escape(view.message)}</p>` : ''}
    ${panel}
  </div>`;
}

export function bindAccountPanel(root, controller) {
  root.addEventListener('submit', event => {
    const formElement = event.target.closest('[data-account-form]');
    if (!formElement) return;
    event.preventDefault();
    controller.handle(formElement.dataset.accountForm, Object.fromEntries(new FormData(formElement)));
  });
  root.addEventListener('click', event => {
    const trigger = event.target.closest('[data-account-action]');
    if (trigger) controller.handle(trigger.dataset.accountAction);
  });
}
