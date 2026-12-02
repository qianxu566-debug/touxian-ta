const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, devices } = require('playwright-core');

const repo = path.resolve(__dirname, '../..');
const built = path.resolve(process.env.TOUXIANTA_TEST_SITE || path.join(repo, '_site'));
const origin = 'https://touxianta.top';
const fallback = 'https://touxianta.pages.dev';
const type = { '.html':'text/html; charset=utf-8', '.js':'application/javascript', '.css':'text/css', '.json':'application/json', '.gz':'application/gzip', '.svg':'image/svg+xml', '.png':'image/png' };
const profile = { id: 'account-test', username: 'bookfan009', role: 'member', emailMasked: null, nickname: '偷闲书友', canEditNickname: true };
const legacy = { v: 1, items: {}, prefs: { defaultFattenWords: 600000 }, blocks: { books: {}, tags: ['本机保留'], keywords: [] } };

(async () => {
  const browser = await chromium.launch({ channel:'msedge', headless:true });
  const context = await browser.newContext(devices['Pixel 7']);
  const seen = [];
  let feedback;
  const feedbackRequests = [];
  let signedIn = false;
  let emailMasked = null;
  let failEmail = true;
  let nicknameRequests = 0;
  let deviceRequests = 0;
  let deviceFailures = 1;
  const requestedEmail = [];
  let sessions = [
    { id: '1'.repeat(32), device: 'Android · App', current: 1 },
    { id: '2'.repeat(32), device: 'Windows · Edge', current: 0 },
  ];
  await context.route('https://api.touxianta.top/v1/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const headers = { 'access-control-allow-origin': origin, 'access-control-allow-credentials':'true', 'access-control-allow-headers':'content-type', 'access-control-allow-methods':'GET,POST,DELETE,OPTIONS' };
    const reply = (status, json) => route.fulfill({ status, headers, ...(json === undefined ? {} : { json }) });
    if (request.method() === 'OPTIONS') return reply(204);
    if (url.pathname === '/v1/feedback') {
      feedback = request.postDataJSON();
      feedbackRequests.push(feedback.requestId);
      await new Promise(resolve => setTimeout(resolve, 450));
      return feedbackRequests.length === 1 ? reply(503, { error: 'email_unavailable' }) : reply(202, { ok:true });
    }
    if (url.pathname === '/v1/account/me') return signedIn ? reply(200, { ...profile, emailMasked }) : reply(401, { error: 'invalid_credentials' });
    if (url.pathname === '/v1/account/sessions') {
      deviceRequests++;
      if (deviceFailures > 0) { deviceFailures--; return reply(503, { error: 'unavailable' }); }
      return reply(200, { devices: sessions, limit: 5 });
    }
    if (url.pathname === '/v1/account/sessions/revoke') {
      sessions = sessions.filter(device => device.id !== request.postDataJSON().id);
      return reply(204);
    }
    if (url.pathname === '/v1/account/email/start') {
      await new Promise(resolve => setTimeout(resolve, 450));
      if (failEmail) { failEmail = false; return reply(503, { error:'email_unavailable' }); }
      requestedEmail.push(request.postDataJSON());
      return reply(200, { challengeId: 'mock-challenge' });
    }
    if (url.pathname === '/v1/account/email/verify') {
      requestedEmail.push(request.postDataJSON());
      emailMasked = 'b***@example.org';
      return reply(204);
    }
    if (url.pathname === '/v1/account/nickname') {
      nicknameRequests++;
      await new Promise(resolve => setTimeout(resolve, 700));
      return reply(200, { ...profile, emailMasked, nickname: request.postDataJSON().nickname, canEditNickname: false });
    }
    if (url.pathname === '/v1/account/safety-code') {
      await new Promise(resolve => setTimeout(resolve, 450));
      return reply(204);
    }
    if (url.pathname === '/v1/account/register' || url.pathname === '/v1/account/login') {
      seen.push(request.postDataJSON());
      signedIn = true;
      return reply(200, profile);
    }
    if (url.pathname === '/v1/account/logout') {
      signedIn = false;
      return reply(204);
    }
    if (url.pathname === '/v1/sync' && request.method() === 'POST') {
      const { changes } = request.postDataJSON();
      seen.push(changes);
      return reply(200, { results: changes.map((change, index) => ({
        opId: change.opId, status: 'applied', entry: { key: change.key, value: change.value, version: index + 1 },
      })) });
    }
    if (url.pathname === '/v1/sync') return reply(200, { entries: [], nextCursor: 0, hasMore: false });
    return reply(404, {});
  });
  await context.route(/^https:\/\/(touxianta\.top|touxianta\.pages\.dev)\//, async route => {
    const key = new URL(route.request().url()).pathname.slice(1) || 'index.html';
    const pathInRepo = path.join(repo, key);
    const file = fs.existsSync(pathInRepo) && fs.statSync(pathInRepo).isFile() ? pathInRepo : path.join(built, key);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return route.fulfill({ status:404 });
    return route.fulfill({ path: file, contentType: type[path.extname(file)] ?? 'application/octet-stream' });
  });
  try {
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => { errors.push(err.message); console.error(err.stack); });
    await page.addInitScript(guest => {
      if (!localStorage.getItem('touxian-shelf-v1')) localStorage.setItem('touxian-shelf-v1', JSON.stringify(guest));
    }, legacy);
    await page.goto(origin, { waitUntil:'domcontentloaded' });
    await page.locator('#list article.book').first().waitFor();
    await page.locator('#myBtn').click();
    await page.getByRole('menuitem', { name:'反馈问题', exact:false }).click();
    await page.getByLabel('问题描述').fill('手机截图反馈');
    await page.locator('input[type=file]').setInputFiles(path.join(repo, 'assets/icon-512.png'));
    await page.getByRole('img', { name:'截图 1' }).waitFor();
    await page.getByRole('button', { name:'提交反馈' }).click();
    await page.getByText('正在上传截图并提交反馈…').waitFor();
    await page.getByText('暂时提交不了。内容已保留，可以重试。').waitFor();
    assert.equal(await page.getByLabel('问题描述').inputValue(), '手机截图反馈');
    await page.getByRole('button', { name:'提交反馈' }).click();
    await page.getByText('反馈已提交。').waitFor();
    assert.deepEqual(feedbackRequests, [feedback.requestId, feedback.requestId]);
    assert.equal(feedback.message, '手机截图反馈');
    assert.match(feedback.images[0], /^\/9j\//);
    await page.goBack();
    await page.locator('#myBtn').click();
    await page.getByRole('menuitem', { name:'登录 / 注册' }).click();
    const mark = await page.locator('.accountGateHead img').boundingBox();
    assert.ok(Math.abs(mark.x + mark.width / 2 - await page.evaluate(() => innerWidth / 2)) < 2);
    await page.getByRole('button', { name:'创建账号', exact:true }).click();
    const register = page.locator('[data-account-form=register]');
    await register.waitFor();
    assert.match(page.url(), /mypage=account-register/);
    assert.match(await register.locator('#accountSafetyHint').textContent(), /忘记密码时/);
    assert.equal(await register.locator('input[name=email]').count(), 0);
    await register.locator('[name=username]').fill(profile.username);
    await register.locator('[name=password]').fill('test-password-1');
    await register.locator('[name=confirmPassword]').fill('test-password-1');
    await register.locator('[name=safetyCode]').fill('004821');
    await register.getByRole('button', { name:'注册' }).click();
    await page.getByRole('button', { name:'退出登录' }).waitFor();
    await page.waitForURL(url => url.searchParams.get('mypage') === 'account');
    assert.equal(await page.locator('input[name=email]').count(), 0);
    assert.equal(seen[0].safetyCode, '004821');
    await page.waitForFunction(async () => {
      const store = await import('/assets/account-store.js');
      const data = await store.readAccountShelf('account-test');
      return data.importStatus === 'complete' && data.pending.length === 0;
    });
    assert.ok(seen[1].some(change => change.key === 'pref:defaultFattenWords' && change.value === 600000));
    assert.notEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('touxian-shelf-v1')).blocks.tags[0]), undefined);
    const footprintTitle = '账号独立足迹测试书';
    const savedFootprint = await page.evaluate(async title => {
      const { runShelfOperation, recordHistoryBook } = await import('/assets/shelf.js?v=38');
      return runShelfOperation(recordHistoryBook, { id:'123456789', title });
    }, footprintTitle);
    assert.ok(savedFootprint.ok);
    assert.equal(await page.getByRole('heading', { name:'最近浏览' }).count(), 0);
    await page.locator('#myBtn').click();
    await page.getByRole('menuitem', { name:'浏览足迹' }).click();
    await page.getByText('当前账号在本机的记录', { exact:false }).waitFor();
    await page.getByRole('link', { name:footprintTitle }).waitFor();
    await page.goBack();
    await page.getByRole('button', { name:'绑定邮箱' }).click();
    await page.getByRole('heading', { name:'邮箱', exact:true }).waitFor();
    await page.getByLabel('邮箱地址').fill('book@example.org');
    await page.getByLabel('当前密码', { exact:true }).fill('test-password-1');
    await page.getByRole('button', { name:'发送验证码' }).click();
    await page.getByRole('button', { name:'正在发送验证码…' }).waitFor();
    await page.getByText('邮件暂时无法发送，稍后可重试。').waitFor();
    assert.equal(await page.getByLabel('邮箱地址').inputValue(), 'book@example.org');
    assert.equal(await page.getByLabel('当前密码', { exact:true }).inputValue(), 'test-password-1');
    await page.getByRole('button', { name:'发送验证码' }).click();
    await page.getByLabel('邮件验证码').fill('012345');
    assert.equal(await page.locator('input[name=password]').count(), 0);
    await page.getByRole('button', { name:'确认绑定' }).click();
    await page.getByText('邮箱已绑定。', { exact:true }).waitFor();
    assert.deepEqual(requestedEmail, [
      { email:'book@example.org', password:'test-password-1' },
      { code:'012345', challengeId:'mock-challenge' },
    ]);
    await page.goBack();
    await page.getByRole('button', { name:'修改一次' }).click();
    const nicknameForm = page.locator('[data-account-form=nickname]');
    await page.getByLabel('新昵称').fill('夜读书友');
    await nicknameForm.evaluate(form => { form.requestSubmit(); form.requestSubmit(); });
    assert.ok(await page.getByRole('button', { name:'正在保存昵称…' }).isDisabled());
    await page.getByText('昵称已更新。').waitFor();
    assert.equal(nicknameRequests, 1);
    await page.goBack();
    await page.getByRole('button', { name:'修改安全码' }).click();
    await page.getByLabel('当前密码', { exact:true }).fill('test-password-1');
    await page.getByLabel('新的安全码').fill('321654');
    await page.getByRole('button', { name:'保存安全码' }).click();
    await page.getByRole('button', { name:'正在保存安全码…' }).waitFor();
    await page.getByText('安全码已更新。').waitFor();
    await page.goBack();
    await page.getByRole('button', { name:'管理设备' }).click();
    await page.getByText('2 / 5 个设备 · 当前 Android · App').waitFor();
    assert.equal(deviceRequests, 2);
    deviceFailures = 2;
    await page.getByRole('button', { name:'刷新设备' }).click();
    await page.getByText('暂时无法刷新，当前显示上次读取的设备。').waitFor();
    await page.getByText('2 / 5 个设备 · 当前 Android · App · 上次读取').waitFor();
    await page.getByRole('button', { name:'重新读取' }).click();
    await page.getByText('2 / 5 个设备 · 当前 Android · App', { exact:true }).waitFor();
    await page.getByRole('button', { name:'退出此设备' }).click();
    await page.getByRole('button', { name:'取消', exact:true }).click();
    assert.equal(sessions.length, 2);
    await page.getByRole('button', { name:'退出此设备' }).click();
    await page.getByRole('button', { name:'确认退出' }).click();
    await page.getByText('1 / 5 个设备 · 当前 Android · App').waitFor();
    await page.getByRole('button', { name:'返回账号' }).click();
    await page.getByRole('button', { name:'注销账号' }).click();
    await page.getByRole('heading', { name:'注销账号' }).waitFor();
    await page.goBack();
    await context.route('https://api.touxianta.top/v1/**', route => route.abort());
    await page.getByRole('button', { name:'退出登录' }).click();
    await page.locator('[data-account-form=login]').waitFor();
    await page.reload({ waitUntil:'domcontentloaded' });
    await page.locator('[data-account-form=login]').waitFor();
    await page.goto(origin + '?mypage=history', { waitUntil:'domcontentloaded' });
    await page.getByText('本机游客的记录', { exact:false }).waitFor();
    assert.equal(await page.getByRole('link', { name:footprintTitle }).count(), 0);
    await page.goto(fallback + '?mypage=account', { waitUntil:'domcontentloaded' });
    await page.getByText('账号同步暂不可用。你可以继续使用本机游客书篓。').waitFor();
    await page.locator('#myBtn').click();
    await page.getByRole('menuitem', { name:'浏览足迹' }).click();
    for (const [title, switchLabel] of [['浏览足迹', '足迹'], ['屏蔽管理', '屏蔽'], ['备份与恢复', '备份']]) {
      await page.getByRole('button', { name:switchLabel, exact:true }).click();
      assert.equal(await page.locator('.subPageTopBar').getByRole('button', { name:/返回/ }).count(), 0);
      await page.getByRole('heading', { name:title, exact:true }).waitFor();
    }
    await page.goBack();
    await page.getByText('账号同步暂不可用。你可以继续使用本机游客书篓。').waitFor();
    assert.deepEqual(errors, []);
    console.log('Mobile account screens, recovery email, device management, automatic import, offline logout and history navigation passed');
  } finally {
    await context.close();
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
