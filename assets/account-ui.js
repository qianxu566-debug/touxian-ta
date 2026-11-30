const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);

function field(label, name, { type = 'text', autocomplete = 'off', otp = false, value = '' } = {}) {
  const input = `<input name="${name}" type="${type}" autocomplete="${autocomplete}" value="${escape(value)}" required${otp ? ' inputmode="numeric" maxlength="6" pattern="[0-9]{6}"' : ''}>`;
  return type === 'password'
    ? `<div class="accountPassword"><label>${label}${input}</label><button type="button" class="accountReveal" data-account-reveal aria-label="显示${label}">显示</button></div>`
    : `<label>${label}${input}</label>`;
}

const username = value => field('登录账号', 'username', { autocomplete: 'username', value });
const password = (label = '密码', name = 'password', fresh = false) => field(label, name, {
  type: 'password', autocomplete: fresh ? 'new-password' : 'current-password',
});
const newPassword = (name = 'newPassword') => password('新密码', name, true) + password('确认密码', 'confirmPassword', true);
const code = (label, name, autocomplete = 'off') => field(label, name, { otp: true, autocomplete });
const button = (action, label, cls = '') => `<button type="button" class="${cls}" data-account-action="${action}">${label}</button>`;
const form = (action, fields, label) => `<form data-account-form="${action}">${fields}<button class="accountPrimary" type="submit">${label}</button></form>`;
const passwordHint = '<p class="accountHint">至少 8 位，字母、数字、常用英文符号至少两类。</p>';

function renderRecent(history, lookupBook) {
  const items = history.slice(0, 50);
  const rows = (range) => range.map(item => {
    const book = lookupBook(item.id);
    return `<a class="accountRecentRow" href="?book=${encodeURIComponent(item.id)}"><strong>${escape(book?.title || item.snap?.title || '作品 ' + item.id)}</strong><small>${escape(book?.author || item.snap?.author || '')}</small></a>`;
  }).join('');
  return `<section class="accountSection accountRecent">
    <div class="accountSectionHead"><h2>最近浏览</h2><span>${items.length} 本 · 本机</span></div>
    ${items.length ? rows(items.slice(0, 5)) : '<p class="accountHint">打开作品详情后，最近浏览会出现在这里。</p>'}
    ${items.length > 5 ? `<details><summary>查看其余 ${items.length - 5} 本</summary>${rows(items.slice(5))}</details>` : ''}
  </section>`;
}

function renderSecurity(view) {
  const s = view.securityAction;
  const profile = view.profile;
  const emailOpen = s === 'email' || (!s && (view.offerEmail || view.emailChallenge));
  const row = (title, status, control = '') => `<div class="accountSettingRow"><div><strong>${title}</strong><small>${status}</small></div>${control}</div>`;
  const binding = view.emailChallenge
    ? form('email-verify', code('邮件验证码', 'code', 'one-time-code'), '确认绑定')
    : form('email-start', field('邮箱地址', 'email', { type: 'email', autocomplete: 'email' }) + password('当前密码'), '发送验证码');
  let content = '';
  if (emailOpen) {
    content = binding + (view.offerEmail ? button('skip-email', '暂不绑定', 'accountLink') : '')
      + (profile.emailMasked ? form('email-remove', password('当前密码'), '解除绑定') : '');
  } else if (s === 'nickname') {
    content = '<p class="accountHint">昵称只能修改一次。登录账号继续用于登录。</p>'
      + form('nickname', field('新昵称', 'nickname'), '确认修改昵称');
  } else if (s === 'password') {
    content = form('change-password', password('当前密码') + newPassword() + passwordHint, '保存新密码');
  } else if (s === 'code') {
    content = form('update-code', password('当前密码') + code('新的安全码', 'safetyCode'), '保存安全码');
  } else if (s === 'delete') {
    content = '<p>注销会删除账号和云端书篓。你可以先导出备份。</p><button type="button" class="accountLink" data-open-mypage="backup">打开书篓备份</button>'
      + form('delete', password('当前密码') + '<label class="accountChoice"><input type="checkbox" required><span>确认注销账号及云端同步数据</span></label>', '确认注销');
  }
  const panel = when => content && when ? '<div class="accountEdit">' + content + button('edit-', '取消', 'accountLink') + '</div>' : '';
  return `<details class="accountSection accountSecurity"${view.securityCollapsed && !s && !view.offerEmail ? '' : ' open'}>
    <summary><strong>账号安全</strong><span>邮箱、密码与登录</span></summary>
    ${row('登录账号', escape(profile.username))}
    ${row('昵称', escape(profile.nickname || profile.username), profile.canEditNickname ? button('edit-nickname', '修改一次') : '')}
    ${panel(s === 'nickname')}
    ${row('恢复邮箱', escape(profile.emailMasked || '未绑定'), button('edit-email', profile.emailMasked ? '管理' : '绑定邮箱'))}
    ${panel(emailOpen)}
    ${row('密码', '已设置', button('edit-password', '修改密码'))}
    ${panel(s === 'password')}
    ${row('安全码', '已设置', button('edit-code', '修改安全码'))}
    ${panel(s === 'code')}
    ${row('登录状态', '当前设备已登录', button('logout', '退出登录'))}
    ${view.devices?.length ? '<ul class="accountDeviceList" aria-label="登录设备">' + view.devices.map(device => '<li>' + escape(device.device || '设备未记录') + (device.current ? ' <small>当前设备</small>' : '') + '</li>').join('') + '</ul>' : ''}
    ${row('注销账号', '删除账号及云端数据', button('edit-delete', '注销账号', 'accountDanger'))}
    ${panel(s === 'delete')}
  </details>`;
}

export function renderAccountPanel(view, { backLabel, lookupBook, history = [] }) {
  const mark = '<img class="accountMark" src="./assets/otter.svg?v=32" width="52" height="52" alt="">';
  const back = `<button type="button" class="accountBack accountLink" data-mypage-back>‹ ${escape(backLabel)}</button>`;
  const feedback = `<p role="status" data-account-feedback class="${view.error ? 'accountError' : 'accountNotice'}"${view.message ? '' : ' hidden'}>${escape(view.message)}</p>`;
  if (view.profile) {
    const name = view.profile.nickname || view.profile.username;
    const status = view.syncUnavailable ? '暂时离线，本机改动已保留' : view.pending ? `正在同步 ${view.pending} 项` : '书篓自动同步';
    return `<div class="accountPanel accountHome"><div class="accountIdentity">${mark}<div><h1>${escape(name)}</h1><p>${status}</p></div></div>
      ${feedback}
      ${view.conflicts.length ? '<p class="accountNotice">有改动与云端冲突，已保留云端记录。</p>' + button('dismiss-conflicts', '知道了', 'accountLink') : ''}
      ${renderRecent(history, lookupBook)}${renderSecurity(view)}</div>`;
  }
  let title = '登录偷闲獭';
  let content;
  if (view.busy) {
    return `<div class="accountPanel accountGate"><div class="accountWaiting" role="status">${mark}<span class="accountSrOnly">正在打开账号</span></div></div>`;
  }
  if (view.page === 'unavailable') {
    title = '当前是备用入口';
    content = '<p>账号同步暂不可用。你可以继续使用本机游客书篓。</p><a class="accountLink" href="https://touxianta.top/?mypage=account">回主站登录 →</a>';
  } else if (view.page === 'register') {
    title = '创建账号';
    content = '<p class="accountHint">登录账号 8–24 位，须同时包含英文字母和数字。</p>'
      + form('register', username() + newPassword('password') + passwordHint + code('自设安全码（6 位数字）', 'safetyCode'), '注册');
  } else if (view.page === 'reset' || view.page === 'reset-email') {
    title = '重设密码';
    const useEmail = view.page === 'reset-email';
    content = '<div class="accountTabs">'
      + button('view-reset', '安全码', useEmail ? '' : 'accountTabActive') + button('view-reset-email', '恢复邮箱', useEmail ? 'accountTabActive' : '') + '</div>';
    content += useEmail ? form('reset-email-start', username(view.resetUsername), '发送验证码')
      + form('reset-by-email', username(view.resetUsername) + code('邮件验证码', 'code', 'one-time-code') + newPassword() + passwordHint, '重设密码')
      : form('reset-by-code', username() + code('自设安全码', 'safetyCode') + newPassword() + passwordHint, '重设密码');
    content += button('view-login', '返回登录', 'accountLink');
  } else {
    content = form('login', username() + password(), '登录') + button('view-reset', '忘记密码？', 'accountLink');
  }
  const tabs = ['login', 'register'].includes(view.page) ? '<div class="accountTabs">'
    + button('view-login', '登录', view.page === 'login' ? 'accountTabActive' : '')
    + button('view-register', '注册', view.page === 'register' ? 'accountTabActive' : '') + '</div>' : '';
  return `<div class="accountPanel accountGate">${back}<div class="accountGateHead">${mark}<h1>${title}</h1></div>
    <section class="accountSection accountFormCard">${tabs}${feedback}${content}</section></div>`;
}

export function bindAccountPanel(root, controller) {
  root.addEventListener('input', event => {
    if (!event.target.closest('[data-account-form]') || !controller.view.error) return;
    controller.clearMessage();
    const feedback = root.querySelector('[data-account-feedback]');
    if (feedback) feedback.hidden = true;
  });
  root.addEventListener('toggle', event => {
    if (event.target.matches('.accountSecurity') && event.isTrusted && event.target.isConnected) {
      controller.view.securityCollapsed = !event.target.open;
    }
  }, true);
  root.addEventListener('submit', event => {
    const formElement = event.target.closest('[data-account-form]');
    if (!formElement) return;
    event.preventDefault();
    controller.handle(formElement.dataset.accountForm, Object.fromEntries(new FormData(formElement)));
  });
  root.addEventListener('click', event => {
    const reveal = event.target.closest('[data-account-reveal]');
    if (reveal) {
      const input = reveal.parentElement.querySelector('input');
      const visible = input.type === 'password';
      input.type = visible ? 'text' : 'password';
      reveal.textContent = visible ? '隐藏' : '显示';
      reveal.setAttribute('aria-label', (visible ? '隐藏' : '显示') + input.closest('label').textContent);
      return;
    }
    const trigger = event.target.closest('[data-account-action]');
    if (trigger) controller.handle(trigger.dataset.accountAction);
  });
}
