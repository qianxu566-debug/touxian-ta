const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);

function field(label, name, { type = 'text', autocomplete = 'off', otp = false, value = '', hintId = '' } = {}) {
  const input = `<input name="${name}" type="${type}" autocomplete="${autocomplete}" value="${escape(value)}" required${otp ? ' inputmode="numeric" maxlength="6" pattern="[0-9]{6}"' : ''}${hintId ? ` aria-describedby="${hintId}"` : ''}>`;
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
const safetyCode = label => field(label, 'safetyCode', { otp: true, hintId: 'accountSafetyHint' });
const button = (action, label, cls = '') => `<button type="button" class="${cls}" data-account-action="${action}">${label}</button>`;
const go = (page, label, cls = '') => `<button type="button" class="${cls}" data-open-mypage="${page}">${label}</button>`;
const form = (action, fields, label) => `<form data-account-form="${action}">${fields}<button class="accountPrimary" type="submit">${label}</button></form>`;
const passwordHint = '<p class="accountHint">至少 8 位，字母、数字、常用英文符号至少两类。</p>';
const safetyHint = '<p class="accountHint" id="accountSafetyHint">忘记密码时，可用登录账号和你设置的 6 位安全码找回。请记住这个安全码。</p>';
const settingRow = (title, status, control = '') => `<div class="accountSettingRow"><div><strong>${title}</strong><small>${status}</small></div>${control}</div>`;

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
  const profile = view.profile;
  return `<details class="accountSection accountSecurity"${view.securityCollapsed ? '' : ' open'}>
    <summary><strong>账号安全</strong><span>邮箱、密码与安全码</span></summary>
    ${settingRow('昵称', escape(profile.nickname), profile.canEditNickname ? go('account-nickname', '修改一次') : '')}
    ${settingRow('恢复邮箱', escape(profile.emailMasked || '未绑定'), go('account-email', profile.emailMasked ? '管理邮箱' : '绑定邮箱'))}
    ${settingRow('密码', '已设置', go('account-password', '修改密码'))}
    ${settingRow('安全码', '已设置', go('account-code', '修改安全码'))}
    ${settingRow('注销账号', '删除账号及云端数据', go('account-delete', '注销账号', 'accountDanger'))}
  </details>`;
}

function deviceStatus(view) {
  if (view.deviceLoadError) return '暂时无法更新设备列表';
  if (!view.devices) return '正在读取设备列表…';
  const count = view.deviceLimit ? `${view.devices.length} / ${view.deviceLimit} 个设备` : `${view.devices.length} 个设备`;
  const current = view.devices.find(device => device.current)?.device;
  return current ? `${count} · 当前 ${escape(current)}` : count;
}

function renderDevices(view) {
  const policy = view.deviceLimit ? `最多同时登录 ${view.deviceLimit} 个设备。超过上限时，新登录会退出最早登录的设备。` : '';
  const rows = (view.devices ?? []).map(device => {
    const label = escape(device.device || '设备未记录');
    const date = device.created_at ? new Date(device.created_at * 1000).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }) : '';
    const controls = device.current ? '<span class="accountCurrentDevice">当前设备</span>' : device.id
      ? '<button type="button" data-device-confirm aria-expanded="false">退出此设备</button>' : '';
    const confirmation = device.id && !device.current ? `<form data-account-form="revoke-device" class="accountDeviceConfirm" hidden>
      <p>退出 ${label}？该设备要重新登录才能访问账号。</p>
      <input type="hidden" name="id" value="${escape(device.id)}">
      <div><button type="button" data-device-cancel>取消</button><button type="submit" class="accountDanger">确认退出</button></div>
    </form>` : '';
    return `<li>${settingRow(label, date ? escape('登录于 ' + date) : '登录时间未记录', controls)}${confirmation}</li>`;
  }).join('');
  return `<p class="accountHint">${deviceStatus(view)}</p>
    ${rows ? `<ul class="accountDeviceList" aria-label="登录设备">${rows}</ul>` : ''}
    ${policy ? `<p class="accountHint accountDevicePolicy">${policy}</p>` : ''}
    ${view.deviceLoadError ? button('reload-devices', '重新读取', 'accountLink') : ''}`;
}

function renderOperation(view, screen, feedback) {
  const profile = view.profile;
  let title;
  let content;
  if (screen === 'devices') {
    title = '登录设备';
    content = renderDevices(view);
  } else if (screen === 'email') {
    title = profile.emailMasked ? '管理恢复邮箱' : '绑定恢复邮箱';
    if (view.emailChallenge) {
      content = `<p class="accountHint">请输入发给 ${escape(view.emailChallenge.email)} 的 6 位验证码。</p>`
        + form('email-verify', code('邮件验证码', 'code', 'one-time-code'), '确认绑定')
        + button('email-restart', '换个邮箱或重新发送', 'accountLink accountFooterLink');
    } else {
      content = `<p class="accountHint">${profile.emailMasked ? '当前邮箱为 ' + escape(profile.emailMasked) + '。新邮箱验证成功后才会替换。' : '绑定后，可以用邮箱验证码找回密码。'}</p>`
        + '<p class="accountHint">发送验证码前，请用当前密码确认是本人。</p>'
        + form('email-start', field(profile.emailMasked ? '新邮箱地址' : '邮箱地址', 'email', { type: 'email', autocomplete: 'email' }) + password('当前密码'), '发送验证码')
        + (profile.emailMasked ? go('account-email-remove', '解除绑定', 'accountLink accountFooterLink') : '');
    }
  } else if (screen === 'email-remove') {
    title = '解除恢复邮箱';
    content = profile.emailMasked
      ? '<p class="accountHint">解除后，仍可用安全码找回密码。请输入当前密码确认。</p>'
        + form('email-remove', password('当前密码'), '确认解除')
      : '<p class="accountHint">当前没有绑定恢复邮箱。</p>';
  } else if (screen === 'nickname') {
    title = '修改昵称';
    content = profile.canEditNickname ? '<p class="accountHint">昵称只能修改一次。登录时请使用登录账号。</p>'
      + form('nickname', field('新昵称', 'nickname'), '确认修改昵称') : `<p class="accountHint">当前昵称为 ${escape(profile.nickname)}。</p>`;
  } else if (screen === 'password') {
    title = '修改密码';
    content = form('change-password', password('当前密码') + newPassword() + passwordHint, '保存新密码');
  } else if (screen === 'code') {
    title = '修改安全码';
    content = safetyHint + form('update-code', password('当前密码') + safetyCode('新的安全码'), '保存安全码');
  } else if (screen === 'delete') {
    title = '注销账号';
    content = '<p class="accountHint">注销会永久删除账号和云端书篓。你可以先导出备份。</p>'
      + go('backup', '打开书篓备份', 'accountLink')
      + form('delete', password('当前密码') + '<label class="accountChoice"><input type="checkbox" required><span>确认注销账号及云端同步数据</span></label>', '确认注销');
  } else {
    return '';
  }
  return `<div class="accountPanel accountGate accountOperation">
    ${go('account', '‹ 返回账号', 'accountBack accountLink')}
    <header class="accountOperationHead"><h1 tabindex="-1">${title}</h1></header>
    <section class="accountSection accountFormCard">${feedback}${content}</section>
  </div>`;
}

export function renderAccountPanel(view, { screen, unavailable, lookupBook, history = [] }) {
  const mark = '<img class="accountMark" src="./assets/otter.svg?v=32" width="52" height="52" alt="">';
  const back = '<button type="button" class="accountBack accountLink" data-mypage-back>‹ 返回</button>';
  const feedback = `<p role="status" data-account-feedback class="${view.error ? 'accountError' : 'accountNotice'}"${view.message ? '' : ' hidden'}>${escape(view.message)}</p>`;
  if (view.profile) {
    const operation = renderOperation(view, screen, feedback);
    if (operation) return operation;
    const name = view.profile.nickname || view.profile.username;
    const status = view.syncUnavailable ? '暂时离线，本机改动已保留' : view.pending ? `正在同步 ${view.pending} 项` : '书篓自动同步';
    return `<div class="accountPanel accountHome">
      <div class="accountIdentity">${mark}<div><h1 tabindex="-1">${escape(name)}</h1><p>${status}</p></div></div>
      ${feedback}
      <section class="accountSection accountSession" aria-label="账号和登录状态">
        ${settingRow('登录账号', escape(view.profile.username), button('logout', '退出登录'))}
        ${settingRow('登录状态', deviceStatus(view), go('account-devices', '管理设备'))}
      </section>
      ${view.conflicts.length ? '<p class="accountNotice">有改动与云端冲突，已保留云端记录。</p>' + button('dismiss-conflicts', '知道了', 'accountLink') : ''}
      ${renderRecent(history, lookupBook)}${renderSecurity(view)}</div>`;
  }
  let title = '登录偷闲獭';
  let content;
  if (view.busy) {
    return `<div class="accountPanel accountGate"><div class="accountWaiting" role="status">${mark}<span class="accountSrOnly">正在打开账号</span></div></div>`;
  }
  if (unavailable) {
    title = '当前是备用入口';
    content = '<p>账号同步暂不可用。你可以继续使用本机游客书篓。</p><a class="accountLink" href="https://touxianta.top/?mypage=account">回主站登录 →</a>';
  } else if (screen === 'register') {
    title = '创建账号';
    content = '<p class="accountHint">登录账号 8–24 位，须同时包含英文字母和数字。</p>'
      + form('register', username() + newPassword('password') + passwordHint + safetyCode('自设安全码（6 位数字）') + safetyHint, '注册');
  } else if (screen === 'reset' || screen === 'reset-email') {
    title = '重设密码';
    const useEmail = screen === 'reset-email';
    content = '<div class="accountTabs">'
      + go('account-reset', '安全码', useEmail ? '' : 'accountTabActive') + go('account-reset-email', '恢复邮箱', useEmail ? 'accountTabActive' : '') + '</div>';
    if (useEmail) {
      content += view.resetUsername ? `<p class="accountHint">登录账号为 ${escape(view.resetUsername)}。请输入恢复邮箱收到的验证码。</p>`
        + form('reset-by-email', `<input type="hidden" name="username" value="${escape(view.resetUsername)}">` + code('邮件验证码', 'code', 'one-time-code') + newPassword() + passwordHint, '重设密码')
        + button('reset-email-restart', '更换账号或重新发送', 'accountLink accountFooterLink')
        : '<p class="accountHint">验证码会发到该账号已绑定的恢复邮箱。</p>' + form('reset-email-start', username(), '发送验证码');
    } else {
      content += form('reset-by-code', username() + code('自设安全码', 'safetyCode') + newPassword() + passwordHint, '重设密码');
    }
  } else {
    content = form('login', username() + password(), '登录') + '<div class="accountGateLinks">'
      + go('account-reset', '忘记密码？', 'accountLink') + go('account-register', '创建账号', 'accountLink') + '</div>';
  }
  const navigation = screen === 'register' || screen.startsWith('reset')
    ? go('account', '‹ 返回登录', 'accountBack accountLink') : back;
  return `<div class="accountPanel accountGate">${navigation}<div class="accountGateHead">${mark}<h1 tabindex="-1">${title}</h1></div>
    <section class="accountSection accountFormCard">${feedback}${content}</section></div>`;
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
    const confirmDevice = event.target.closest('[data-device-confirm],[data-device-cancel]');
    if (confirmDevice) {
      const row = confirmDevice.closest('li');
      const toggle = row.querySelector('[data-device-confirm]');
      const panel = row.querySelector('.accountDeviceConfirm');
      panel.hidden = !panel.hidden;
      toggle.setAttribute('aria-expanded', String(!panel.hidden));
      (panel.hidden ? toggle : panel.querySelector('[data-device-cancel]')).focus();
      return;
    }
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
