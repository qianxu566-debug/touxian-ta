const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, devices } = require('playwright-core');

const repo = path.resolve(__dirname, '../..');
const built = path.resolve(process.env.TOUXIANTA_TEST_SITE || path.join(repo, '_site'));
const origin = 'https://touxianta.top';
const fallback = 'https://touxianta.pages.dev';
const type = { '.html':'text/html; charset=utf-8', '.js':'application/javascript', '.css':'text/css', '.json':'application/json', '.gz':'application/gzip' };
const profile = { id: 'account-test', username: 'bookfan009', role: 'member', emailMasked: null, nickname: '偷闲书友', canEditNickname: true };
const legacy = { v: 1, items: {}, prefs: { defaultFattenWords: 600000 }, blocks: { books: {}, tags: ['本机保留'], keywords: [] } };

(async () => {
  const browser = await chromium.launch({ channel:'msedge', headless:true });
  const context = await browser.newContext(devices['Pixel 7']);
  const seen = [];
  let signedIn = false;
  await context.route('https://api.touxianta.top/v1/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const headers = { 'access-control-allow-origin': origin, 'access-control-allow-credentials':'true', 'access-control-allow-headers':'content-type', 'access-control-allow-methods':'GET,POST,DELETE,OPTIONS' };
    const reply = (status, json) => route.fulfill({ status, headers, ...(json === undefined ? {} : { json }) });
    if (request.method() === 'OPTIONS') return reply(204);
    if (url.pathname === '/v1/account/me') return signedIn ? reply(200, profile) : reply(401, { error: 'invalid_credentials' });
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
    page.on('pageerror', err => errors.push(err.message));
    await page.addInitScript(guest => {
      if (!localStorage.getItem('touxian-shelf-v1')) localStorage.setItem('touxian-shelf-v1', JSON.stringify(guest));
    }, legacy);
    await page.goto(origin, { waitUntil:'domcontentloaded' });
    await page.locator('#list article.book').first().waitFor();
    await page.locator('#myBtn').click();
    await page.getByRole('menuitem', { name:'登录 / 注册' }).click();
    await page.getByRole('button', { name:'注册', exact:true }).click();
    const register = page.locator('[data-account-form=register]');
    await register.waitFor();
    assert.equal(await register.locator('input[name=email]').count(), 0);
    await register.locator('[name=username]').fill(profile.username);
    await register.locator('[name=password]').fill('test-password-1');
    await register.locator('[name=confirmPassword]').fill('test-password-1');
    await register.locator('[name=safetyCode]').fill('004821');
    await register.getByRole('button', { name:'注册' }).click();
    await page.getByRole('button', { name:'暂不绑定' }).click();
    assert.equal(seen[0].safetyCode, '004821');
    await page.waitForFunction(async () => {
      const store = await import('/assets/account-store.js');
      const data = await store.readAccountShelf('account-test');
      return data.importStatus === 'complete' && data.pending.length === 0;
    });
    assert.ok(seen[1].some(change => change.key === 'pref:defaultFattenWords' && change.value === 600000));
    assert.notEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('touxian-shelf-v1')).blocks.tags[0]), undefined);
    await context.route('https://api.touxianta.top/v1/**', route => route.abort());
    await page.getByRole('button', { name:'退出登录' }).click();
    await page.locator('[data-account-form=login]').waitFor();
    await page.reload({ waitUntil:'domcontentloaded' });
    await page.locator('[data-account-form=login]').waitFor();
    await page.goto(fallback + '?mypage=account', { waitUntil:'domcontentloaded' });
    await page.getByText('账号同步暂不可用。你可以继续使用本机游客书篓。').waitFor();
    assert.deepEqual(errors, []);
    console.log('Mobile: catalog first paint, optional binding, local data import, offline logout and backup mode passed');
  } finally {
    await context.close();
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
